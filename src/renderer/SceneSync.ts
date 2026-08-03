/**
 * SceneSync — synchronizes the geometry model to Three.js scene objects.
 * Maintains maps from model IDs to Three.js objects and updates them reactively.
 */

import * as THREE from 'three'
import type { SceneModel, Face, Material, Vec3, RenderStyle } from '@/types'
import { triangulate } from '@/utils/math3d'
import { getFaceVertexPositions } from '@/core/GeometryModel'

export class SceneSync {
	scene: THREE.Scene
	private faceMeshes = new Map<string, THREE.Mesh>()
	private materialCache = new Map<string, THREE.MeshLambertMaterial>()
	private defaultMaterial: THREE.MeshLambertMaterial
	private defaultBackMaterial: THREE.MeshLambertMaterial
	private edgeMaterial: THREE.LineBasicMaterial
	private selectedEdgeMaterial: THREE.LineBasicMaterial
	private highlightMaterial: THREE.MeshLambertMaterial
	private highlightBackMaterial: THREE.MeshLambertMaterial

	// Render-style override materials
	private hiddenLineMaterial: THREE.MeshLambertMaterial
	private monochromeMaterial: THREE.MeshLambertMaterial
	private xrayMaterial: THREE.MeshLambertMaterial
	private invisibleMaterial: THREE.MeshBasicMaterial

	// Current render style
	private currentRenderStyle: RenderStyle = 'shaded'

	// Last synced state (for re-sync when render style changes)
	private lastSyncedModel: SceneModel | null = null
	private lastSyncedSelection: Set<string> = new Set()

	// Edge line segments (batched for performance)
	private edgeLineSegments: THREE.LineSegments | null = null
	private selectedLineSegments: THREE.LineSegments | null = null

	// Groups
	faceGroup: THREE.Group
	edgeGroup: THREE.Group
	tempGroup: THREE.Group // for tool preview objects

	private createShadedMaterial(color: number, side: THREE.Side): THREE.MeshLambertMaterial {
		return new THREE.MeshLambertMaterial({
			color,
			side,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
		})
	}

	constructor(scene: THREE.Scene) {
		this.scene = scene

		// Materials
		this.defaultMaterial = this.createShadedMaterial(0x888888, THREE.FrontSide)
		this.defaultBackMaterial = this.createShadedMaterial(0x555555, THREE.BackSide)
		this.edgeMaterial = new THREE.LineBasicMaterial({ color: 0x4a4a52, linewidth: 1 })
		this.selectedEdgeMaterial = new THREE.LineBasicMaterial({ color: 0x528bff, linewidth: 2 })
		this.highlightMaterial = this.createShadedMaterial(0x528bff, THREE.FrontSide)
		this.highlightBackMaterial = this.createShadedMaterial(0x528bff, THREE.BackSide)
		this.hiddenLineMaterial = this.createShadedMaterial(0xfafafa, THREE.FrontSide)
		this.monochromeMaterial = this.createShadedMaterial(0x999999, THREE.FrontSide)
		this.xrayMaterial = new THREE.MeshLambertMaterial({
			color: 0x888888,
			opacity: 0.15,
			transparent: true,
			side: THREE.DoubleSide,
			depthTest: false,
		})
		this.invisibleMaterial = new THREE.MeshBasicMaterial({ visible: false })

		// Groups
		this.faceGroup = new THREE.Group()
		this.faceGroup.name = 'faces'
		this.edgeGroup = new THREE.Group()
		this.edgeGroup.name = 'edges'
		this.tempGroup = new THREE.Group()
		this.tempGroup.name = 'temp'

		scene.add(this.faceGroup)
		scene.add(this.edgeGroup)
		scene.add(this.tempGroup)
	}

	// ─── Full Sync ─────────────────────────────────────────────────────────────

	sync(model: SceneModel, selectedIds: Set<string>): void {
		this.lastSyncedModel = model
		this.lastSyncedSelection = selectedIds
		this.syncFaces(model, selectedIds)
		this.syncEdges(model, selectedIds)
	}

	setRenderStyle(style: RenderStyle): void {
		this.currentRenderStyle = style
		// Wireframe mode: hide face group entirely, edges remain visible
		this.faceGroup.visible = style !== 'wireframe'
		// Update only face materials — no geometry rebuild needed on style change
		this.resyncMaterials()
	}

