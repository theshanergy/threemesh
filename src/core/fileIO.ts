/**
 * fileIO — save/open/new for the native format, real exporters (STL/OBJ/GLB/
 * PNG/JSON) and foreign-format import (STL/OBJ/glTF → component definition).
 *
 * Exporters rebuild a fresh THREE.Group from model data (same triangulation
 * SceneSync uses) rather than reusing the live scene, so helpers/background
 * never leak into exports and instance transforms are applied by recursing
 * definitions exactly like the renderer does.
 */

import * as THREE from 'three'
import type { SceneModel, DefinitionGeometry, ComponentInstance, Vertex, Edge, Face, Vec3 } from '@/types'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { getViewportRenderer } from '@/utils/globals'
import { genId } from '@/utils/id'
import { planarFaceUVs } from '@/utils/math3d'
import { getFaceTriangulation } from '@/core/FaceGeometry'
import { serializeModel, deserializeModel, FILE_EXTENSION } from '@/core/fileFormat'
import { DEFAULT_TEXTURE_SCALE } from '@/utils/textureImage'
import { showToast, showPromptDialog, showChoiceDialog } from '@/store/dialogStore'

// ─── Download helper ─────────────────────────────────────────────────────────

export function downloadBlob(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob)
	const a = document.createElement('a')
	a.href = url
	a.download = filename
	a.click()
	URL.revokeObjectURL(url)
}

function pickFile(accept: string): Promise<File | null> {
	return new Promise((resolve) => {
		const input = document.createElement('input')
		input.type = 'file'
		input.accept = accept
		input.onchange = () => resolve(input.files?.[0] ?? null)
		// If the dialog is cancelled we simply never resolve with a file; the
		// promise leaks harmlessly (no reliable cancel event across browsers).
		input.click()
	})
}

// ─── Native format: Save / Save As / Open / New ─────────────────────────────

export function saveModel(): void {
	const model = useSceneStore.getState().model
	const ui = useUIStore.getState()
	const json = serializeModel(model, ui.fileName)
	downloadBlob(new Blob([json], { type: 'application/json' }), `${ui.fileName}${FILE_EXTENSION}`)
	ui.markSaved()
}

export async function saveModelAs(): Promise<void> {
	const ui = useUIStore.getState()
	const name = await showPromptDialog({
		title: 'Save As',
		label: 'File name',
		initial: ui.fileName,
		confirmLabel: 'Save',
	})
	if (!name || !name.trim()) return
	ui.setFileName(name.trim())
	saveModel()
}

export async function openModelFile(): Promise<void> {
	const file = await pickFile('.json,.threemesh')
	if (!file) return
	const text = await file.text()
	try {
		const { model, name } = deserializeModel(text)
		useSceneStore.getState().loadModel(model)
		const baseName = file.name.replace(/\.threemesh\.json$|\.json$/i, '')
		useUIStore.getState().setFileName(name ?? baseName)
		useUIStore.getState().markSaved()
		showToast(`Opened "${name ?? baseName}".`, 'success')
	} catch (e) {
		showToast(`Could not open "${file.name}": ${e instanceof Error ? e.message : String(e)}`, 'error')
	}
}

/** Reset to a fresh untitled model (after any unsaved-changes handling). */
function resetToNewModel(): void {
	useSceneStore.getState().resetModel()
	const ui = useUIStore.getState()
	ui.setFileName('Untitled')
	ui.markSaved()
}

/**
 * File → New. With unsaved changes, offers Save / Don't Save / Cancel
 * (P3.10) — Save downloads the current model first, then resets. The
 * beforeunload guard (P1.3) is untouched: it reads hasUnsavedChanges, which
 * this flow clears only after a save or an explicit "Don't Save".
 */
