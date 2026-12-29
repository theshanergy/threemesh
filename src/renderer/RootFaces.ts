import * as THREE from 'three'
import { buildFaceBatch, partitionSelection, transparentPages, type FaceBatch } from '@/core/FaceBatches'
import type { SmoothNormalMap } from '@/core/SoftenEdges'
import type { Face, RenderStyle, SceneModel } from '@/types'
import { detachChildren } from './detachChildren'

// Bound the upload and retriangulation cost of a local edit. With 12k
// triangles, 256 held single-vertex edits close to smaller page sizes
// while keeping front + back submissions under 100. See bench/rootFaces.ts.
const PAGE_SIZE = 256

interface Inputs {
	model: SceneModel
	selection: Set<string>
	smooth: SmoothNormalMap
	style: RenderStyle
	dimmed: boolean
	paged: boolean
	hiddenGeometry: boolean
}

interface Page {
	ids: Set<string>
	kind: 'single' | 'material' | 'override'
	layerId: string
	materialId: string | null
	draw?: { batch: FaceBatch; front: THREE.Mesh; back: THREE.Mesh }
}

type ResolveMaterials = (face: Face, model: SceneModel, selected: boolean, dimmed: boolean) => [THREE.Material, THREE.Material]

/**
 * Root faces are individually editable. Group opaque faces into stable pages
 * by layer and material so deleting one face does not shift all later pages.
 * Dense ghost and X-ray views instead sort spatial pages under an override
 * material. Ordinary glass and small models retain per-face depth sorting.
 */
export class RootFaces {
	private pages = new Set<Page>()
	private byId = new Map<string, Page>()
	private previous: Inputs | null = null

	constructor(private group: THREE.Group, private materials: ResolveMaterials) {}

	getMesh(id: string): THREE.Mesh | undefined {
		return this.byId.get(id)?.draw?.front
	}

	sync(next: Inputs): void {
		const prev = this.previous
		const { model } = next
		const dirty = new Set<Page>()
		const membershipChanged = !prev || prev.model.faces !== model.faces || prev.model.layers !== model.layers ||
			prev.model.materials !== model.materials || prev.dimmed !== next.dimmed ||
			prev.paged !== next.paged ||
			prev.hiddenGeometry !== next.hiddenGeometry || (prev.style === 'xray') !== (next.style === 'xray')
		if (membershipChanged) this.syncMembership(next, dirty)

		const restyleAll = !prev || prev.style !== next.style || prev.dimmed !== next.dimmed ||
			prev.model.materials !== model.materials || prev.model.layers !== model.layers
		const restyle = this.selectionChanges(next.selection)
		const checkGeometry = membershipChanged || prev.model.vertices !== model.vertices || prev.smooth !== next.smooth
		for (const page of this.pages) {
			if (!prev || dirty.has(page) || (checkGeometry && this.geometryChanged(page, prev, next))) {
				this.rebuild(page, next)
			} else if (restyleAll || restyle.has(page)) {
				this.restyle(page, next)
			}
		}
		this.previous = next
	}

	updateSelection(selection: Set<string>): void {
		if (!this.previous) return
		const changed = this.selectionChanges(selection)
		this.previous.selection = selection
		for (const page of changed) this.restyle(page, this.previous)
	}

	private selectionChanges(selection: Set<string>): Set<Page> {
		const result = new Set<Page>()
		const old = this.previous?.selection
		if (!old || old === selection || !this.pages.size) return result
		const add = (id: string) => {
			const page = this.byId.get(id)
			if (page) result.add(page)
		}
		for (const id of old) if (!selection.has(id)) add(id)
		for (const id of selection) if (!old.has(id)) add(id)
		return result
	}