	private resyncMaterials(): void {
		if (!this.lastSyncedModel) return
		const model = this.lastSyncedModel
		const selectedIds = this.lastSyncedSelection
		for (const [id, mesh] of this.faceMeshes) {
			const face = model.faces[id]
			if (!face) continue
			const selected = selectedIds.has(id)
			mesh.material = this.getFaceMaterial(face, model, selected)
			const backMesh = mesh.children[0] as THREE.Mesh | undefined
			if (backMesh) backMesh.material = selected ? this.highlightBackMaterial : this.defaultBackMaterial
		}
	}

	/**
	 * Lightweight selection update — only updates face materials and edge segments
	 * for faces whose selection state changed. Does not rebuild any geometry.
	 */
	updateSelection(newSelectedIds: Set<string>, model: SceneModel): void {
		const oldSelectedIds = this.lastSyncedSelection
		for (const [id, mesh] of this.faceMeshes) {
			const wasSelected = oldSelectedIds.has(id)
			const isSelected = newSelectedIds.has(id)
			if (wasSelected === isSelected) continue
			const face = model.faces[id]
			if (!face) continue
			mesh.material = this.getFaceMaterial(face, model, isSelected)
			const backMesh = mesh.children[0] as THREE.Mesh | undefined
			if (backMesh) backMesh.material = isSelected ? this.highlightBackMaterial : this.defaultBackMaterial
		}
		this.syncEdges(model, newSelectedIds)
		this.lastSyncedSelection = newSelectedIds
	}

	private syncFaces(model: SceneModel, selectedIds: Set<string>): void {
		const modelFaceIds = new Set(Object.keys(model.faces))

		// Remove deleted faces
		for (const [id, mesh] of this.faceMeshes) {
			if (!modelFaceIds.has(id)) {
				this.faceGroup.remove(mesh)
				mesh.geometry.dispose()
				this.faceMeshes.delete(id)
			}
		}

		// Add/update faces
		for (const face of Object.values(model.faces)) {
			const layer = model.layers[face.layerId]
			const visible = !face.hidden && (layer ? layer.visible : true)

			if (this.faceMeshes.has(face.id)) {
				// Update existing mesh
				const mesh = this.faceMeshes.get(face.id)!
				const selected = selectedIds.has(face.id)
				mesh.visible = visible
				this.updateFaceGeometry(mesh, face, model)
				mesh.material = this.getFaceMaterial(face, model, selected)
				const backMesh = mesh.children[0] as THREE.Mesh | undefined
				if (backMesh) backMesh.material = selected ? this.highlightBackMaterial : this.defaultBackMaterial
			} else {
				// Create new mesh
				const mesh = this.buildFaceMesh(face, model, selectedIds.has(face.id))
				mesh.visible = visible
				this.faceGroup.add(mesh)
				this.faceMeshes.set(face.id, mesh)
			}
		}
	}

	private buildFaceMesh(face: Face, model: SceneModel, selected: boolean): THREE.Mesh {
		const geometry = this.buildFaceGeometry(face, model)
		const material = this.getFaceMaterial(face, model, selected)

		const mesh = new THREE.Mesh(geometry, material)
		mesh.castShadow = true
		mesh.receiveShadow = true
		mesh.userData = { faceId: face.id, type: 'face' }
		mesh.name = `face_${face.id}`

		// Back-face mesh for double-sided rendering
		const backMat = selected ? this.highlightBackMaterial : this.defaultBackMaterial
		const backMesh = new THREE.Mesh(geometry, backMat)
		backMesh.userData = { faceId: face.id, type: 'face_back' }
		backMesh.name = `face_back_${face.id}`
		mesh.add(backMesh)

		return mesh
	}

	private buildFaceGeometry(face: Face, model: SceneModel): THREE.BufferGeometry {
		const positions = getFaceVertexPositions(model, face) as Vec3[]
		const indices = triangulate(positions)

		const posArray = new Float32Array(positions.length * 3)
		for (let i = 0; i < positions.length; i++) {
			posArray[i * 3] = positions[i][0]
			posArray[i * 3 + 1] = positions[i][1]
			posArray[i * 3 + 2] = positions[i][2]
		}

		const geo = new THREE.BufferGeometry()
		geo.setAttribute('position', new THREE.BufferAttribute(posArray, 3))
		geo.setIndex(indices)
		geo.computeVertexNormals()

		return geo
	}