export async function newModel(): Promise<void> {
	const ui = useUIStore.getState()
	if (ui.hasUnsavedChanges) {
		const choice = await showChoiceDialog({
			title: 'New Model',
			message: `Save changes to "${ui.fileName}" before starting a new model?`,
			buttons: [
				{ label: 'Save', value: 'save', kind: 'primary' },
				{ label: "Don't Save", value: 'discard', kind: 'danger' },
				{ label: 'Cancel', value: 'cancel' },
			],
		})
		if (choice === null || choice === 'cancel') return
		if (choice === 'save') saveModel()
	}
	resetToNewModel()
}

// ─── Export scene building ───────────────────────────────────────────────────

const MAX_INSTANCE_DEPTH = 32

function isLayerVisible(model: SceneModel, layerId: string): boolean {
	const layer = model.layers[layerId]
	return layer ? layer.visible : true
}

/**
 * Optional texture support for exporters that can embed images (GLB).
 * Textures decode async — exporters that pass a context must await
 * `Promise.all(ctx.pending)` before parsing the group.
 */
interface ExportTextureContext {
	cache: Map<string, THREE.Texture>
	pending: Promise<void>[]
}

function getExportTexture(ctx: ExportTextureContext, dataUrl: string): THREE.Texture {
	let texture = ctx.cache.get(dataUrl)
	if (!texture) {
		const tex = new THREE.Texture()
		tex.wrapS = THREE.RepeatWrapping
		tex.wrapT = THREE.RepeatWrapping
		tex.colorSpace = THREE.SRGBColorSpace
		ctx.pending.push(
			new Promise<void>((resolve) => {
				const img = new Image()
				img.onload = () => {
					tex.image = img
					tex.needsUpdate = true
					resolve()
				}
				img.onerror = () => resolve() // export proceeds untextured on decode failure
				img.src = dataUrl
			}),
		)
		ctx.cache.set(dataUrl, tex)
		texture = tex
	}
	return texture
}

function buildGeometryMeshes(
	geo: Pick<DefinitionGeometry, 'vertices' | 'edges' | 'faces'>,
	model: SceneModel,
	parent: THREE.Object3D,
	textureCtx?: ExportTextureContext,
): void {
	for (const face of Object.values(geo.faces)) {
		if (face.hidden || face.vertices.length < 3) continue
		if (!isLayerVisible(model, face.layerId)) continue
		// P0.4 hole support: shared triangulation excludes hole regions.
		let positions: Vec3[]
		let indices: number[]
		try {
			;({ positions, indices } = getFaceTriangulation(geo, face))
		} catch {
			continue
		}
		if (indices.length === 0) continue

		const mat = face.materialId ? model.materials[face.materialId] : null
		const scaleU = mat?.textureScaleU && mat.textureScaleU > 0 ? mat.textureScaleU : DEFAULT_TEXTURE_SCALE
		const scaleV = mat?.textureScaleV && mat.textureScaleV > 0 ? mat.textureScaleV : DEFAULT_TEXTURE_SCALE

		const posArray = new Float32Array(positions.length * 3)
		for (let i = 0; i < positions.length; i++) {
			posArray[i * 3] = positions[i][0]
			posArray[i * 3 + 1] = positions[i][1]
			posArray[i * 3 + 2] = positions[i][2]
		}
		const geometry = new THREE.BufferGeometry()
		geometry.setAttribute('position', new THREE.BufferAttribute(posArray, 3))
		geometry.setAttribute('uv', new THREE.BufferAttribute(planarFaceUVs(positions, face.normal, scaleU, scaleV), 2))
		geometry.setIndex(indices)
		geometry.computeVertexNormals()

		const material = new THREE.MeshStandardMaterial({
			color: new THREE.Color(mat?.color ?? '#d4d4d4'),
			opacity: mat?.opacity ?? 1,
			transparent: (mat?.opacity ?? 1) < 1,
			side: THREE.DoubleSide,
		})
		if (textureCtx && mat?.textureUrl) {
			material.map = getExportTexture(textureCtx, mat.textureUrl)
		}
		parent.add(new THREE.Mesh(geometry, material))
	}
}

