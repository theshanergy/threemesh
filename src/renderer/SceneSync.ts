/**
 * SceneSync — synchronizes the geometry model to Three.js scene objects.
 * Maintains maps from model IDs to Three.js objects and updates them reactively.
 */

import * as THREE from 'three'
import type { SceneModel, Face, Material, Vertex, Vec3, RenderStyle, ComponentInstance, ComponentDefinition, DefinitionGeometry, Layer, Edge } from '@/types'
import { triangulate, buildPlaneAxes, planarFaceUVs } from '@/utils/math3d'
import { GUIDE_EXTENT, type VertexSource } from '@/core/GeometryModel'
import { getFaceTriangulation } from '@/core/FaceGeometry'
import { DEFAULT_TEXTURE_SCALE } from '@/utils/textureImage'
import { getActiveSectionPlane, getSectionPlanes, sectionPlaneFrame, sectionPlaneCorners } from '@/core/SectionPlanes'
import { getAnnotations, isAnnotationVisible, dimensionLayout } from '@/core/Annotations'
import { computeSmoothNormals, type SmoothNormalMap, type EdgeGeometrySource } from '@/core/SoftenEdges'
import { getEditContextBoundaryCorners } from '@/core/EditContext'

const EDIT_BOUNDARY_EDGES: ReadonlyArray<readonly [number, number]> = [
	[0, 1], [1, 2], [2, 3], [3, 0],
	[4, 5], [5, 6], [6, 7], [7, 4],
	[0, 4], [1, 5], [2, 6], [3, 7],
]

/** Cache record for a model material's built THREE material. */
interface CachedMaterial {
	material: THREE.MeshLambertMaterial
	color: string
	opacity: number
	textureUrl: string | undefined
}

/** Cache record for a texture loaded from a data URL (shared across materials). */
interface CachedTexture {
	texture: THREE.Texture
	loaded: boolean
	/** Materials waiting for the image to finish decoding. */
	waiting: THREE.MeshLambertMaterial[]
}

/**
 * P4.1 — everything a root face's BufferGeometry was built from, by REFERENCE.
 * The model is immutable-with-structural-sharing (GeometryModel ops spread-copy
 * dicts and replace only changed records), so reference equality on the face
 * record and its vertex records plus the material's UV scale prove the geometry
 * inputs are unchanged. Include hole vertices because moving a cutout can
 * leave the host face record untouched. Smooth normals are value-compared
 * because recomputing an unchanged neighborhood produces fresh arrays.
 */
interface FaceGeomDeps {
	face: Face
	textureScaleU?: number
	textureScaleV?: number
	vertexIds: string[]
	verts: (Vertex | undefined)[]
	smooth: (Vec3 | null)[] | null
}

/** P4.1 — inputs the batched root edge buffers were built from (by reference). */
interface EdgeBaseDeps {
	edges: Record<string, Edge>
	vertices: Record<string, Vertex>
	layers: Record<string, Layer>
	hiddenGeometry: boolean
	dimRoot: boolean
}

/**
 * P4.1 — shared render resources for one component definition. All instances
 * of a definition share these BufferGeometries (geometry built ONCE per
 * definition; materials were already shared). Owned by SceneSync, disposed
 * deterministically when the definition's geometry object is replaced, the
 * definition is deleted, or the hidden-geometry flag flips — all of which
 * also tear down every instance group (the componentDefinitions dict ref /
 * hiddenGeometry flag are part of every instance signature), so no live
 * mesh ever references a disposed cache geometry.
 */
interface DefRenderCache {
	container: DefinitionGeometry
	hiddenGeometry: boolean
	faceGeos: Map<string, { geometry: THREE.BufferGeometry; material: Material | undefined }>
	edgesBuilt: boolean
	edgeGeo: THREE.BufferGeometry | null
	hiddenEdgeGeo: THREE.BufferGeometry | null
}

/**
 * P4.1 — everything a built instance group depends on. Reference equality on
 * the model dicts plus the computed dim/selection state proves the group can
 * be kept as-is across a sync.
 */
interface InstanceRenderSig {
	instance: ComponentInstance
	defs: Record<string, ComponentDefinition>
	materials: Record<string, Material>
	layers: Record<string, Layer>
	renderStyle: RenderStyle
	hiddenGeometry: boolean
	onPath: boolean
	pathKey: string
	dimmed: boolean
	selectedAsWhole: boolean
	/** Selection content key — only relevant for the open-context instance. */
	selKey: string
}

export class SceneSync {
	scene: THREE.Scene

	/**
	 * P4.1 on-demand rendering: fires whenever SceneSync mutates the THREE
	 * scene (sync, selection restyle, temp/preview objects, style toggles,
	 * async texture arrival). The ViewportRenderer routes this to its render
	 * dirty flag so the rAF loop can skip renderer.render when nothing changed.
	 */
	onDirty: (() => void) | null = null

	private dirty(): void {
		this.onDirty?.()
	}

	// ─── Section-cut clipping (P2.5) ─────────────────────────────────────────
	// SceneSync owns ONE shared clippingPlanes array. Every face/edge material
	// (front, back, style variants, textured, instance-shared, dimmed) is
	// created with `clippingPlanes: this.activeClippingPlanes`, so the cut is
	// applied centrally by mutating the array in place — no per-material
	// reassignment. Guide/temp/widget/helper materials deliberately do NOT get
	// the array, so overlays, guides, axes and the ground are never clipped.
	// The array holds the ACTIVE section plane while cutting is enabled
	// (0 or 1 planes — single-active-plane invariant).
	private activeClippingPlanes: THREE.Plane[] = []
	/** View → Section Cuts toggle (renderer-level; the model state is untouched). */
	private sectionCutsEnabled = true
	/** Signature of the currently applied cut, to skip redundant sweeps. */
	private lastClipKey = ''

	private faceMeshes = new Map<string, THREE.Mesh>()
	// P4.1 — per-face geometry dependency records (rebuild only when changed).
	private faceGeomDeps = new Map<string, FaceGeomDeps>()
	// P4.1 — inputs of the current root edge buffers; selection key of the
	// selected-edge overlay buffer.
	private edgeBaseDeps: EdgeBaseDeps | null = null
	private lastSelectedEdgeKey = ''
	// Component instances — one THREE.Group per instance containing the
	// definition's meshes, transformed by the instance matrix. P4.1: groups
	// are kept across syncs while their signature (instance record ref, model
	// dict refs, dim/selection state) is unchanged; definition geometry is
	// built once per definition and shared across instances.
	private instanceObjects = new Map<string, THREE.Group>()
	private instanceSigs = new Map<string, InstanceRenderSig>()
	private defRenderCaches = new Map<string, DefRenderCache>()
	// P4.1 — skip guide/annotation rebuilds when their inputs are unchanged.
	private lastGuidesRef: unknown = null
	private annotationDeps: { annotations: unknown; layers: unknown; selKey: string } | null = null
	// Color-by-tag materials (P3.6), keyed by layer color hex. Front + darkened
	// back per color; pruned when no layer carries the color anymore.
	private tagColorMaterials = new Map<string, { front: THREE.MeshLambertMaterial; back: THREE.MeshLambertMaterial }>()
	// Keyed by material ID — one entry per model material. Each entry remembers
	// the (color, opacity, textureUrl) it was built from; on mismatch the old
	// THREE material is disposed and rebuilt (no unbounded growth on edits).
	// Texture scale is baked into face UVs, not the material, so scale changes
	// don't require a material rebuild.
	private materialCache = new Map<string, CachedMaterial>()
	// Textures keyed by data URL — shared between materials using the same image.
	private textureCache = new Map<string, CachedTexture>()
	private defaultMaterial: THREE.MeshLambertMaterial
	private defaultBackMaterial: THREE.MeshLambertMaterial
	private edgeMaterial: THREE.LineBasicMaterial
	private selectedEdgeMaterial: THREE.LineBasicMaterial
	private highlightMaterial: THREE.MeshLambertMaterial
	private highlightBackMaterial: THREE.MeshLambertMaterial

	// Render-style override materials
	private hiddenLineMaterial: THREE.MeshLambertMaterial
	private hiddenLineBackMaterial: THREE.MeshLambertMaterial
	private monochromeMaterial: THREE.MeshLambertMaterial
	private monochromeBackMaterial: THREE.MeshLambertMaterial
	private xrayMaterial: THREE.MeshLambertMaterial
	private xrayBackMaterial: THREE.MeshLambertMaterial
	private invisibleMaterial: THREE.MeshBasicMaterial

	// Edit-in-place: geometry outside the open context renders dimmed
	private dimmedMaterial: THREE.MeshLambertMaterial
	private dimmedBackMaterial: THREE.MeshLambertMaterial
	private dimmedEdgeMaterial: THREE.LineBasicMaterial
	private editBoundaryMaterial: THREE.LineDashedMaterial
	private editBoundaryLines: THREE.LineSegments | null = null
	private editBoundaryCorners: THREE.Vector3[] | null = null

	// Current render style
	private currentRenderStyle: RenderStyle = 'shaded'

	// Edit-in-place context path ([] = root). Set from the Viewport before a
	// sync whenever the store's editingPath changes.
	private editingPath: string[] = []

	// Last synced state (for re-sync when render style changes)
	private lastSyncedModel: SceneModel | null = null
	private lastSyncedSelection: Set<string> = new Set()

	// Edge line segments (batched for performance)
	private edgeLineSegments: THREE.LineSegments | null = null
	private selectedLineSegments: THREE.LineSegments | null = null
	// View → Hidden Geometry (P2.11): soft/hidden edges render dashed+lighter
	private hiddenLineSegments: THREE.LineSegments | null = null
	private hiddenEdgeMaterial: THREE.LineDashedMaterial
	/** View → Hidden Geometry toggle. */
	private hiddenGeometry = false

	// Smooth-shading normal maps (P2.11), cached per geometry container object
	// (root SceneModel / DefinitionGeometry). Model updates are immutable, so a
	// changed container is a new object and the WeakMap misses — recompute; old
	// entries are garbage-collected with their models.
	private smoothNormalCache = new WeakMap<object, SmoothNormalMap>()