	private updateFaceGeometry(mesh: THREE.Mesh, face: Face, model: SceneModel): void {
		const newGeo = this.buildFaceGeometry(face, model)
		mesh.geometry.dispose()
		mesh.geometry = newGeo
		// Update back face too
		const backMesh = mesh.children[0] as THREE.Mesh | undefined
		if (backMesh) {
			backMesh.geometry.dispose()
			backMesh.geometry = newGeo
		}
	}

	private getFaceMaterial(face: Face, model: SceneModel, selected: boolean): THREE.Material {
		if (selected) return this.highlightMaterial

		switch (this.currentRenderStyle) {
			case 'wireframe':
				return this.invisibleMaterial
			case 'hiddenLine':
				return this.hiddenLineMaterial
			case 'monochrome':
				return this.monochromeMaterial
			case 'xray':
				return this.xrayMaterial
			default: // 'shaded'
				if (face.materialId && model.materials[face.materialId]) {
					return this.getOrCreateMaterial(model.materials[face.materialId])
				}
				return this.defaultMaterial
		}
	}

	private getOrCreateMaterial(mat: Material): THREE.MeshLambertMaterial {
		const key = `${mat.id}_${mat.color}_${mat.opacity}`
		if (this.materialCache.has(key)) return this.materialCache.get(key)!

		const threeMat = new THREE.MeshLambertMaterial({
			color: new THREE.Color(mat.color),
			opacity: mat.opacity,
			transparent: mat.opacity < 1,
			side: THREE.FrontSide,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
		})
		this.materialCache.set(key, threeMat)
		return threeMat
	}

	private syncEdges(model: SceneModel, selectedIds: Set<string>): void {
		// Clear old edge line segments
		if (this.edgeLineSegments) {
			this.edgeGroup.remove(this.edgeLineSegments)
			this.edgeLineSegments.geometry.dispose()
			this.edgeLineSegments = null
		}
		if (this.selectedLineSegments) {
			this.edgeGroup.remove(this.selectedLineSegments)
			this.selectedLineSegments.geometry.dispose()
			this.selectedLineSegments = null
		}

		const normalPositions: number[] = []
		const selectedPositions: number[] = []

		for (const edge of Object.values(model.edges)) {
			const layer = model.layers[edge.layerId]
			if (edge.hidden || (layer && !layer.visible)) continue

			const v1 = model.vertices[edge.v1]
			const v2 = model.vertices[edge.v2]
			if (!v1 || !v2) continue

			const target = selectedIds.has(edge.id) ? selectedPositions : normalPositions
			target.push(v1.x, v1.y, v1.z, v2.x, v2.y, v2.z)
		}

		if (normalPositions.length > 0) {
			const geo = new THREE.BufferGeometry()
			geo.setAttribute('position', new THREE.Float32BufferAttribute(normalPositions, 3))
			this.edgeLineSegments = new THREE.LineSegments(geo, this.edgeMaterial)
			this.edgeLineSegments.name = 'edges_normal'
			this.edgeGroup.add(this.edgeLineSegments)
		}

		if (selectedPositions.length > 0) {
			const geo = new THREE.BufferGeometry()
			geo.setAttribute('position', new THREE.Float32BufferAttribute(selectedPositions, 3))
			this.selectedLineSegments = new THREE.LineSegments(geo, this.selectedEdgeMaterial)
			this.selectedLineSegments.name = 'edges_selected'
			this.edgeGroup.add(this.selectedLineSegments)
		}
	}

	// ─── Temporary Objects ────────────────────────────────────────────────────

	clearTemp(): void {
		while (this.tempGroup.children.length > 0) {
			const child = this.tempGroup.children[0] as THREE.Mesh | THREE.Line
			if (child.geometry) child.geometry.dispose()
			this.tempGroup.remove(child)
		}
	}