function addInstanceObjects(
	instances: Record<string, ComponentInstance>,
	model: SceneModel,
	parent: THREE.Object3D,
	depth: number,
	textureCtx?: ExportTextureContext,
): void {
	if (depth >= MAX_INSTANCE_DEPTH) return
	for (const instance of Object.values(instances)) {
		if (instance.hidden || !isLayerVisible(model, instance.layerId)) continue
		const def = model.componentDefinitions[instance.definitionId]
		if (!def) continue
		const group = new THREE.Group()
		group.name = instance.name || def.name
		group.matrixAutoUpdate = false
		group.matrix.fromArray(instance.transform)
		buildGeometryMeshes(def.geometry, model, group, textureCtx)
		addInstanceObjects(def.geometry.instances ?? {}, model, group, depth + 1, textureCtx)
		parent.add(group)
	}
}

/**
 * Rebuild the rendered model geometry as a standalone THREE.Group. Pass a
 * texture context to include material textures (GLB only — STL/OBJ can't
 * carry them); the caller must await the context's pending promises before
 * exporting.
 */
export function buildExportGroup(model: SceneModel, textureCtx?: ExportTextureContext): THREE.Group {
	const root = new THREE.Group()
	root.name = 'ThreeMeshModel'
	buildGeometryMeshes(model, model, root, textureCtx)
	addInstanceObjects(model.componentInstances, model, root, 0, textureCtx)
	root.updateMatrixWorld(true)
	return root
}

/**
 * Standalone mesh group for ONE definition in its local coordinate system
 * (nested child instances included). Used by the Components panel thumbnail
 * renderer (P3.9) — same builders as the exporters, so previews match what
 * the definition renders as.
 */
export function buildDefinitionGroup(model: SceneModel, def: { geometry: DefinitionGeometry }): THREE.Group {
	const group = new THREE.Group()
	buildGeometryMeshes(def.geometry, model, group)
	addInstanceObjects(def.geometry.instances ?? {}, model, group, 1)
	group.updateMatrixWorld(true)
	return group
}

// ─── Exporters ───────────────────────────────────────────────────────────────

export function exportJSON(): void {
	const model = useSceneStore.getState().model
	const fileName = useUIStore.getState().fileName
	const json = serializeModel(model, fileName)
	downloadBlob(new Blob([json], { type: 'application/json' }), `${fileName}${FILE_EXTENSION}`)
}

export async function exportSTL(): Promise<void> {
	const { STLExporter } = await import('three/addons/exporters/STLExporter.js')
	const model = useSceneStore.getState().model
	const fileName = useUIStore.getState().fileName
	const group = buildExportGroup(model)
	const result = new STLExporter().parse(group, { binary: true }) as unknown as DataView<ArrayBuffer>
	downloadBlob(new Blob([result.buffer], { type: 'model/stl' }), `${fileName}.stl`)
}

export async function exportOBJ(): Promise<void> {
	const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js')
	const model = useSceneStore.getState().model
	const fileName = useUIStore.getState().fileName
	const group = buildExportGroup(model)
	const text = new OBJExporter().parse(group)
	downloadBlob(new Blob([text], { type: 'model/obj' }), `${fileName}.obj`)
}

export async function exportGLB(): Promise<void> {
	const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js')
	const model = useSceneStore.getState().model
	const fileName = useUIStore.getState().fileName
	// GLB embeds textures — build with a texture context and wait for the
	// data-URL images to decode before parsing.
	const textureCtx: { cache: Map<string, THREE.Texture>; pending: Promise<void>[] } = { cache: new Map(), pending: [] }
	const group = buildExportGroup(model, textureCtx)
	await Promise.all(textureCtx.pending)
	const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
		new GLTFExporter().parse(
			group,
			(result) => resolve(result as ArrayBuffer),
			(err) => reject(err),
			{ binary: true },
		)
	})
	downloadBlob(new Blob([buffer], { type: 'model/gltf-binary' }), `${fileName}.glb`)
}