	// Guide materials (tape-measure construction guides — SketchUp dark-gray dashed)
	private guideLineMaterial: THREE.LineDashedMaterial
	private guideConnectorMaterial: THREE.LineDashedMaterial
	private guidePointMaterial: THREE.LineBasicMaterial

	// Annotation materials (P2.6 — dimension extension/dimension lines + ticks).
	// Deliberately NOT given the shared clipping array: annotations are never
	// section-cut (same exclusion as guides/widgets).
	private annotationLineMaterial: THREE.LineBasicMaterial
	private annotationSelectedMaterial: THREE.LineBasicMaterial

	// Section plane widget materials (never clipped themselves)
	private sectionQuadActiveMaterial: THREE.MeshBasicMaterial
	private sectionQuadInactiveMaterial: THREE.MeshBasicMaterial
	private sectionFrameActiveMaterial: THREE.LineBasicMaterial
	private sectionFrameInactiveMaterial: THREE.LineBasicMaterial
	private sectionFrameSelectedMaterial: THREE.LineBasicMaterial

	// Groups
	faceGroup: THREE.Group
	edgeGroup: THREE.Group
	instanceGroup: THREE.Group // component instances
	guideGroup: THREE.Group // tape-measure guide lines/points
	sectionGroup: THREE.Group // section plane widgets
	annotationGroup: THREE.Group // dimension lines/ticks (labels live on the 2D overlay)
	tempGroup: THREE.Group // for tool preview objects

	private createShadedMaterial(color: number, side: THREE.Side): THREE.MeshLambertMaterial {
		return new THREE.MeshLambertMaterial({
			color,
			side,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
			clippingPlanes: this.activeClippingPlanes,
		})
	}

	constructor(scene: THREE.Scene) {
		this.scene = scene

		// Materials
		this.defaultMaterial = this.createShadedMaterial(0x888888, THREE.FrontSide)
		this.defaultBackMaterial = this.createShadedMaterial(0x555555, THREE.BackSide)
		this.edgeMaterial = new THREE.LineBasicMaterial({ color: 0x4a4a52, linewidth: 1, clippingPlanes: this.activeClippingPlanes })
		this.selectedEdgeMaterial = new THREE.LineBasicMaterial({ color: 0x528bff, linewidth: 2, clippingPlanes: this.activeClippingPlanes })
		this.highlightMaterial = this.createShadedMaterial(0x528bff, THREE.FrontSide)
		this.highlightBackMaterial = this.createShadedMaterial(0x528bff, THREE.BackSide)
		this.hiddenLineMaterial = this.createShadedMaterial(0xfafafa, THREE.FrontSide)
		this.hiddenLineBackMaterial = this.createShadedMaterial(0xfafafa, THREE.BackSide)
		this.monochromeMaterial = this.createShadedMaterial(0x999999, THREE.FrontSide)
		this.monochromeBackMaterial = this.createShadedMaterial(0x555555, THREE.BackSide)
		this.xrayMaterial = new THREE.MeshLambertMaterial({
			color: 0x888888,
			opacity: 0.15,
			transparent: true,
			side: THREE.FrontSide,
			depthTest: false,
			clippingPlanes: this.activeClippingPlanes,
		})
		this.xrayBackMaterial = new THREE.MeshLambertMaterial({
			color: 0x555555,
			opacity: 0.15,
			transparent: true,
			side: THREE.BackSide,
			depthTest: false,
			clippingPlanes: this.activeClippingPlanes,
		})
		this.invisibleMaterial = new THREE.MeshBasicMaterial({ visible: false })
		this.dimmedMaterial = new THREE.MeshLambertMaterial({
			color: 0x999999,
			opacity: 0.25,
			transparent: true,
			side: THREE.FrontSide,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
			clippingPlanes: this.activeClippingPlanes,
		})
		this.dimmedBackMaterial = new THREE.MeshLambertMaterial({
			color: 0x777777,
			opacity: 0.25,
			transparent: true,
			side: THREE.BackSide,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
			clippingPlanes: this.activeClippingPlanes,
		})
		this.dimmedEdgeMaterial = new THREE.LineBasicMaterial({
			color: 0x9a9aa2,
			transparent: true,
			opacity: 0.35,
			clippingPlanes: this.activeClippingPlanes,
		})
		// The open group/component enclosure is an always-visible helper, not
		// model geometry: it is never clipped, fogged, or depth-occluded.
		this.editBoundaryMaterial = new THREE.LineDashedMaterial({
			color: 0x777781,
			transparent: true,
			opacity: 0.9,
			depthTest: false,
			depthWrite: false,
			fog: false,
		})
		// Hidden Geometry: soft/hidden edges as light dashed lines (P2.11).
		this.hiddenEdgeMaterial = new THREE.LineDashedMaterial({
			color: 0x9a9aa2,
			dashSize: 1.5,
			gapSize: 1.5,
			transparent: true,
			opacity: 0.8,
			clippingPlanes: this.activeClippingPlanes,
		})
		// Guide/annotation/section-widget materials get fog: false — helpers and
		// annotations must stay legible while scene fog is enabled (P3.8).
		this.guideLineMaterial = new THREE.LineDashedMaterial({
			color: 0x4a4a52,
			dashSize: 3,
			gapSize: 1.5,
			fog: false,
		})
		this.guideConnectorMaterial = new THREE.LineDashedMaterial({
			color: 0x4a4a52,
			dashSize: 1,
			gapSize: 0.75,
			fog: false,
		})
		this.guidePointMaterial = new THREE.LineBasicMaterial({ color: 0x4a4a52, fog: false })
		// Mid-gray reads on both the dark sky and light faces; selection = blue.
		this.annotationLineMaterial = new THREE.LineBasicMaterial({ color: 0x7a7a84, fog: false })
		this.annotationSelectedMaterial = new THREE.LineBasicMaterial({ color: 0x528bff, fog: false })

		// Section plane widget materials. Active = orange (SketchUp-like),
		// inactive = slate; selection recolors the boundary frame blue.
		this.sectionQuadActiveMaterial = new THREE.MeshBasicMaterial({
			color: 0xf5a623,
			opacity: 0.08,
			transparent: true,
			side: THREE.DoubleSide,
			depthWrite: false,
			fog: false,
		})
		this.sectionQuadInactiveMaterial = new THREE.MeshBasicMaterial({
			color: 0x8a94a6,
			opacity: 0.06,
			transparent: true,
			side: THREE.DoubleSide,
			depthWrite: false,
			fog: false,
		})
		this.sectionFrameActiveMaterial = new THREE.LineBasicMaterial({ color: 0xf5a623, fog: false })
		this.sectionFrameInactiveMaterial = new THREE.LineBasicMaterial({ color: 0x7a8699, fog: false })
		this.sectionFrameSelectedMaterial = new THREE.LineBasicMaterial({ color: 0x528bff, fog: false })

		// Groups
		this.faceGroup = new THREE.Group()
		this.faceGroup.name = 'faces'
		this.edgeGroup = new THREE.Group()
		this.edgeGroup.name = 'edges'
		this.instanceGroup = new THREE.Group()
		this.instanceGroup.name = 'instances'
		this.guideGroup = new THREE.Group()
		this.guideGroup.name = 'guides'
		this.sectionGroup = new THREE.Group()
		this.sectionGroup.name = 'sectionPlanes'
		this.annotationGroup = new THREE.Group()
		this.annotationGroup.name = 'annotations'
		this.tempGroup = new THREE.Group()
		this.tempGroup.name = 'temp'

		scene.add(this.faceGroup)
		scene.add(this.edgeGroup)
		scene.add(this.instanceGroup)
		scene.add(this.guideGroup)
		scene.add(this.sectionGroup)
		scene.add(this.annotationGroup)
		scene.add(this.tempGroup)
	}

	// ─── Full Sync ─────────────────────────────────────────────────────────────

	sync(model: SceneModel, selectedIds: Set<string>): void {
		this.lastSyncedModel = model
		this.lastSyncedSelection = selectedIds
		this.pruneMaterialCache(model)
		this.syncFaces(model, selectedIds)
		this.syncEdges(model, selectedIds)
		this.syncInstances(model, selectedIds)
		this.syncEditBoundary(model)
		this.syncGuides(model)
		this.syncSectionPlanes(model, selectedIds)
		this.syncAnnotations(model, selectedIds)
		this.dirty()
	}

	/**
	 * Set the edit-in-place context path. The caller must re-sync afterwards
	 * (dimming and per-context selection require a rebuild).
	 */
	setEditingPath(path: string[]): void {
		this.editingPath = path
	}

	/** World-space corners used by the viewport for outside-boundary clicks. */
	getEditBoundaryCorners(): readonly THREE.Vector3[] | null {
		return this.editBoundaryCorners
	}