	private syncMembership({ model, style, dimmed, hiddenGeometry, paged }: Inputs, dirty: Set<Page>): void {
		const faces = Object.values(model.faces)
		const batch = !dimmed && style !== 'xray'
		const visible = (face: Face) => (!face.hidden || hiddenGeometry) && model.layers[face.layerId]?.visible !== false
		const kind = (face: Face): Page['kind'] => {
			if (!batch || face.hidden) return paged ? 'override' : 'single'
			if (face.materialId && (model.materials[face.materialId]?.opacity ?? 1) < 1) return 'single'
			return 'material'
		}
		const available = new Map<string, Map<string | null, Page>>()
		const removed = new Set<THREE.Mesh>()
		const offer = (page: Page) => {
			if (!available.has(page.layerId)) available.set(page.layerId, new Map())
			available.get(page.layerId)!.set(page.materialId, page)
		}
		for (const page of this.pages) {
			for (const id of page.ids) {
				const face = model.faces[id]
				if (page.kind !== 'override' && face && visible(face) && page.kind === kind(face) &&
					(page.kind === 'single' || (face.layerId === page.layerId && face.materialId === page.materialId))) continue
				page.ids.delete(id)
				this.byId.delete(id)
				dirty.add(page)
			}
			if (!page.ids.size) {
				this.release(page)
				removed.add(page.draw!.front)
				this.pages.delete(page)
			} else if (page.kind === 'material' && page.ids.size < PAGE_SIZE) offer(page)
		}
		detachChildren(this.group, removed)
		if (paged) {
			const overrides = faces.filter(face => visible(face) && kind(face) === 'override')
			for (const group of transparentPages(model, overrides)) {
				const page: Page = { ids: new Set(), kind: 'override', layerId: group[0].layerId, materialId: null }
				for (const { id } of group) {
					page.ids.add(id)
					this.byId.set(id, page)
				}
				this.pages.add(page)
				dirty.add(page)
			}
			if (!batch) return
		}
		for (const face of faces) {
			if (this.byId.has(face.id) || !visible(face)) continue
			const canMerge = kind(face) === 'material'
			let page = canMerge ? available.get(face.layerId)?.get(face.materialId) : undefined
			if (!page || page.ids.size === PAGE_SIZE) {
				page = { ids: new Set(), kind: canMerge ? 'material' : 'single', layerId: face.layerId, materialId: face.materialId }
				this.pages.add(page)
				if (canMerge) offer(page)
			}
			page.ids.add(face.id)
			this.byId.set(face.id, page)
			dirty.add(page)
		}
	}

	private geometryChanged(page: Page, prev: Inputs, next: Inputs): boolean {
		const old = prev.model
		const { model, smooth } = next
		const checkNormals = prev.smooth !== smooth && (prev.smooth.size > 0 || smooth.size > 0)
		for (const id of page.ids) {
			const face = model.faces[id]
			if (old.faces[id] !== face) return true
			if (face.materialId && old.materials !== model.materials) {
				const a = old.materials[face.materialId]
				const b = model.materials[face.materialId]
				if (a?.textureScaleU !== b?.textureScaleU || a?.textureScaleV !== b?.textureScaleV) return true
			}
			if (old.vertices === model.vertices && !checkNormals) continue
			// A cutout can move without changing its host face record.
			const vertices = face.holes?.length ? face.vertices.concat(face.holes.flat()) : face.vertices
			for (const vid of vertices) {
				if (old.vertices[vid] !== model.vertices[vid]) return true
				if (!checkNormals) continue
				const key = `${id}|${vid}`
				const a = prev.smooth.get(key)
				const b = smooth.get(key)
				if (a === b) continue
				if (!a || !b || a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) return true
			}
		}
		return false
	}

	private rebuild(page: Page, inputs: Inputs): void {
		const { model, smooth } = inputs
		const faces = Array.from(page.ids, id => model.faces[id])
		const face = faces[0]
		const material = face.materialId ? model.materials[face.materialId] : undefined
		const batch = buildFaceBatch(model, faces, material, smooth)
		if (page.draw) {
			this.release(page)
			page.draw.batch = batch
			page.draw.front.geometry = page.draw.back.geometry = batch.geometry
		} else {
			const [a, b] = this.materials(face, model, false, inputs.dimmed || face.hidden)
			const front = new THREE.Mesh(batch.geometry, a)
			const back = new THREE.Mesh(batch.geometry, b)
			// Root page coordinates are already in world space.
			front.matrixAutoUpdate = back.matrixAutoUpdate = false
			front.castShadow = front.receiveShadow = true
			front.add(back)
			this.group.add(front)
			page.draw = { batch, front, back }
		}
		const { front, back } = page.draw
		front.name = `face_${face.id}`
		back.name = `face_back_${face.id}`
		front.userData = { faceId: face.id, type: 'face' }
		back.userData = { faceId: face.id, type: 'face_back' }
		this.restyle(page, inputs)
	}

	private restyle(page: Page, { model, selection, dimmed }: Inputs): void {
		const { batch, front, back } = page.draw!
		if (front.geometry !== batch.geometry) front.geometry.dispose()
		const selected = dimmed ? 'none' : partitionSelection(batch, selection)
		const [a, b] = this.materials(batch.face, model, selected === 'all', dimmed || batch.face.hidden)
		if (selected instanceof THREE.BufferGeometry) {
			const [highlight, highlightBack] = this.materials(batch.face, model, true, false)
			front.geometry = back.geometry = selected
			front.material = [a, highlight]
			back.material = [b, highlightBack]
		} else {
			front.geometry = back.geometry = batch.geometry
			front.material = a
			back.material = b
		}
	}

	private release(page: Page): void {
		const { batch, front } = page.draw!
		if (front.geometry !== batch.geometry) front.geometry.dispose()
		batch.geometry.dispose()
	}

	dispose(): void {
		for (const page of this.pages) this.release(page)
		detachChildren(this.group)
		this.pages.clear()
		this.byId.clear()
		this.previous = null
	}
}