/**
 * PNG snapshot of the viewport. WebGL buffers are cleared after present, so
 * render a fresh frame and read it back synchronously in the same task.
 */
export function exportPNG(): void {
	const vr = getViewportRenderer()
	if (!vr) {
		showToast('Viewport is not ready.', 'error')
		return
	}
	const fileName = useUIStore.getState().fileName
	vr.renderer.render(vr.scene, vr.activeCamera)
	vr.renderer.domElement.toBlob((blob) => {
		if (blob) downloadBlob(blob, `${fileName}.png`)
		else showToast('Could not capture the viewport.', 'error')
	}, 'image/png')
}

// ─── Foreign import (STL / OBJ / glTF → component definition) ───────────────

const MAX_IMPORT_TRIANGLES = 50_000
const WELD_TOLERANCE = 1e-4

interface ImportedGeometry {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
	triangleCount: number
}

/** Convert every mesh in an Object3D tree into welded ThreeMesh geometry. */
function object3DToGeometry(object: THREE.Object3D, layerId: string): ImportedGeometry {
	object.updateMatrixWorld(true)

	// Pre-count triangles so we can refuse oversized meshes before doing work.
	let triangleCount = 0
	object.traverse((child) => {
		if (child instanceof THREE.Mesh && child.geometry instanceof THREE.BufferGeometry) {
			const g = child.geometry
			triangleCount += Math.floor((g.index ? g.index.count : g.getAttribute('position')?.count ?? 0) / 3)
		}
	})
	if (triangleCount === 0) throw new Error('The file contains no triangle geometry.')
	if (triangleCount > MAX_IMPORT_TRIANGLES) {
		throw new Error(
			`This mesh has ${triangleCount.toLocaleString()} triangles — the current renderer handles up to ${MAX_IMPORT_TRIANGLES.toLocaleString()}. Please simplify it and try again.`,
		)
	}

	const vertices: Record<string, Vertex> = {}
	const edges: Record<string, Edge> = {}
	const faces: Record<string, Face> = {}
	const vertexByKey = new Map<string, string>()
	const edgeByKey = new Set<string>()

	const getVertexId = (x: number, y: number, z: number): string => {
		const key = `${Math.round(x / WELD_TOLERANCE)},${Math.round(y / WELD_TOLERANCE)},${Math.round(z / WELD_TOLERANCE)}`
		const existing = vertexByKey.get(key)
		if (existing) return existing
		const id = genId()
		vertices[id] = { id, x, y, z }
		vertexByKey.set(key, id)
		return id
	}

	const ensureEdge = (a: string, b: string): void => {
		const key = a < b ? `${a}|${b}` : `${b}|${a}`
		if (edgeByKey.has(key)) return
		edgeByKey.add(key)
		const id = genId()
		edges[id] = { id, v1: a, v2: b, soft: false, smooth: false, layerId, hidden: false }
	}

	const pa = new THREE.Vector3()
	const pb = new THREE.Vector3()
	const pc = new THREE.Vector3()

	const addTriangle = (): void => {
		const va = getVertexId(pa.x, pa.y, pa.z)
		const vb = getVertexId(pb.x, pb.y, pb.z)
		const vc = getVertexId(pc.x, pc.y, pc.z)
		if (va === vb || vb === vc || vc === va) return // degenerate after welding
		const ab = new THREE.Vector3().subVectors(pb, pa)
		const ac = new THREE.Vector3().subVectors(pc, pa)
		const n = new THREE.Vector3().crossVectors(ab, ac)
		if (n.lengthSq() < 1e-12) return
		n.normalize()
		const id = genId()
		faces[id] = {
			id,
			vertices: [va, vb, vc],
			normal: [n.x, n.y, n.z],
			materialId: null,
			layerId,
			hidden: false,
			reversed: false,
		}
		ensureEdge(va, vb)
		ensureEdge(vb, vc)
		ensureEdge(vc, va)
	}

	object.traverse((child) => {
		if (!(child instanceof THREE.Mesh) || !(child.geometry instanceof THREE.BufferGeometry)) return
		const geom = child.geometry
		const pos = geom.getAttribute('position')
		if (!pos) return
		const index = geom.index
		const count = index ? index.count : pos.count
		for (let i = 0; i + 2 < count; i += 3) {
			const i0 = index ? index.getX(i) : i
			const i1 = index ? index.getX(i + 1) : i + 1
			const i2 = index ? index.getX(i + 2) : i + 2
			pa.fromBufferAttribute(pos, i0).applyMatrix4(child.matrixWorld)
			pb.fromBufferAttribute(pos, i1).applyMatrix4(child.matrixWorld)
			pc.fromBufferAttribute(pos, i2).applyMatrix4(child.matrixWorld)
			addTriangle()
		}
	})

	if (Object.keys(faces).length === 0) throw new Error('The file contains no usable (non-degenerate) triangles.')
	return { vertices, edges, faces, triangleCount }
}