	private syncEditBoundary(model: SceneModel): void {
		if (this.editBoundaryLines) {
			this.scene.remove(this.editBoundaryLines)
			this.editBoundaryLines.geometry.dispose()
			this.editBoundaryLines = null
		}
		this.editBoundaryCorners = null

		const rawCorners = getEditContextBoundaryCorners(model, this.editingPath)
		if (!rawCorners) return
		const corners = rawCorners.map((corner) => new THREE.Vector3(...corner))
		const positions: number[] = []
		for (const [a, b] of EDIT_BOUNDARY_EDGES) {
			positions.push(...corners[a].toArray(), ...corners[b].toArray())
		}
		const geometry = new THREE.BufferGeometry()
		geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))

		// Dash units are world units. Scaling them to the enclosure yields a
		// dotted cadence that remains legible across tiny and very large models.
		let maxEdge = 0
		for (const [a, b] of EDIT_BOUNDARY_EDGES) {
			maxEdge = Math.max(maxEdge, corners[a].distanceTo(corners[b]))
		}
		this.editBoundaryMaterial.dashSize = Math.max(maxEdge * 0.012, 1e-5)
		this.editBoundaryMaterial.gapSize = Math.max(maxEdge * 0.012, 1e-5)

		const lines = new THREE.LineSegments(geometry, this.editBoundaryMaterial)
		lines.name = 'editContextBoundary'
		lines.renderOrder = 10_000
		lines.frustumCulled = false
		lines.computeLineDistances()
		this.scene.add(lines)
		this.editBoundaryLines = lines
		this.editBoundaryCorners = corners
	}

	/**
	 * View → Hidden Geometry (P2.11): when on, soft/hidden edges render as
	 * light dashed lines (and become pickable — see InferenceEngine flag).
	 * Re-syncs from the last synced model on change.
	 */
	setHiddenGeometry(show: boolean): void {
		if (this.hiddenGeometry === show) return
		this.hiddenGeometry = show
		if (this.lastSyncedModel) this.sync(this.lastSyncedModel, this.lastSyncedSelection)
	}

	// P4.1 — the root SceneModel is a NEW object on every applyModel, so the
	// WeakMap alone would recompute smooth normals every sync even when no
	// geometry changed (e.g. material-only edits). This memo reuses the last
	// map when the (vertices, edges, faces) dict refs are all unchanged.
	private smoothNormalMemo: {
		vertices: EdgeGeometrySource['vertices']
		edges: EdgeGeometrySource['edges']
		faces: EdgeGeometrySource['faces']
		map: SmoothNormalMap
	} | null = null

	/** Cached smooth-shading normal map for a geometry container (P2.11). */
	private getSmoothNormals(geo: EdgeGeometrySource & object): SmoothNormalMap {
		let map = this.smoothNormalCache.get(geo)
		if (map) return map
		const memo = this.smoothNormalMemo
		if (memo && memo.vertices === geo.vertices && memo.edges === geo.edges && memo.faces === geo.faces) {
			map = memo.map
		} else {
			// P4.2: an incremental (dirty-component) recompute was tried here and
			// reverted — measured slower than the full pass (see the note on
			// computeSmoothNormals). This memo remains the effective cache.
			map = computeSmoothNormals(geo)
		}
		this.smoothNormalCache.set(geo, map)
		this.smoothNormalMemo = { vertices: geo.vertices, edges: geo.edges, faces: geo.faces, map }
		return map
	}

	setRenderStyle(style: RenderStyle): void {
		this.currentRenderStyle = style
		// Wireframe mode: hide face group entirely, edges remain visible
		this.faceGroup.visible = style !== 'wireframe'
		// Update only face materials — no geometry rebuild needed on style change
		this.resyncMaterials()
		this.dirty()
	}

	private resyncMaterials(): void {
		if (!this.lastSyncedModel) return
		const model = this.lastSyncedModel
		const selectedIds = this.lastSyncedSelection
		if (this.editingPath.length > 0) {
			// Editing context: dimming interacts with materials — full resync of
			// faces/edges/instances is the simple correct path.
			this.syncFaces(model, selectedIds)
			this.syncEdges(model, selectedIds)
			this.syncInstances(model, selectedIds)
			return
		}
		for (const [id, mesh] of this.faceMeshes) {
			const face = model.faces[id]
			if (!face) continue
			const selected = selectedIds.has(id)
			const ghost = face.hidden && this.hiddenGeometry && !selected
			mesh.material = ghost ? this.dimmedMaterial : this.getFaceMaterial(face, model, selected)
			const backMesh = mesh.children[0] as THREE.Mesh | undefined
			if (backMesh) backMesh.material = ghost ? this.dimmedBackMaterial : this.getBackFaceMaterial(selected, model, face.layerId)
		}
		for (const [id, group] of this.instanceObjects) {
			// Hidden-ghost instances keep their dimmed materials (P3.4).
			if (model.componentInstances[id]?.hidden && this.hiddenGeometry) continue
			this.applyInstanceMaterials(group, model, selectedIds.has(id))
		}
		// The in-place restyle covered the render-style change — keep the P4.1
		// instance signatures current so the next sync doesn't rebuild them.
		for (const sig of this.instanceSigs.values()) sig.renderStyle = this.currentRenderStyle
	}

	/**
	 * Lightweight selection update — only updates face materials and edge segments
	 * for faces whose selection state changed. Does not rebuild any geometry.
	 */
	updateSelection(newSelectedIds: Set<string>, model: SceneModel): void {
		if (this.editingPath.length > 0) {
			// Editing context: selected ids are context-local (definition faces/
			// edges/child instances) — re-sync the instance objects (P4.1: only
			// the open-context instance's signature changes, everything else is
			// kept), leave the dimmed root soup untouched.
			this.syncInstances(model, newSelectedIds)
			this.syncEdges(model, newSelectedIds)
			this.lastSyncedSelection = newSelectedIds
			this.dirty()
			return
		}
		// A normal click changes one or two ids. Resolve those through the
		// maps instead of walking every mesh in the scene.
		let ghostInstanceChanged = false
		const restyle = (id: string, isSelected: boolean) => {
			const mesh = this.faceMeshes.get(id)
			const face = model.faces[id]
			if (mesh && face) {
				const ghost = face.hidden && this.hiddenGeometry && !isSelected
				mesh.material = ghost ? this.dimmedMaterial : this.getFaceMaterial(face, model, isSelected)
				const backMesh = mesh.children[0] as THREE.Mesh | undefined
				if (backMesh) backMesh.material = ghost ? this.dimmedBackMaterial : this.getBackFaceMaterial(isSelected, model, face.layerId)
				return
			}
			const group = this.instanceObjects.get(id)
			if (!group) return
			// Hidden-ghost instances need a rebuild to restore dimmed materials.
			if (model.componentInstances[id]?.hidden && this.hiddenGeometry) {
				ghostInstanceChanged = true
				return
			}
			this.applyInstanceMaterials(group, model, isSelected)
			// Restyled in place — keep the P4.1 signature current so the next
			// full sync doesn't rebuild this group.
			const sig = this.instanceSigs.get(id)
			if (sig) sig.selectedAsWhole = isSelected
		}
		for (const id of this.lastSyncedSelection) if (!newSelectedIds.has(id)) restyle(id, false)
		for (const id of newSelectedIds) if (!this.lastSyncedSelection.has(id)) restyle(id, true)
		if (ghostInstanceChanged) this.syncInstances(model, newSelectedIds)
		// P4.1: only the small selected-edge overlay buffer rebuilds here — the
		// base edge buffers are input-unchanged and skipped inside syncEdges.
		this.syncEdges(model, newSelectedIds)
		// Recomputing a widget frame would project every model vertex again.
		for (const widget of this.sectionGroup.children) {
			if (!(widget instanceof THREE.LineLoop)) continue
			const plane = getSectionPlanes(model)[widget.userData.sectionPlaneId]
			if (!plane) continue
			widget.material = newSelectedIds.has(plane.id)
				? this.sectionFrameSelectedMaterial
				: plane.active ? this.sectionFrameActiveMaterial : this.sectionFrameInactiveMaterial
		}
		// Dimension lines recolor on selection (skipped unless the annotation
		// selection actually changed).
		this.syncAnnotations(model, newSelectedIds)
		this.lastSyncedSelection = newSelectedIds
		this.dirty()
	}

	private syncFaces(model: SceneModel, selectedIds: Set<string>): void {
		// Remove deleted faces (front + back mesh SHARE one geometry — dispose once)
		for (const [id, mesh] of this.faceMeshes) {
			if (!model.faces[id]) {
				this.faceGroup.remove(mesh)
				mesh.geometry.dispose()
				this.faceMeshes.delete(id)
				this.faceGeomDeps.delete(id)
			}
		}

		// While an edit context is open the root soup is outside the context —
		// render it dimmed and never selection-highlighted.
		const dimRoot = this.editingPath.length > 0

		const smoothMap = this.getSmoothNormals(model)

		// Add/update faces. Hidden faces render GHOSTED (dimmed material) while
		// View → Hidden Geometry is on, invisible otherwise (P3.4).
		for (const face of Object.values(model.faces)) {
			const layer = model.layers[face.layerId]
			const visible = (!face.hidden || this.hiddenGeometry) && (layer ? layer.visible : true)
			const ghost = face.hidden && this.hiddenGeometry

			if (this.faceMeshes.has(face.id)) {
				// Update existing mesh. P4.1: rebuild the geometry ONLY when its
				// inputs changed (face record, vertex records, material record,
				// smooth-normal values) — materials/visibility are reassigned
				// unconditionally (cheap, and identical to previous behavior).
				const mesh = this.faceMeshes.get(face.id)!
				const selected = !dimRoot && selectedIds.has(face.id)
				mesh.visible = visible
				if (this.faceGeometryDirty(face, model, smoothMap)) {
					this.updateFaceGeometry(mesh, face, model)
					this.faceGeomDeps.set(face.id, this.collectFaceGeomDeps(face, model, smoothMap))
				}
				mesh.material = dimRoot || (ghost && !selected) ? this.dimmedMaterial : this.getFaceMaterial(face, model, selected)
				const backMesh = mesh.children[0] as THREE.Mesh | undefined
				if (backMesh) backMesh.material = dimRoot || (ghost && !selected) ? this.dimmedBackMaterial : this.getBackFaceMaterial(selected, model, face.layerId)
			} else {
				// Create new mesh
				const selected = !dimRoot && selectedIds.has(face.id)
				const mesh = this.buildFaceMesh(face, model, selected)
				this.faceGeomDeps.set(face.id, this.collectFaceGeomDeps(face, model, smoothMap))
				if (dimRoot || (ghost && !selected)) {
					mesh.material = this.dimmedMaterial
					const backMesh = mesh.children[0] as THREE.Mesh | undefined
					if (backMesh) backMesh.material = this.dimmedBackMaterial
				}
				mesh.visible = visible
				this.faceGroup.add(mesh)
				this.faceMeshes.set(face.id, mesh)
			}
		}
	}

	/** P4.1 — snapshot the references a face's geometry was built from. */
	private collectFaceGeomDeps(face: Face, model: SceneModel, smoothMap: SmoothNormalMap): FaceGeomDeps {
		const vertexIds = face.holes?.length ? face.vertices.concat(face.holes.flat()) : face.vertices
		const mat = face.materialId ? model.materials[face.materialId] : undefined
		return {
			face,
			textureScaleU: mat?.textureScaleU,
			textureScaleV: mat?.textureScaleV,
			vertexIds,
			verts: vertexIds.map((vid) => model.vertices[vid]),
			smooth: smoothMap.size ? vertexIds.map((vid) => smoothMap.get(`${face.id}|${vid}`) ?? null) : null,
		}
	}

	/**
	 * P4.1 — true when the face's geometry inputs changed since it was built.
	 * Vertex positions are checked via vertex RECORD identity (moveVertices
	 * replaces moved vertex objects); smooth normals are value-compared since
	 * the map holds fresh arrays each recompute. A neighbor's edit can change
	 * this face's smoothed normals without touching its own records — the
	 * value compare catches exactly that case.
	 */
	private faceGeometryDirty(face: Face, model: SceneModel, smoothMap: SmoothNormalMap): boolean {
		const prev = this.faceGeomDeps.get(face.id)
		if (!prev || prev.face !== face) return true
		const mat = face.materialId ? model.materials[face.materialId] : undefined
		if (prev.textureScaleU !== mat?.textureScaleU || prev.textureScaleV !== mat?.textureScaleV) return true
		const verts = prev.vertexIds
		for (let i = 0; i < verts.length; i++) {
			if (prev.verts[i] !== model.vertices[verts[i]]) return true
		}
		if (!prev.smooth && !smoothMap.size) return false
		for (let i = 0; i < verts.length; i++) {
			const n = smoothMap.get(`${face.id}|${verts[i]}`) ?? null
			const p = prev.smooth?.[i] ?? null
			if (n === null || p === null) {
				if (n !== p) return true
				continue
			}
			if (n[0] !== p[0] || n[1] !== p[1] || n[2] !== p[2]) return true
		}
		return false
	}

	private buildFaceMesh(face: Face, model: SceneModel, selected: boolean): THREE.Mesh {
		const geometry = this.buildFaceGeometry(face, model, model.materials, this.getSmoothNormals(model))
		const material = this.getFaceMaterial(face, model, selected)

		const mesh = new THREE.Mesh(geometry, material)
		mesh.castShadow = true
		mesh.receiveShadow = true
		mesh.userData = { faceId: face.id, type: 'face' }
		mesh.name = `face_${face.id}`

		// Back-face mesh for double-sided rendering
		const backMat = this.getBackFaceMaterial(selected, model, face.layerId)
		const backMesh = new THREE.Mesh(geometry, backMat)
		backMesh.userData = { faceId: face.id, type: 'face_back' }
		backMesh.name = `face_back_${face.id}`
		mesh.add(backMesh)

		return mesh
	}

	// ─── Component Instances ───────────────────────────────────────────────────

	/**
	 * Sync instance objects, recursing into nested child instances
	 * (definition → geometry + child instances, matrices multiplied by the
	 * THREE scene graph).
	 *
	 * P4.1: a built group is KEPT across syncs while its signature (instance
	 * record ref, componentDefinitions/materials/layers dict refs, render
	 * style, hidden-geometry flag, dim/selection state) is unchanged.
	 * Definition face/edge geometry is built once per definition (shared
	 * BufferGeometries across all instances, see DefRenderCache).
	 *
	 * Edit-in-place: instances along `editingPath` render with their ancestor
	 * soups dimmed and the open definition's content full-brightness (with
	 * per-entity selection); everything off the path is dimmed.
	 */
	private syncInstances(model: SceneModel, selectedIds: Set<string>): void {
		const path = this.editingPath
		const pathKey = path.join('>')

		// 1) Tear down instance objects that are gone or whose signature changed.
		for (const [id, group] of this.instanceObjects) {
			const instance = model.componentInstances[id]
			const sig = this.instanceSigs.get(id)
			if (instance && sig && this.instanceSigValid(sig, instance, model, selectedIds, pathKey)) continue
			this.disposeInstanceObject(group)
			this.instanceGroup.remove(group)
			this.instanceObjects.delete(id)
			this.instanceSigs.delete(id)
		}

		// 2) Drop definition render caches whose inputs changed. Safe here:
		// any change that invalidates a cache (definition geometry replaced /
		// definition deleted / hidden-geometry flip) also changed every
		// instance signature above, so no surviving group references these
		// geometries. (getDefRenderCache re-validates lazily too.)
		for (const [defId, cache] of this.defRenderCaches) {
			const def = model.componentDefinitions[defId]
			if (!def || def.geometry !== cache.container || cache.hiddenGeometry !== this.hiddenGeometry) {
				this.disposeDefRenderCache(cache)
				this.defRenderCaches.delete(defId)
			}
		}

		// 3) Build missing instance objects.
		for (const instance of Object.values(model.componentInstances)) {
			if (this.instanceObjects.has(instance.id)) continue
			const def = model.componentDefinitions[instance.definitionId]
			if (!def) continue
			const onPath = path.length > 0 && path[0] === instance.id
			// Hidden instances render GHOSTED (dimmed) while View → Hidden
			// Geometry is on, invisible otherwise (P3.4).
			const ghost = instance.hidden && this.hiddenGeometry
			const dimmed = (path.length > 0 && !onPath) || ghost
			const selectedAsWhole = path.length === 0 && selectedIds.has(instance.id)
			const group = this.buildInstanceObject(instance, def, model, selectedIds, {
				openPath: onPath ? path.slice(1) : null,
				dimmed,
				selectedAsWhole,
			}, 0)
			const layer = model.layers[instance.layerId]
			group.visible = (!instance.hidden || this.hiddenGeometry) && (layer ? layer.visible : true)
			this.instanceGroup.add(group)
			this.instanceObjects.set(instance.id, group)
			this.instanceSigs.set(instance.id, {
				instance,
				defs: model.componentDefinitions,
				materials: model.materials,
				layers: model.layers,
				renderStyle: this.currentRenderStyle,
				hiddenGeometry: this.hiddenGeometry,
				onPath,
				pathKey: onPath ? pathKey : '',
				dimmed,
				selectedAsWhole,
				selKey: onPath ? SceneSync.selectionKey(selectedIds) : '',
			})
		}
	}

	/** Stable content key for a selection set (order-independent). */
	private static selectionKey(ids: Set<string>): string {
		return [...ids].sort().join(',')
	}

	/** P4.1 — can this instance's built group be kept as-is for this sync? */
	private instanceSigValid(
		sig: InstanceRenderSig,
		instance: ComponentInstance,
		model: SceneModel,
		selectedIds: Set<string>,
		pathKey: string,
	): boolean {
		if (
			sig.instance !== instance ||
			sig.defs !== model.componentDefinitions ||
			sig.materials !== model.materials ||
			sig.layers !== model.layers ||
			sig.renderStyle !== this.currentRenderStyle ||
			sig.hiddenGeometry !== this.hiddenGeometry
		) return false
		const path = this.editingPath
		const onPath = path.length > 0 && path[0] === instance.id
		const ghost = instance.hidden && this.hiddenGeometry
		const dimmed = (path.length > 0 && !onPath) || ghost
		const selectedAsWhole = path.length === 0 && selectedIds.has(instance.id)
		if (sig.onPath !== onPath || sig.dimmed !== dimmed || sig.selectedAsWhole !== selectedAsWhole) return false
		if (sig.pathKey !== (onPath ? pathKey : '')) return false
		// Only the open-context instance renders selection-dependent content.
		if (onPath && sig.selKey !== SceneSync.selectionKey(selectedIds)) return false
		return true
	}

	// ─── Definition render cache (P4.1) ────────────────────────────────────────

	private getDefRenderCache(def: ComponentDefinition): DefRenderCache {
		let cache = this.defRenderCaches.get(def.id)
		if (!cache || cache.container !== def.geometry || cache.hiddenGeometry !== this.hiddenGeometry) {
			if (cache) this.disposeDefRenderCache(cache)
			cache = {
				container: def.geometry,
				hiddenGeometry: this.hiddenGeometry,
				faceGeos: new Map(),
				edgesBuilt: false,
				edgeGeo: null,
				hiddenEdgeGeo: null,
			}
			this.defRenderCaches.set(def.id, cache)
		}
		return cache
	}

	/**
	 * Shared face geometry for a definition face — built once per definition
	 * and reused by every instance. Rebuilt per face when the face's MATERIAL
	 * record changed (texture scale is baked into the UVs); the geometry
	 * container itself is immutable, so face/vertex changes always come with
	 * a new container (cache-level invalidation).
	 */
	private getDefFaceGeometry(
		cache: DefRenderCache,
		face: Face,
		geo: DefinitionGeometry,
		materials: Record<string, Material>,
		smoothMap: SmoothNormalMap,
	): THREE.BufferGeometry | null {
		const mat = face.materialId ? materials[face.materialId] : undefined
		const entry = cache.faceGeos.get(face.id)
		if (entry && entry.material === mat) return entry.geometry
		if (entry) {
			entry.geometry.dispose()
			cache.faceGeos.delete(face.id)
		}
		try {
			const geometry = this.buildFaceGeometry(face, geo, materials, smoothMap)
			cache.faceGeos.set(face.id, { geometry, material: mat })
			return geometry
		} catch {
			return null
		}
	}

	/**
	 * Shared normal/hidden edge batch geometries for a definition (selection-
	 * independent: selected edges stay in the base batch and are covered by a
	 * per-instance overlay drawn after it — see buildInstanceObject).
	 */
	private ensureDefEdgeGeometries(cache: DefRenderCache, geo: DefinitionGeometry): void {
		if (cache.edgesBuilt) return
		cache.edgesBuilt = true
		const normalPositions: number[] = []
		const hiddenPositions: number[] = []
		for (const edge of Object.values(geo.edges)) {
			const invisible = edge.hidden || edge.soft
			if (invisible && !this.hiddenGeometry) continue
			const v1 = geo.vertices[edge.v1]
			const v2 = geo.vertices[edge.v2]
			if (!v1 || !v2) continue
			const target = invisible ? hiddenPositions : normalPositions
			target.push(v1.x, v1.y, v1.z, v2.x, v2.y, v2.z)
		}
		if (normalPositions.length > 0) {
			const lineGeo = new THREE.BufferGeometry()
			lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(normalPositions, 3))
			cache.edgeGeo = lineGeo
		}
		if (hiddenPositions.length > 0) {
			const lineGeo = new THREE.BufferGeometry()
			lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(hiddenPositions, 3))
			// lineDistance is a geometry attribute — compute it ONCE here (via a
			// throwaway LineSegments) so every sharing instance gets dashes.
			new THREE.LineSegments(lineGeo, this.hiddenEdgeMaterial).computeLineDistances()
			cache.hiddenEdgeGeo = lineGeo
		}
	}

	private disposeDefRenderCache(cache: DefRenderCache): void {
		for (const entry of cache.faceGeos.values()) entry.geometry.dispose()
		cache.faceGeos.clear()
		cache.edgeGeo?.dispose()
		cache.hiddenEdgeGeo?.dispose()
		cache.edgeGeo = null
		cache.hiddenEdgeGeo = null
	}

	private buildInstanceObject(
		instance: ComponentInstance,
		def: ComponentDefinition,
		model: SceneModel,
		selectedIds: Set<string>,
		opts: {
			/** Remaining editing path below this instance; null = off the path.
			 *  [] = this instance IS the open context. */
			openPath: string[] | null
			dimmed: boolean
			selectedAsWhole: boolean
		},
		depth: number,
	): THREE.Group {
		const group = new THREE.Group()
		group.name = `instance_${instance.id}`
		group.userData = { instanceId: instance.id, type: 'instance' }

		const geo = def.geometry
		const isOpenContext = opts.openPath !== null && opts.openPath.length === 0
		const isAncestorOfOpen = opts.openPath !== null && opts.openPath.length > 0
		// The soup of an ancestor of the open context is outside the context.
		const soupDimmed = opts.dimmed || isAncestorOfOpen

		// P4.1: face/edge geometry comes from the shared per-definition cache —
		// built once, reused by every instance of this definition.
		const cache = this.getDefRenderCache(def)
		const defSmoothNormals = this.getSmoothNormals(geo)
		for (const face of Object.values(geo.faces)) {
			if ((face.hidden && !this.hiddenGeometry) || face.vertices.length < 3) continue
			const geometry = this.getDefFaceGeometry(cache, face, geo, model.materials, defSmoothNormals)
			if (!geometry) continue
			let material: THREE.Material
			let backMaterial: THREE.Material
			if (opts.selectedAsWhole) {
				material = this.highlightMaterial
				backMaterial = this.highlightBackMaterial
			} else if (soupDimmed || face.hidden) {
				// face.hidden only reaches here while Hidden Geometry is on → ghost.
				material = this.dimmedMaterial
				backMaterial = this.dimmedBackMaterial
			} else {
				const faceSelected = isOpenContext && selectedIds.has(face.id)
				// Color-by-tag colors instance faces by the INSTANCE's tag (P3.6).
				material = this.getFaceMaterial(face, model, faceSelected, instance.layerId)
				backMaterial = this.getBackFaceMaterial(faceSelected, model, instance.layerId)
			}
			const mesh = new THREE.Mesh(geometry, material)
			mesh.castShadow = true
			mesh.receiveShadow = true
			mesh.userData = { instanceId: instance.id, type: 'instance_face', face, tagLayerId: instance.layerId, sharedGeo: true }
			const backMesh = new THREE.Mesh(geometry, backMaterial)
			backMesh.userData = { instanceId: instance.id, type: 'instance_face_back', tagLayerId: instance.layerId, sharedGeo: true }
			mesh.add(backMesh)
			group.add(mesh)
		}

		// Batched edge lines for the definition — shared geometries from the
		// cache. Soft/hidden edges are omitted unless View → Hidden Geometry is
		// on, in which case they render as a dashed batch (P2.11). Inside the
		// open context, selected edges get a small per-instance OVERLAY batch
		// drawn after the base (renderOrder 1) so the base buffers stay
		// selection-independent and shareable.
		this.ensureDefEdgeGeometries(cache, geo)
		const normalEdgeMaterial = opts.selectedAsWhole
			? this.selectedEdgeMaterial
			: soupDimmed
				? this.dimmedEdgeMaterial
				: this.edgeMaterial
		if (cache.edgeGeo) {
			const lines = new THREE.LineSegments(cache.edgeGeo, normalEdgeMaterial)
			lines.name = 'instance_edges'
			lines.userData = { instanceId: instance.id, type: 'instance_edges', sharedGeo: true }
			group.add(lines)
		}
		if (cache.hiddenEdgeGeo) {
			const lines = new THREE.LineSegments(
				cache.hiddenEdgeGeo,
				opts.selectedAsWhole ? this.selectedEdgeMaterial : soupDimmed ? this.dimmedEdgeMaterial : this.hiddenEdgeMaterial,
			)
			lines.name = 'instance_edges_hidden'
			lines.userData = { instanceId: instance.id, type: 'instance_edges_hidden', sharedGeo: true }
			group.add(lines)
		}
		if (isOpenContext) {
			const selectedPositions: number[] = []
			for (const edge of Object.values(geo.edges)) {
				if (!selectedIds.has(edge.id)) continue
				const invisible = edge.hidden || edge.soft
				if (invisible && !this.hiddenGeometry) continue
				const v1 = geo.vertices[edge.v1]
				const v2 = geo.vertices[edge.v2]
				if (!v1 || !v2) continue
				selectedPositions.push(v1.x, v1.y, v1.z, v2.x, v2.y, v2.z)
			}
			if (selectedPositions.length > 0) {
				const lineGeo = new THREE.BufferGeometry()
				lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(selectedPositions, 3))
				const lines = new THREE.LineSegments(lineGeo, this.selectedEdgeMaterial)
				lines.name = 'instance_edges_selected'
				// Drawn after the base batch — the blue overlay covers the shared
				// base segments at identical depth (LEqual).
				lines.renderOrder = 1
				lines.userData = { instanceId: instance.id, type: 'instance_edges_selected' }
				group.add(lines)
			}
		}

		// Nested child instances (matrices compose through the scene graph).
		if (depth < 32) {
			for (const child of Object.values(geo.instances ?? {})) {
				const childDef = model.componentDefinitions[child.definitionId]
				if (!childDef) continue
				let childOpts: typeof opts
				if (isAncestorOfOpen && opts.openPath![0] === child.id) {
					childOpts = { openPath: opts.openPath!.slice(1), dimmed: false, selectedAsWhole: false }
				} else if (isAncestorOfOpen) {
					childOpts = { openPath: null, dimmed: true, selectedAsWhole: false }
				} else if (isOpenContext) {
					childOpts = { openPath: null, dimmed: false, selectedAsWhole: selectedIds.has(child.id) }
				} else {
					childOpts = { openPath: null, dimmed: opts.dimmed, selectedAsWhole: opts.selectedAsWhole }
				}
				const childGroup = this.buildInstanceObject(child, childDef, model, selectedIds, childOpts, depth + 1)
				const layer = model.layers[child.layerId]
				childGroup.visible = (!child.hidden || this.hiddenGeometry) && (layer ? layer.visible : true)
				group.add(childGroup)
			}
		}

		group.matrixAutoUpdate = false
		group.matrix.fromArray(instance.transform)
		group.matrixWorldNeedsUpdate = true

		return group
	}

	/**
	 * Re-style an instance's meshes/edges for selection or render-style
	 * changes (root context only — traverses nested children so the whole
	 * subtree follows the top-level instance's selection state).
	 */
	private applyInstanceMaterials(group: THREE.Group, model: SceneModel, selected: boolean): void {
		group.traverse(child => {
			if (child instanceof THREE.LineSegments) {
				// Selected-edge overlays only exist inside an open edit context,
				// where this method is never used — guard anyway.
				if (child.userData.type === 'instance_edges_selected') return
				child.material = selected
					? this.selectedEdgeMaterial
					: child.userData.type === 'instance_edges_hidden'
						? this.hiddenEdgeMaterial
						: this.edgeMaterial
			} else if (child instanceof THREE.Mesh) {
				const tagLayerId = child.userData.tagLayerId as string | undefined
				if (child.userData.type === 'instance_face') {
					const face = child.userData.face as Face | undefined
					if (face) child.material = this.getFaceMaterial(face, model, selected, tagLayerId)
				} else if (child.userData.type === 'instance_face_back') {
					child.material = this.getBackFaceMaterial(selected, model, tagLayerId)
				}
			}
		})
	}

	private disposeInstanceObject(group: THREE.Group): void {
		group.traverse(child => {
			// P4.1: geometries marked sharedGeo belong to the per-definition
			// render cache (shared across instances) — the cache owns their
			// disposal. Only per-instance geometry (selected-edge overlays)
			// is disposed with the group.
			if (child.userData?.sharedGeo) return
			if (child instanceof THREE.LineSegments) {
				child.geometry.dispose()
			} else if (child instanceof THREE.Mesh && child.userData.type === 'instance_face') {
				// Front mesh owns the geometry; the back mesh shares it.
				child.geometry.dispose()
			}
		})
	}

	/**
	 * Build face geometry with positions + planar-projected UVs. UVs project
	 * each vertex into the face's plane basis (buildPlaneAxes — the same basis
	 * the drawing plane uses), scaled by the face material's texture scale
	 * (world units per repeat). This yields SketchUp-like default texture
	 * mapping on any face orientation. `materials` is the ROOT model's material
	 * dict — definition geometry has no materials of its own, so instance
	 * faces resolve against the same dict.
	 */
	private buildFaceGeometry(
		face: Face,
		model: VertexSource,
		materials: Record<string, Material>,
		smoothNormals?: SmoothNormalMap,
	): THREE.BufferGeometry {
		// P0.4 hole support: positions = outer loop followed by hole-loop
		// vertices; indices exclude the hole regions (shared helper).
		const { positions, vertexIds, indices } = getFaceTriangulation(model, face)

		const mat = face.materialId ? materials[face.materialId] : undefined
		const scaleU = mat?.textureScaleU && mat.textureScaleU > 0 ? mat.textureScaleU : DEFAULT_TEXTURE_SCALE
		const scaleV = mat?.textureScaleV && mat.textureScaleV > 0 ? mat.textureScaleV : DEFAULT_TEXTURE_SCALE
		const uvArray = planarFaceUVs(positions, face.normal, scaleU, scaleV)

		const posArray = new Float32Array(positions.length * 3)
		for (let i = 0; i < positions.length; i++) {
			const [x, y, z] = positions[i]
			posArray[i * 3] = x
			posArray[i * 3 + 1] = y
			posArray[i * 3 + 2] = z
		}

		const geo = new THREE.BufferGeometry()
		geo.setAttribute('position', new THREE.BufferAttribute(posArray, 3))
		geo.setAttribute('uv', new THREE.BufferAttribute(uvArray, 2))
		geo.setIndex(indices)
		geo.computeVertexNormals()

		// P2.11 smooth shading: vertices on smooth-edge boundaries take the
		// accumulated cross-face normal instead of the flat face normal. The
		// geometry's vertex order is exactly the triangulation's vertexIds
		// order (outer loop first, then hole-loop vertices — P0.4).
		if (smoothNormals && smoothNormals.size > 0) {
			const normalAttr = geo.getAttribute('normal') as THREE.BufferAttribute
			let touched = false
			for (let i = 0; i < vertexIds.length; i++) {
				const n = smoothNormals.get(`${face.id}|${vertexIds[i]}`)
				if (n) {
					normalAttr.setXYZ(i, n[0], n[1], n[2])
					touched = true
				}
			}
			if (touched) normalAttr.needsUpdate = true
		}

		return geo
	}

	private updateFaceGeometry(mesh: THREE.Mesh, face: Face, model: SceneModel): void {
		const newGeo = this.buildFaceGeometry(face, model, model.materials, this.getSmoothNormals(model))
		// Front and back mesh SHARE one geometry — dispose the old one ONCE
		// (P4.1 fix: it was disposed twice, once per mesh).
		const oldGeo = mesh.geometry
		mesh.geometry = newGeo
		const backMesh = mesh.children[0] as THREE.Mesh | undefined
		if (backMesh) backMesh.geometry = newGeo
		oldGeo.dispose()
	}

	/**
	 * Front material for a face. `tagLayerId` overrides the layer used by the
	 * color-by-tag style (P3.6) — instance faces color by the INSTANCE's tag,
	 * not by the face's own definition-local tag.
	 */
	private getFaceMaterial(face: Face, model: SceneModel, selected: boolean, tagLayerId?: string): THREE.Material {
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
			case 'colorbytag':
				return this.getTagColorMaterials(model, tagLayerId ?? face.layerId).front
			default: // 'shaded'
				if (face.materialId && model.materials[face.materialId]) {
					return this.getOrCreateMaterial(model.materials[face.materialId])
				}
				return this.defaultMaterial
		}
	}

	/**
	 * Back material. `model`/`tagLayerId` feed the color-by-tag style; call
	 * sites that can't resolve a layer fall back to the default back material.
	 */
	private getBackFaceMaterial(selected: boolean, model?: SceneModel, tagLayerId?: string): THREE.Material {
		if (selected) return this.highlightBackMaterial

		switch (this.currentRenderStyle) {
			case 'wireframe':
				return this.invisibleMaterial
			case 'hiddenLine':
				return this.hiddenLineBackMaterial
			case 'monochrome':
				return this.monochromeBackMaterial
			case 'xray':
				return this.xrayBackMaterial
			case 'colorbytag':
				if (model && tagLayerId) return this.getTagColorMaterials(model, tagLayerId).back
				return this.defaultBackMaterial
			default: // 'shaded'
				return this.defaultBackMaterial
		}
	}

	/** Cached front/back materials for a layer's color (color-by-tag, P3.6). */
	private getTagColorMaterials(model: SceneModel, layerId: string): { front: THREE.MeshLambertMaterial; back: THREE.MeshLambertMaterial } {
		const color = model.layers[layerId]?.color ?? '#888888'
		let entry = this.tagColorMaterials.get(color)
		if (!entry) {
			const front = this.createShadedMaterial(new THREE.Color(color).getHex(), THREE.FrontSide)
			const back = this.createShadedMaterial(new THREE.Color(color).multiplyScalar(0.55).getHex(), THREE.BackSide)
			entry = { front, back }
			this.tagColorMaterials.set(color, entry)
		}
		return entry
	}

	private getOrCreateMaterial(mat: Material): THREE.MeshLambertMaterial {
		const cached = this.materialCache.get(mat.id)
		if (cached && cached.color === mat.color && cached.opacity === mat.opacity && cached.textureUrl === mat.textureUrl) {
			return cached.material
		}

		// Parameters changed (or first build) — dispose the stale material and
		// release its texture if no other material still references it.
		if (cached) {
			this.disposeCachedMaterial(mat.id, cached)
		}

		const threeMat = new THREE.MeshLambertMaterial({
			// Color tints the texture (SketchUp-style colorize): Lambert multiplies
			// the map by .color. The MaterialsPanel resets color to white when a
			// texture is attached, so untinted textures render true.
			color: new THREE.Color(mat.color),
			opacity: mat.opacity,
			transparent: mat.opacity < 1,
			side: THREE.FrontSide,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
			clippingPlanes: this.activeClippingPlanes,
		})
		if (mat.textureUrl) this.attachTexture(threeMat, mat.textureUrl)
		this.materialCache.set(mat.id, { material: threeMat, color: mat.color, opacity: mat.opacity, textureUrl: mat.textureUrl })
		return threeMat
	}

	/**
	 * Assign the (cached) texture for a data URL to a material. Images decode
	 * async — the material renders color-only until the image arrives, then
	 * .map is assigned and needsUpdate recompiles it (no black faces while
	 * loading, no flicker of existing geometry).
	 */
	private attachTexture(target: THREE.MeshLambertMaterial, dataUrl: string): void {
		let entry = this.textureCache.get(dataUrl)
		if (!entry) {
			const texture = new THREE.Texture()
			texture.wrapS = THREE.RepeatWrapping
			texture.wrapT = THREE.RepeatWrapping
			texture.colorSpace = THREE.SRGBColorSpace
			const created: CachedTexture = { texture, loaded: false, waiting: [] }
			const img = new Image()
			img.onload = () => {
				texture.image = img
				texture.needsUpdate = true
				created.loaded = true
				for (const waiting of created.waiting) {
					waiting.map = texture
					waiting.needsUpdate = true
				}
				created.waiting.length = 0
				this.dirty()
			}
			img.src = dataUrl
			this.textureCache.set(dataUrl, created)
			entry = created
		}
		if (entry.loaded) {
			target.map = entry.texture
			target.needsUpdate = true
		} else {
			entry.waiting.push(target)
		}
	}

	/** Dispose a stale cache entry; drop its texture when no other material shares it. */
	private disposeCachedMaterial(id: string, cached: CachedMaterial): void {
		cached.material.dispose()
		this.materialCache.delete(id)
		const url = cached.textureUrl
		if (!url) return
		for (const [otherId, other] of this.materialCache) {
			if (otherId !== id && other.textureUrl === url) return // still shared
		}
		const tex = this.textureCache.get(url)
		if (tex) {
			tex.texture.dispose()
			this.textureCache.delete(url)
		}
	}

	/** Drop cache entries for materials that no longer exist in the model. */
	private pruneMaterialCache(model: SceneModel): void {
		for (const [id, cached] of this.materialCache) {
			if (!model.materials[id]) this.disposeCachedMaterial(id, cached)
		}
		// Color-by-tag materials keyed by color — drop colors no layer carries.
		if (this.tagColorMaterials.size > 0) {
			const liveColors = new Set(Object.values(model.layers).map((l) => l.color))
			for (const [color, entry] of this.tagColorMaterials) {
				if (!liveColors.has(color)) {
					entry.front.dispose()
					entry.back.dispose()
					this.tagColorMaterials.delete(color)
				}
			}
		}
	}

	/**
	 * P4.1 — split into a selection-INDEPENDENT base rebuild (normal + hidden
	 * dashed buckets, containing ALL visible edges) and a small selected-edge
	 * OVERLAY batch drawn after the base (renderOrder 1 — blue covers the base
	 * segments at identical depth). Each part rebuilds only when its inputs
	 * changed: the base when the edge/vertex/layer dicts (by reference), the
	 * hidden-geometry flag or the edit-context dim state changed; the overlay
	 * additionally when the selected-edge set changed. Selection changes
	 * therefore rebuild only the overlay; face-only edits rebuild nothing.
	 */
	private syncEdges(model: SceneModel, selectedIds: Set<string>): void {
		// While an edit context is open the root soup is dimmed & unselectable.
		const dimRoot = this.editingPath.length > 0

		const d = this.edgeBaseDeps
		const baseValid =
			!!d &&
			d.edges === model.edges &&
			d.vertices === model.vertices &&
			d.layers === model.layers &&
			d.hiddenGeometry === this.hiddenGeometry &&
			d.dimRoot === dimRoot

		if (!baseValid) {
			if (this.edgeLineSegments) {
				this.edgeGroup.remove(this.edgeLineSegments)
				this.edgeLineSegments.geometry.dispose()
				this.edgeLineSegments = null
			}
			if (this.hiddenLineSegments) {
				this.edgeGroup.remove(this.hiddenLineSegments)
				this.hiddenLineSegments.geometry.dispose()
				this.hiddenLineSegments = null
			}

			const normalPositions: number[] = []
			const hiddenPositions: number[] = []

			for (const edge of Object.values(model.edges)) {
				const layer = model.layers[edge.layerId]
				if (layer && !layer.visible) continue
				// P2.11: soft edges draw no line; hidden edges stay hidden. Both
				// render as a dashed batch while View → Hidden Geometry is on.
				const invisible = edge.hidden || edge.soft
				if (invisible && !this.hiddenGeometry) continue

				const v1 = model.vertices[edge.v1]
				const v2 = model.vertices[edge.v2]
				if (!v1 || !v2) continue

				const target = invisible ? hiddenPositions : normalPositions
				target.push(v1.x, v1.y, v1.z, v2.x, v2.y, v2.z)
			}

			if (normalPositions.length > 0) {
				const geo = new THREE.BufferGeometry()
				geo.setAttribute('position', new THREE.Float32BufferAttribute(normalPositions, 3))
				this.edgeLineSegments = new THREE.LineSegments(geo, dimRoot ? this.dimmedEdgeMaterial : this.edgeMaterial)
				this.edgeLineSegments.name = 'edges_normal'
				this.edgeGroup.add(this.edgeLineSegments)
			}

			if (hiddenPositions.length > 0) {
				const geo = new THREE.BufferGeometry()
				geo.setAttribute('position', new THREE.Float32BufferAttribute(hiddenPositions, 3))
				this.hiddenLineSegments = new THREE.LineSegments(geo, dimRoot ? this.dimmedEdgeMaterial : this.hiddenEdgeMaterial)
				this.hiddenLineSegments.computeLineDistances()
				this.hiddenLineSegments.name = 'edges_hidden_geometry'
				this.edgeGroup.add(this.hiddenLineSegments)
			}

			this.edgeBaseDeps = {
				edges: model.edges,
				vertices: model.vertices,
				layers: model.layers,
				hiddenGeometry: this.hiddenGeometry,
				dimRoot,
			}
		}

		// Selected-edge overlay (never shown while an edit context dims the root).
		const selectedEdgeIds: string[] = []
		if (!dimRoot) {
			for (const id of selectedIds) {
				const edge = model.edges[id]
				if (!edge) continue
				const layer = model.layers[edge.layerId]
				if (layer && !layer.visible) continue
				const invisible = edge.hidden || edge.soft
				if (invisible && !this.hiddenGeometry) continue
				selectedEdgeIds.push(id)
			}
		}
		const selKey = selectedEdgeIds.sort().join(',')
		if (baseValid && selKey === this.lastSelectedEdgeKey) return
		this.lastSelectedEdgeKey = selKey

		if (this.selectedLineSegments) {
			this.edgeGroup.remove(this.selectedLineSegments)
			this.selectedLineSegments.geometry.dispose()
			this.selectedLineSegments = null
		}
		if (selectedEdgeIds.length > 0) {
			const selectedPositions: number[] = []
			for (const id of selectedEdgeIds) {
				const edge = model.edges[id]
				const v1 = model.vertices[edge.v1]
				const v2 = model.vertices[edge.v2]
				if (!v1 || !v2) continue
				selectedPositions.push(v1.x, v1.y, v1.z, v2.x, v2.y, v2.z)
			}
			if (selectedPositions.length > 0) {
				const geo = new THREE.BufferGeometry()
				geo.setAttribute('position', new THREE.Float32BufferAttribute(selectedPositions, 3))
				this.selectedLineSegments = new THREE.LineSegments(geo, this.selectedEdgeMaterial)
				this.selectedLineSegments.name = 'edges_selected'
				// Drawn after the base batch so blue wins at identical depth.
				this.selectedLineSegments.renderOrder = 1
				this.edgeGroup.add(this.selectedLineSegments)
			}
		}
	}

	// ─── Guides (Tape Measure) ─────────────────────────────────────────────────

	/**
	 * Rebuild all guide objects (dashed guide lines clamped to ±GUIDE_EXTENT,
	 * guide points as small cross markers with a dashed connector back to
	 * their measurement anchor). Guides are few — full rebuild per sync is fine.
	 */
	private syncGuides(model: SceneModel): void {
		// P4.1: guides depend only on the guides dict — skip when unchanged.
		const guides = model.guides ?? {}
		if (guides === this.lastGuidesRef) return
		this.lastGuidesRef = guides

		this.clearHelpers(this.guideGroup)

		for (const guide of Object.values(model.guides ?? {})) {
			if (guide.type === 'line') {
				const [ox, oy, oz] = guide.origin
				const [dx, dy, dz] = guide.direction
				const a = new THREE.Vector3(ox - dx * GUIDE_EXTENT, oy - dy * GUIDE_EXTENT, oz - dz * GUIDE_EXTENT)
				const b = new THREE.Vector3(ox + dx * GUIDE_EXTENT, oy + dy * GUIDE_EXTENT, oz + dz * GUIDE_EXTENT)
				const geo = new THREE.BufferGeometry().setFromPoints([a, b])
				const line = new THREE.Line(geo, this.guideLineMaterial)
				line.computeLineDistances()
				line.name = `guide_line_${guide.id}`
				line.userData = { guideId: guide.id, type: 'guide_line' }
				this.guideGroup.add(line)
			} else {
				// Cross marker: three short axis-aligned segments through the point
				const s = 0.75
				const { x, y, z } = guide
				const positions = [
					x - s, y, z, x + s, y, z,
					x, y - s, z, x, y + s, z,
					x, y, z - s, x, y, z + s,
				]
				const geo = new THREE.BufferGeometry()
				geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
				const cross = new THREE.LineSegments(geo, this.guidePointMaterial)
				cross.name = `guide_point_${guide.id}`
				cross.userData = { guideId: guide.id, type: 'guide_point' }
				this.guideGroup.add(cross)

				// Dashed connector back to the measurement anchor (SketchUp look)
				if (guide.anchor) {
					const connGeo = new THREE.BufferGeometry().setFromPoints([
						new THREE.Vector3(...guide.anchor),
						new THREE.Vector3(x, y, z),
					])
					const conn = new THREE.Line(connGeo, this.guideConnectorMaterial)
					conn.computeLineDistances()
					conn.name = `guide_point_connector_${guide.id}`
					conn.userData = { guideId: guide.id, type: 'guide_point_connector' }
					this.guideGroup.add(conn)
				}
			}
		}
	}

	// ─── Annotations (P2.6) ────────────────────────────────────────────────────

	/**
	 * Rebuild the 3D parts of annotations: for each visible DIMENSION, the two
	 * extension lines, the dimension line and the end ticks as one LineSegments
	 * batch (blue when selected). Text annotations have no 3D parts — their
	 * leader ends at a screen-space label, so leader + label are both drawn on
	 * the 2D overlay (renderer/AnnotationRenderer). Annotations are few — full
	 * rebuild per sync is fine.
	 */
	private syncAnnotations(model: SceneModel, selectedIds: Set<string>): void {
		// P4.1: dimension lines depend on the annotations dict, layer
		// visibility and which annotations are selected — skip when unchanged.
		const annotations = getAnnotations(model)
		const selKey = Object.keys(annotations)
			.filter((id) => selectedIds.has(id))
			.sort()
			.join(',')
		const deps = this.annotationDeps
		if (deps && deps.annotations === annotations && deps.layers === model.layers && deps.selKey === selKey) return
		this.annotationDeps = { annotations, layers: model.layers, selKey }

		this.clearHelpers(this.annotationGroup)

		for (const ann of Object.values(getAnnotations(model))) {
			if (ann.kind !== 'dimension' || !isAnnotationVisible(model, ann)) continue
			const layout = dimensionLayout(ann)
			const segs: [Vec3, Vec3][] = [
				layout.extA,
				layout.extB,
				[layout.lineA, layout.lineB],
				...layout.ticks,
			]
			const positions: number[] = []
			for (const [p1, p2] of segs) positions.push(...p1, ...p2)
			const geo = new THREE.BufferGeometry()
			geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
			const lines = new THREE.LineSegments(
				geo,
				selectedIds.has(ann.id) ? this.annotationSelectedMaterial : this.annotationLineMaterial,
			)
			lines.name = `annotation_${ann.id}`
			lines.userData = { annotationId: ann.id, type: 'annotation_dimension' }
			this.annotationGroup.add(lines)
		}
	}

	// ─── Section Planes (P2.5) ─────────────────────────────────────────────────

	/**
	 * View → Section Cuts: renderer-level enable/disable of the active cut.
	 * Model state (which plane is active) is untouched.
	 */
	setSectionCutsEnabled(enabled: boolean): void {
		if (this.sectionCutsEnabled === enabled) return
		this.sectionCutsEnabled = enabled
		if (this.lastSyncedModel) this.updateClipping(this.lastSyncedModel)
	}

	/** View → Section Planes: show/hide ALL plane widgets (cuts unaffected). */
	setSectionPlanesVisible(visible: boolean): void {
		this.sectionGroup.visible = visible
		this.dirty()
	}

	/**
	 * Rebuild the section-plane widgets (translucent quad + boundary frame per
	 * plane, sized to the model's projection onto the plane) and refresh the
	 * shared clipping array. Planes are few — full rebuild per sync is fine.
	 */
	private syncSectionPlanes(model: SceneModel, selectedIds: Set<string>): void {
		this.clearHelpers(this.sectionGroup)

		for (const sp of Object.values(getSectionPlanes(model))) {
			if (sp.hidden) continue // hidden widget — an active hidden plane still cuts
			const corners = sectionPlaneCorners(sectionPlaneFrame(model, sp))
			const selected = selectedIds.has(sp.id)

			// Translucent quad (pick surface visual; picking itself is analytic)
			const quadGeo = new THREE.BufferGeometry()
			const pos = new Float32Array(corners.flat())
			quadGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
			quadGeo.setIndex([0, 1, 2, 0, 2, 3])
			quadGeo.computeVertexNormals()
			const quad = new THREE.Mesh(quadGeo, sp.active ? this.sectionQuadActiveMaterial : this.sectionQuadInactiveMaterial)
			quad.name = `section_plane_${sp.id}`
			quad.userData = { sectionPlaneId: sp.id, type: 'section_plane' }
			quad.renderOrder = 2
			this.sectionGroup.add(quad)

			// Boundary frame (selection recolors it blue)
			const frameGeo = new THREE.BufferGeometry().setFromPoints(corners.map((c) => new THREE.Vector3(...c)))
			const frameMat = selected
				? this.sectionFrameSelectedMaterial
				: sp.active
					? this.sectionFrameActiveMaterial
					: this.sectionFrameInactiveMaterial
			const frame = new THREE.LineLoop(frameGeo, frameMat)
			frame.name = `section_plane_frame_${sp.id}`
			frame.userData = { sectionPlaneId: sp.id, type: 'section_plane_frame' }
			frame.renderOrder = 3
			this.sectionGroup.add(frame)
		}

		this.updateClipping(model)
	}

	/**
	 * Refresh the shared clipping array from the model's active plane. The cut
	 * keeps points p with normal·(p − origin) ≤ 0, i.e. geometry on the side
	 * the plane normal points TO is cut away — so THREE.Plane gets normal −n
	 * and constant n·origin (distanceToPoint(p) = n·origin − n·p ≥ 0 kept).
	 * The array is mutated IN PLACE (every clipped material holds a reference);
	 * materials only need a recompile sweep when the plane count changes.
	 */
	private updateClipping(model: SceneModel): void {
		const active = getActiveSectionPlane(model)
		const effective = this.sectionCutsEnabled ? active : null
		const key = effective
			? `${effective.normal[0]},${effective.normal[1]},${effective.normal[2]},${effective.origin[0]},${effective.origin[1]},${effective.origin[2]}`
			: ''
		if (key === this.lastClipKey) return
		this.lastClipKey = key
		this.dirty()

		const countChanged = (effective ? 1 : 0) !== this.activeClippingPlanes.length
		if (effective) {
			const [nx, ny, nz] = effective.normal
			const constant = nx * effective.origin[0] + ny * effective.origin[1] + nz * effective.origin[2]
			const plane = this.activeClippingPlanes[0] ?? new THREE.Plane()
			plane.normal.set(-nx, -ny, -nz)
			plane.constant = constant
			this.activeClippingPlanes[0] = plane
			this.activeClippingPlanes.length = 1
		} else {
			this.activeClippingPlanes.length = 0
		}

		// 0↔1 plane transitions need a shader recompile; plane-value changes are
		// picked up automatically each frame from the shared array.
		if (countChanged) {
			for (const mat of this.allClippedMaterials()) mat.needsUpdate = true
		}
	}

	/** Every live material carrying the shared clipping array. */
	private allClippedMaterials(): THREE.Material[] {
		const mats: THREE.Material[] = [
			this.defaultMaterial,
			this.defaultBackMaterial,
			this.edgeMaterial,
			this.selectedEdgeMaterial,
			this.highlightMaterial,
			this.highlightBackMaterial,
			this.hiddenLineMaterial,
			this.hiddenLineBackMaterial,
			this.monochromeMaterial,
			this.monochromeBackMaterial,
			this.xrayMaterial,
			this.xrayBackMaterial,
			this.dimmedMaterial,
			this.dimmedBackMaterial,
			this.dimmedEdgeMaterial,
			this.hiddenEdgeMaterial,
		]
		for (const cached of this.materialCache.values()) mats.push(cached.material)
		for (const entry of this.tagColorMaterials.values()) mats.push(entry.front, entry.back)
		return mats
	}

	// ─── Temporary Objects ────────────────────────────────────────────────────

	/** Only temporary tool previews own their materials. Other helpers share them. */
	private clearHelpers(group: THREE.Group): void {
		for (const child of group.children) {
			if (!(child instanceof THREE.Mesh || child instanceof THREE.Line)) continue
			child.geometry.dispose()
			if (group === this.tempGroup) child.material.dispose()
		}
		group.clear()
	}

	clearTemp(): void {
		this.clearHelpers(this.tempGroup)
		this.dirty()
	}

	addTempLine(p1: Vec3, p2: Vec3, color = 0x1a73e8): THREE.Line {
		const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...p1), new THREE.Vector3(...p2)])
		const mat = new THREE.LineBasicMaterial({ color, depthTest: false, linewidth: 2, fog: false })
		const line = new THREE.Line(geo, mat)
		line.renderOrder = 999
		this.tempGroup.add(line)
		this.dirty()
		return line
	}

	addTempPoint(pos: Vec3, color = 0x00ff00, size = 0.08): THREE.Mesh {
		const geo = new THREE.SphereGeometry(size, 8, 8)
		const mat = new THREE.MeshBasicMaterial({ color, depthTest: false, fog: false })
		const mesh = new THREE.Mesh(geo, mat)
		mesh.position.set(...pos)
		mesh.renderOrder = 1000
		this.tempGroup.add(mesh)
		this.dirty()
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
			fog: false,
		})
		const mesh = new THREE.Mesh(geo, mat)
		mesh.renderOrder = 998
		this.tempGroup.add(mesh)
		this.dirty()
		return mesh
	}

	addTempCircle(center: Vec3, radius: number, segments = 32, color = 0x1a73e8, normal?: Vec3): THREE.Line {
		// Oriented circle: build an in-plane basis for the given normal
		// (default = ground plane, matching the previous behavior).
		const { xAxis, yAxis } = buildPlaneAxes(normal ?? [0, 1, 0])
		const points: THREE.Vector3[] = []
		for (let i = 0; i <= segments; i++) {
			const angle = (i / segments) * Math.PI * 2
			const c = Math.cos(angle) * radius
			const s = Math.sin(angle) * radius
			points.push(new THREE.Vector3(
				center[0] + xAxis[0] * c + yAxis[0] * s,
				center[1] + xAxis[1] * c + yAxis[1] * s,
				center[2] + xAxis[2] * c + yAxis[2] * s,
			))
		}
		const geo = new THREE.BufferGeometry().setFromPoints(points)
		const mat = new THREE.LineBasicMaterial({ color, depthTest: false, fog: false })
		const line = new THREE.Line(geo, mat)
		line.renderOrder = 999
		this.tempGroup.add(line)
		this.dirty()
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
		const mat = new THREE.LineBasicMaterial({ color, depthTest: false, fog: false })
		const lines = new THREE.LineSegments(geo, mat)
		lines.renderOrder = 999
		this.tempGroup.add(lines)
		this.dirty()
		return lines
	}

	setEdgesVisible(show: boolean): void {
		this.edgeGroup.visible = show
		this.dirty()
	}

	/**
	 * Edge color override (P3.8 Styles panel). Recolors the shared edge
	 * material in place — root edge batches and instance edge batches all
	 * reference it, so no rebuild is needed. Selected/dimmed/hidden-geometry
	 * edge materials keep their own colors.
	 */
	setEdgeColor(hex: string): void {
		this.edgeMaterial.color.set(hex)
		this.dirty()
	}

	getFaceMeshById(faceId: string): THREE.Mesh | undefined {
		return this.faceMeshes.get(faceId)
	}

	dispose(): void {
		this.onDirty = null
		for (const group of [this.edgeGroup, this.guideGroup, this.sectionGroup, this.annotationGroup, this.tempGroup]) {
			this.clearHelpers(group)
			this.scene.remove(group)
		}
		if (this.editBoundaryLines) {
			this.scene.remove(this.editBoundaryLines)
			this.editBoundaryLines.geometry.dispose()
			this.editBoundaryLines = null
		}
		this.editBoundaryCorners = null
		for (const [, mesh] of this.faceMeshes) {
			mesh.geometry.dispose()
		}
		this.faceMeshes.clear()
		this.faceGeomDeps.clear()
		this.faceGroup.clear()
		this.scene.remove(this.faceGroup)
		for (const [, group] of this.instanceObjects) {
			this.disposeInstanceObject(group)
		}
		this.instanceObjects.clear()
		this.instanceSigs.clear()
		this.instanceGroup.clear()
		this.scene.remove(this.instanceGroup)
		for (const cache of this.defRenderCaches.values()) this.disposeDefRenderCache(cache)
		this.defRenderCaches.clear()
		this.edgeBaseDeps = null
		this.edgeLineSegments = this.selectedLineSegments = this.hiddenLineSegments = null
		this.smoothNormalMemo = null
		this.lastSyncedModel = null
		this.lastSyncedSelection = new Set()
		this.lastGuidesRef = null
		this.annotationDeps = null
		this.materialCache.forEach((entry) => entry.material.dispose())
		this.materialCache.clear()
		this.tagColorMaterials.forEach((entry) => {
			entry.front.dispose()
			entry.back.dispose()
		})
		this.tagColorMaterials.clear()
		this.textureCache.forEach((entry) => entry.texture.dispose())
		this.textureCache.clear()
		this.edgeMaterial.dispose()
		this.selectedEdgeMaterial.dispose()
		this.defaultMaterial.dispose()
		this.defaultBackMaterial.dispose()
		this.highlightMaterial.dispose()
		this.highlightBackMaterial.dispose()
		this.hiddenLineMaterial.dispose()
		this.hiddenLineBackMaterial.dispose()
		this.monochromeMaterial.dispose()
		this.monochromeBackMaterial.dispose()
		this.xrayMaterial.dispose()
		this.xrayBackMaterial.dispose()
		this.invisibleMaterial.dispose()
		this.dimmedMaterial.dispose()
		this.dimmedBackMaterial.dispose()
		this.dimmedEdgeMaterial.dispose()
		this.editBoundaryMaterial.dispose()
		this.hiddenEdgeMaterial.dispose()
		this.annotationLineMaterial.dispose()
		this.annotationSelectedMaterial.dispose()
		this.guideLineMaterial.dispose()
		this.guideConnectorMaterial.dispose()
		this.guidePointMaterial.dispose()
		this.sectionQuadActiveMaterial.dispose()
		this.sectionQuadInactiveMaterial.dispose()
		this.sectionFrameActiveMaterial.dispose()
		this.sectionFrameInactiveMaterial.dispose()
		this.sectionFrameSelectedMaterial.dispose()
	}
}