	addTempLine(p1: Vec3, p2: Vec3, color = 0x1a73e8): THREE.Line {
		const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...p1), new THREE.Vector3(...p2)])
		const mat = new THREE.LineBasicMaterial({ color, depthTest: false, linewidth: 2 })
		const line = new THREE.Line(geo, mat)
		line.renderOrder = 999
		this.tempGroup.add(line)
		return line
	}

	addTempPoint(pos: Vec3, color = 0x00ff00, size = 0.08): THREE.Mesh {
		const geo = new THREE.SphereGeometry(size, 8, 8)
		const mat = new THREE.MeshBasicMaterial({ color, depthTest: false })
		const mesh = new THREE.Mesh(geo, mat)
		mesh.position.set(...pos)
		mesh.renderOrder = 1000
		this.tempGroup.add(mesh)
		return mesh
	}

	addTempPolygon(points: Vec3[], color = 0x1a73e8, opacity = 0.2): THREE.Mesh {
		const positions = points.flatMap((p) => [...p])
		const indices = triangulate(points)

		const geo = new THREE.BufferGeometry()
		geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
		geo.setIndex(indices)
		geo.computeVertexNormals()

		const mat = new THREE.MeshBasicMaterial({
			color,
			opacity,
			transparent: true,
			side: THREE.DoubleSide,
			depthTest: false,
		})
		const mesh = new THREE.Mesh(geo, mat)
		mesh.renderOrder = 998
		this.tempGroup.add(mesh)
		return mesh
	}

	addTempCircle(center: Vec3, radius: number, segments = 32, color = 0x1a73e8): THREE.Line {
		const points: THREE.Vector3[] = []
		for (let i = 0; i <= segments; i++) {
			const angle = (i / segments) * Math.PI * 2
			points.push(new THREE.Vector3(center[0] + Math.cos(angle) * radius, center[1], center[2] + Math.sin(angle) * radius))
		}
		const geo = new THREE.BufferGeometry().setFromPoints(points)
		const mat = new THREE.LineBasicMaterial({ color, depthTest: false })
		const line = new THREE.Line(geo, mat)
		line.renderOrder = 999
		this.tempGroup.add(line)
		return line
	}

	addTempBox(min: Vec3, max: Vec3, color = 0x1a73e8): THREE.LineSegments {
		const [x0, y0, z0] = min
		const [x1, y1, z1] = max
		const positions = [
			x0,
			y0,
			z0,
			x1,
			y0,
			z0,
			x1,
			y0,
			z0,
			x1,
			y1,
			z0,
			x1,
			y1,
			z0,
			x0,
			y1,
			z0,
			x0,
			y1,
			z0,
			x0,
			y0,
			z0,
			x0,
			y0,
			z1,
			x1,
			y0,
			z1,
			x1,
			y0,
			z1,
			x1,
			y1,
			z1,
			x1,
			y1,
			z1,
			x0,
			y1,
			z1,
			x0,
			y1,
			z1,
			x0,
			y0,
			z1,
			x0,
			y0,
			z0,
			x0,
			y0,
			z1,
			x1,
			y0,
			z0,
			x1,
			y0,
			z1,
			x1,
			y1,
			z0,
			x1,
			y1,
			z1,
			x0,
			y1,
			z0,
			x0,
			y1,
			z1,
		]
		const geo = new THREE.BufferGeometry()
		geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
		const mat = new THREE.LineBasicMaterial({ color, depthTest: false })
		const lines = new THREE.LineSegments(geo, mat)
		lines.renderOrder = 999
		this.tempGroup.add(lines)
		return lines
	}

	highlightFace(faceId: string, color = 0x1a73e8): void {
		const mesh = this.faceMeshes.get(faceId)
		if (!mesh) return
		;(mesh.material as THREE.MeshLambertMaterial).color.setHex(color)
		;(mesh.material as THREE.MeshLambertMaterial).opacity = 0.5
		;(mesh.material as THREE.MeshLambertMaterial).transparent = true
	}

	resetFaceHighlight(faceId: string, model: SceneModel): void {
		const mesh = this.faceMeshes.get(faceId)
		if (!mesh) return
		const face = model.faces[faceId]
		if (!face) return
		mesh.material = this.getFaceMaterial(face, model, false)
	}

	setEdgesVisible(show: boolean): void {
		this.edgeGroup.visible = show
	}

	getFaceMeshById(faceId: string): THREE.Mesh | undefined {
		return this.faceMeshes.get(faceId)
	}

	dispose(): void {
		for (const [, mesh] of this.faceMeshes) {
			mesh.geometry.dispose()
		}
		this.faceMeshes.clear()
		this.materialCache.forEach((mat) => mat.dispose())
		this.materialCache.clear()
		this.edgeMaterial.dispose()
		this.selectedEdgeMaterial.dispose()
		this.defaultMaterial.dispose()
		this.defaultBackMaterial.dispose()
		this.highlightMaterial.dispose()
		this.highlightBackMaterial.dispose()
	}
}