async function parseForeignFile(file: File): Promise<THREE.Object3D> {
	const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
	if (ext === 'stl') {
		const { STLLoader } = await import('three/addons/loaders/STLLoader.js')
		const geometry = new STLLoader().parse(await file.arrayBuffer())
		return new THREE.Mesh(geometry)
	}
	if (ext === 'obj') {
		const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js')
		return new OBJLoader().parse(await file.text())
	}
	if (ext === 'glb' || ext === 'gltf') {
		const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')
		const buffer = await file.arrayBuffer()
		const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
			new GLTFLoader().parse(buffer, '', resolve, reject)
		})
		return gltf.scene
	}
	throw new Error(`Unsupported file type ".${ext}" — supported: STL, OBJ, glTF (.gltf/.glb).`)
}

/**
 * Convert a parsed Object3D into a new component definition + one instance
 * placed at the origin, commit it to the store and select it.
 * Returns the new instance id. Throws on empty/oversized meshes.
 */
export function importObjectAsComponent(object: THREE.Object3D, name: string, description = ''): string {
	const store = useSceneStore.getState()
	const model = store.model
	const geo = object3DToGeometry(object, model.activeLayerId)

	const defId = genId()
	const instId = genId()
	const newModel: SceneModel = {
		...model,
		componentDefinitions: {
			...model.componentDefinitions,
			[defId]: {
				id: defId,
				name,
				description,
				isGroup: false,
				geometry: { vertices: geo.vertices, edges: geo.edges, faces: geo.faces, instances: {} },
			},
		},
		componentInstances: {
			...model.componentInstances,
			[instId]: {
				id: instId,
				definitionId: defId,
				name: '',
				transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
				layerId: model.activeLayerId,
				hidden: false,
				locked: false,
			},
		},
	}
	store.applyModel(newModel)
	store.setSelection([instId])
	store.pushToHistory(`Import ${name}`)
	return instId
}

/**
 * Import a foreign mesh file as a new component definition with one instance
 * placed at the origin (named after the file). `fileArg` bypasses the picker
 * (programmatic import, e.g. future drag-and-drop).
 */
export async function importForeignFile(fileArg?: File): Promise<void> {
	const file = fileArg ?? (await pickFile('.stl,.obj,.glb,.gltf'))
	if (!file) return
	try {
		const object = await parseForeignFile(file)
		const baseName = file.name.replace(/\.[^.]+$/, '')
		importObjectAsComponent(object, baseName, `Imported from ${file.name}`)
		showToast(`Imported "${file.name}".`, 'success')
	} catch (e) {
		showToast(`Could not import "${file.name}": ${e instanceof Error ? e.message : String(e)}`, 'error')
	}
}
