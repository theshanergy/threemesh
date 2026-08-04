/**
 * InferenceEngine — snap and inference system.
 * Finds the most relevant geometric snap point for a given screen ray.
 */

import * as THREE from 'three'
import type { SceneModel, InferenceResult, InferenceType, Vec3 } from '@/types'
import {
	vec3Distance,
	vec3Sub,
	vec3Dot,
	vec3Add,
	vec3Scale,
	vec3Length,
	vec3Normalize,
	vec3Negate,
	distancePointToSegment,
	midpoint,
	closestPointOnSegmentToRay,
	worldToScreen as worldToScreenUtil,
	screenDistanceToPoint,
	vec3Centroid,
	rayFromCamera,
	screenToNDC,
	pointInPlanarPolygon,
} from '@/utils/math3d'
import { getModelAxes } from './Axes'
import { getVertexPos, getFaceVertexPositions, GUIDE_EXTENT } from './GeometryModel'
import { getFaceHoleLoops } from './FaceGeometry'
import { makePointTransformer, IDENTITY_MAT4 } from './GroupOperations'
import { polygonNormal } from '@/utils/math3d'
import {
	FULL_SCAN_LIMIT,
	ScreenBucketIndex,
	edgesNearPoint,
	isSpatialIndexingEnabled,
	type ScreenBucketQuery,
} from './SpatialIndex'
import type { Face } from '@/types'

// ─── Hidden Geometry Visibility (P2.11) ──────────────────────────────────────
// View → Hidden Geometry: while on, soft and hidden edges are pickable and
// snap candidates again (they render dashed). Renderer-level setting, kept as
// a module flag so every raycast/inference path sees it without threading a
// parameter through all tools. Set from the Viewport's view-options effect.

let hiddenGeometryPickable = false

export function setHiddenGeometryPickable(visible: boolean): void {
	hiddenGeometryPickable = visible
}

export function isHiddenGeometryPickable(): boolean {
	return hiddenGeometryPickable
}

/** True when the edge should be invisible to picking/inference right now. */
function edgeExcluded(edge: { hidden: boolean; soft: boolean }): boolean {
	return (edge.hidden || edge.soft) && !hiddenGeometryPickable
}

// ─── Tag Lock (P3.4) ─────────────────────────────────────────────────────────
// A locked tag/layer blocks SELECTION-STYLE picking (raycastModelAll and the
// tools built on it: Select click, Eraser, Move pick-up, Paint), which in turn
// blocks edit/erase of the locked entities. Inference SNAPPING deliberately
// still sees locked geometry (SketchUp infers to locked entities).

function layerLocked(model: SceneModel, layerId: string): boolean {
	const layer = model.layers[layerId]
	return !!layer && layer.locked
}

/** True when the entity can be picked/selected right now (P3.4 guards). */
export function isEntitySelectable(model: SceneModel, id: string): boolean {
	const layerVisible = (layerId: string): boolean => {
		const layer = model.layers[layerId]
		return !layer || layer.visible
	}
	const face = model.faces[id]
	if (face) {
		return !layerLocked(model, face.layerId) && layerVisible(face.layerId) && (!face.hidden || hiddenGeometryPickable)
	}
	const edge = model.edges[id]
	if (edge) {
		return !layerLocked(model, edge.layerId) && layerVisible(edge.layerId) && !edgeExcluded(edge)
	}
	const inst = model.componentInstances[id]
	if (inst) {
		// P3.11: instance.locked is a PER-OBJECT lock (SketchUp locks are
		// per-object; the P3.4 layer lock is per-tag) — same enforcement:
		// unselectable, hence unerasable/unmovable through every guarded path.
		return !inst.locked && !layerLocked(model, inst.layerId) && layerVisible(inst.layerId) && (!inst.hidden || hiddenGeometryPickable)
	}
	return false
}

/**
 * All selectable face/edge/instance ids of a (focus) model — the Select All
 * entity set. Skips hidden entities (unless Hidden Geometry is on), entities
 * on invisible layers, and entities on LOCKED layers (P3.4).
 */
export function collectSelectableIds(model: SceneModel): string[] {
	return [
		...Object.keys(model.faces),
		...Object.keys(model.edges),
		...Object.keys(model.componentInstances),
	].filter(id => isEntitySelectable(model, id))
}

// ─── Instance World Geometry ─────────────────────────────────────────────────

interface InstanceWorldGeometry {
	instanceId: string
	vertices: Vec3[]
	edges: Array<[Vec3, Vec3]>
	faces: Array<{ points: Vec3[]; normal: Vec3; holes: Vec3[][] }>
}

/**
 * Compute world-space geometry for every visible component instance
 * (definition geometry transformed by the instance matrix, recursing into
 * nested child instances with composed transforms). All geometry of a
 * top-level instance — including its descendants — is attributed to the
 * TOP-LEVEL instance id, so instances behave as closed objects from the
 * perspective of the current context.
 */
function collectInstanceWorldGeometry(model: SceneModel): InstanceWorldGeometry[] {
	const result: InstanceWorldGeometry[] = []
	for (const instance of Object.values(model.componentInstances)) {
		// Hidden instances are pick/snap candidates only while View → Hidden
		// Geometry is on (P3.4 — consistent with hidden edge handling).
		if (instance.hidden && !hiddenGeometryPickable) continue
		const layer = model.layers[instance.layerId]
		if (layer && !layer.visible) continue
		const acc: InstanceWorldGeometry = { instanceId: instance.id, vertices: [], edges: [], faces: [] }
		appendInstanceWorldGeometry(model, instance, IDENTITY_MAT4, acc, 0)
		if (acc.vertices.length > 0 || acc.edges.length > 0 || acc.faces.length > 0) {
			result.push(acc)
		}
	}
	return result
}

function appendInstanceWorldGeometry(
	model: SceneModel,
	instance: { definitionId: string; transform: number[]; hidden: boolean },
	parentTransform: number[],
	acc: InstanceWorldGeometry,
	depth: number,
): void {
	if (depth > 32) return
	const def = model.componentDefinitions[instance.definitionId]
	if (!def) return

	const matrix = new THREE.Matrix4()
		.fromArray(parentTransform)
		.multiply(new THREE.Matrix4().fromArray(instance.transform))
	const transform = matrix.toArray()
	const xform = makePointTransformer(transform)

	// Visibility guards (mirror raycastModelAll): hidden edges/faces and edges/
	// faces on hidden layers inside the definition are not snap candidates. A
	// vertex is kept only while a visible edge/face references it (isolated,
	// never-referenced vertices stay snappable).
	const layerVisible = (layerId: string): boolean => {
		const layer = model.layers[layerId]
		return !layer || layer.visible
	}
	const refAny = new Set<string>()
	const refVisible = new Set<string>()
	for (const e of Object.values(def.geometry.edges)) {
		refAny.add(e.v1)
		refAny.add(e.v2)
		if (!edgeExcluded(e) && layerVisible(e.layerId)) {
			refVisible.add(e.v1)
			refVisible.add(e.v2)
		}
	}
	for (const f of Object.values(def.geometry.faces)) {
		const visible = (!f.hidden || hiddenGeometryPickable) && layerVisible(f.layerId)
		for (const vid of f.vertices) {
			refAny.add(vid)
			if (visible) refVisible.add(vid)
		}
	}

	const worldPos = new Map<string, Vec3>()
	for (const v of Object.values(def.geometry.vertices)) {
		const p = xform([v.x, v.y, v.z])
		worldPos.set(v.id, p)
		if (refVisible.has(v.id) || !refAny.has(v.id)) acc.vertices.push(p)
	}

	for (const e of Object.values(def.geometry.edges)) {
		if (edgeExcluded(e) || !layerVisible(e.layerId)) continue
		const v1 = worldPos.get(e.v1)
		const v2 = worldPos.get(e.v2)
		if (v1 && v2) acc.edges.push([v1, v2])
	}

	for (const f of Object.values(def.geometry.faces)) {
		if ((f.hidden && !hiddenGeometryPickable) || !layerVisible(f.layerId)) continue
		if (f.vertices.length < 3) continue
		const points: Vec3[] = []
		let ok = true
		for (const vid of f.vertices) {
			const p = worldPos.get(vid)
			if (!p) { ok = false; break }
			points.push(p)
		}
		if (!ok) continue
		// Recompute the normal from world points (transform-aware).
		const normal = polygonNormal(points)
		const lenSq = normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]
		if (lenSq < 0.5) continue
		// Hole loops transformed to world space too (P0.4) — instance face
		// picks fall through holes like root faces. Broken loops are skipped.
		const holes: Vec3[][] = []
		for (const loop of f.holes ?? []) {
			if (loop.length < 3) continue
			const hpts: Vec3[] = []
			let hok = true
			for (const vid of loop) {
				const p = worldPos.get(vid)
				if (!p) { hok = false; break }
				hpts.push(p)
			}
			if (hok) holes.push(hpts)
		}
		acc.faces.push({ points, normal, holes })
	}

	for (const child of Object.values(def.geometry.instances ?? {})) {
		if ((child.hidden && !hiddenGeometryPickable) || !layerVisible(child.layerId)) continue
		appendInstanceWorldGeometry(model, child, transform, acc, depth + 1)
	}
}

// ─── Snap Geometry Cache (P4.2) ──────────────────────────────────────────────
// Per-model snapshot of everything the per-mousemove loops in computeInference
// and raycastModelAll used to recompute from scratch on every event: resolved
// vertex positions, visible-edge segments, face polygons with bounding boxes,
// and recursively-collected instance world geometry with bounding spheres.
// Cached in a WeakMap keyed by the (focus) model object — models are immutable
// and getFocusModel is memoized (P4.2), so the cache rebuilds once per
// OPERATION, not per mousemove. hiddenGeometryPickable is part of the key.
//
// Above FULL_SCAN_LIMIT entities a screen-space bucket index (rebuilt per
// camera pose) prefilters candidates near the cursor; below it the exact
// loops sweep all entries — bit-identical to the pre-P4.2 full scans.

interface CachedPoint {
	id: string
	pos: Vec3
	/** Passes computeInference's referenced-but-invisible vertex filter. */
	inferEligible: boolean
	isInstance: boolean
}

interface CachedEdge {
	id: string
	a: Vec3
	b: Vec3
	layerVisible: boolean
	layerLocked: boolean
	isInstance: boolean
}

interface CachedFace {
	face: Face
	points: Vec3[]
	/** Resolved hole-loop positions (P0.4) — ray hits inside fall through. */
	holes: Vec3[][]
	min: Vec3
	max: Vec3
	layerVisible: boolean
	layerLocked: boolean
}

interface CachedInstanceGeometry extends InstanceWorldGeometry {
	center: Vec3
	radius: number
}

interface SnapCache {
	hiddenFlag: boolean
	/** Model vertices (ALL of them — raycast tests every vertex) followed by
	 *  instance world vertices. */
	points: CachedPoint[]
	/** Model edges (dangling/excluded filtered) followed by instance edges. */
	edges: CachedEdge[]
	/** Entries [0, modelEdgeCount) of `edges` are model edges. */
	modelEdgeCount: number
	faces: CachedFace[]
	instances: CachedInstanceGeometry[]
	entityCount: number
	/** Lazy: unique visible-edge directions → member indices (parallel inference cap). */
	dirGroups: Array<{ members: number[] }> | null
	/** Lazy: model edge id → index into `edges` (perpendicular reference lookup). */
	edgeIndexById: Map<string, number> | null
	screen: ScreenBucketIndex | null
	screenKey: number[] | null
}

const snapCacheMap = new WeakMap<SceneModel, SnapCache>()

function buildSnapCache(model: SceneModel): SnapCache {
	const layerVisible = (layerId: string): boolean => {
		const layer = model.layers[layerId]
		return !layer || layer.visible
	}

	// Edge pass — mirrors the legacy visEdges construction exactly (refAny
	// before the exclusion check, refVisible only for visible resolved edges).
	const refAny = new Set<string>()
	const refVisible = new Set<string>()
	const edges: CachedEdge[] = []
	for (const edge of Object.values(model.edges)) {
		refAny.add(edge.v1)
		refAny.add(edge.v2)
		if (edgeExcluded(edge)) continue
		let a: Vec3, b: Vec3
		try {
			a = getVertexPos(model, edge.v1)
			b = getVertexPos(model, edge.v2)
		} catch {
			continue
		}
		const lv = layerVisible(edge.layerId)
		if (lv) {
			refVisible.add(edge.v1)
			refVisible.add(edge.v2)
		}
		edges.push({ id: edge.id, a, b, layerVisible: lv, layerLocked: layerLocked(model, edge.layerId), isInstance: false })
	}

	// Face pass — vertex-reference visibility (legacy uses !face.hidden here,
	// NOT the hidden-geometry flag; preserved) + resolved polygons with padded
	// bounding boxes for the ray slab prefilter.
	const faces: CachedFace[] = []
	for (const face of Object.values(model.faces)) {
		const visible = !face.hidden && layerVisible(face.layerId)
		for (const vid of face.vertices) {
			refAny.add(vid)
			if (visible) refVisible.add(vid)
		}
		let points: Vec3[]
		try {
			points = getFaceVertexPositions(model, face)
		} catch {
			continue
		}
		const min: Vec3 = [Infinity, Infinity, Infinity]
		const max: Vec3 = [-Infinity, -Infinity, -Infinity]
		for (const p of points) {
			for (let i = 0; i < 3; i++) {
				if (p[i] < min[i]) min[i] = p[i]
				if (p[i] > max[i]) max[i] = p[i]
			}
		}
		for (let i = 0; i < 3; i++) {
			min[i] -= 1e-6
			max[i] += 1e-6
		}
		faces.push({
			face,
			points,
			holes: getFaceHoleLoops(model, face).points,
			min,
			max,
			layerVisible: layerVisible(face.layerId),
			layerLocked: layerLocked(model, face.layerId),
		})
	}

	const points: CachedPoint[] = []
	for (const v of Object.values(model.vertices)) {
		points.push({
			id: v.id,
			pos: [v.x, v.y, v.z],
			inferEligible: !(refAny.has(v.id) && !refVisible.has(v.id)),
			isInstance: false,
		})
	}

	// Instance world geometry + bounding spheres.
	const instances: CachedInstanceGeometry[] = []
	for (const inst of collectInstanceWorldGeometry(model)) {
		const min: Vec3 = [Infinity, Infinity, Infinity]
		const max: Vec3 = [-Infinity, -Infinity, -Infinity]
		const extend = (p: Vec3): void => {
			for (let i = 0; i < 3; i++) {
				if (p[i] < min[i]) min[i] = p[i]
				if (p[i] > max[i]) max[i] = p[i]
			}
		}
		for (const p of inst.vertices) extend(p)
		for (const [a, b] of inst.edges) {
			extend(a)
			extend(b)
		}
		for (const f of inst.faces) for (const p of f.points) extend(p)
		let center: Vec3 = [0, 0, 0]
		let radius = 0
		if (min[0] !== Infinity) {
			center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
			const dx = max[0] - center[0]
			const dy = max[1] - center[1]
			const dz = max[2] - center[2]
			radius = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-6
		}
		instances.push({ ...inst, center, radius })
	}

	for (const inst of instances) {
		for (const pos of inst.vertices) {
			points.push({ id: inst.instanceId, pos, inferEligible: true, isInstance: true })
		}
	}
	const modelEdgeCount = edges.length
	for (const inst of instances) {
		for (const [a, b] of inst.edges) {
			edges.push({ id: inst.instanceId, a, b, layerVisible: true, layerLocked: false, isInstance: true })
		}
	}

	return {
		hiddenFlag: hiddenGeometryPickable,
		points,
		edges,
		modelEdgeCount,
		faces,
		instances,
		entityCount: points.length + edges.length,
		dirGroups: null,
		edgeIndexById: null,
		screen: null,
		screenKey: null,
	}
}

function getSnapCache(model: SceneModel): SnapCache {
	let cache = snapCacheMap.get(model)
	if (!cache || cache.hiddenFlag !== hiddenGeometryPickable) {
		cache = buildSnapCache(model)
		snapCacheMap.set(model, cache)
	}
	return cache
}

/** Fingerprint of the projection state the screen buckets were built for. */
function cameraKey(camera: THREE.Camera, w: number, h: number): number[] {
	const key: number[] = []
	const a = camera.matrixWorldInverse.elements
	const b = camera.projectionMatrix.elements
	for (let i = 0; i < 16; i++) key.push(a[i])
	for (let i = 0; i < 16; i++) key.push(b[i])
	key.push(w, h)
	return key
}

function keysEqual(a: number[], b: number[]): boolean {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
	return true
}

function ensureScreenIndex(cache: SnapCache, camera: THREE.Camera, w: number, h: number): ScreenBucketIndex {
	const key = cameraKey(camera, w, h)
	if (cache.screen && cache.screenKey && keysEqual(cache.screenKey, key)) return cache.screen

	const si = new ScreenBucketIndex(w, h)
	for (let i = 0; i < cache.points.length; i++) {
		const [sx, sy] = worldToScreenUtil(cache.points[i].pos, camera, w, h)
		si.addPoint(i, sx, sy)
	}

	// Perspective projection flips across the camera plane, so a 2D segment
	// between projected endpoints is only valid when both endpoints are
	// strictly in front — otherwise the edge goes to the overflow list.
	// Point/midpoint projections use the same formula at build and query time,
	// so mirrored behind-camera projections stay self-consistent.
	const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true
	const inv = camera.matrixWorldInverse.elements
	const viewZ = (p: Vec3): number => inv[2] * p[0] + inv[6] * p[1] + inv[10] * p[2] + inv[14]
	for (let i = 0; i < cache.edges.length; i++) {
		const e = cache.edges[i]
		const mid = midpoint(e.a, e.b)
		const [mx, my] = worldToScreenUtil(mid, camera, w, h)
		si.addMid(i, mx, my)
		if (persp && (viewZ(e.a) > -1e-3 || viewZ(e.b) > -1e-3)) {
			si.addSegmentOverflow(i)
		} else {
			const [ax, ay] = worldToScreenUtil(e.a, camera, w, h)
			const [bx, by] = worldToScreenUtil(e.b, camera, w, h)
			si.addSegment(i, ax, ay, bx, by)
		}
	}
	cache.screen = si
	cache.screenKey = key
	return si
}

/**
 * Lazy per-cache grouping of visible model edges by quantized unit direction
 * (sign-canonicalized) — the P4.2 candidate cap for parallel inference.
 */
function getDirectionGroups(cache: SnapCache): Array<{ members: number[] }> {
	if (cache.dirGroups) return cache.dirGroups
	const groups = new Map<string, { members: number[] }>()
	for (let i = 0; i < cache.modelEdgeCount; i++) {
		const e = cache.edges[i]
		if (!e.layerVisible) continue
		let dx = e.b[0] - e.a[0]
		let dy = e.b[1] - e.a[1]
		let dz = e.b[2] - e.a[2]
		const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
		if (len < 1e-6) continue
		dx /= len
		dy /= len
		dz /= len
		// Canonical sign: first significant component positive.
		if (dx < -1e-8 || (Math.abs(dx) <= 1e-8 && (dy < -1e-8 || (Math.abs(dy) <= 1e-8 && dz < 0)))) {
			dx = -dx
			dy = -dy
			dz = -dz
		}
		const key = `${Math.round(dx * 8192)},${Math.round(dy * 8192)},${Math.round(dz * 8192)}`
		const g = groups.get(key)
		if (g) g.members.push(i)
		else groups.set(key, { members: [i] })
	}
	cache.dirGroups = [...groups.values()]
	return cache.dirGroups
}

/** Lazy model-edge id → index into cache.edges. */
function getEdgeIndexById(cache: SnapCache): Map<string, number> {
	if (cache.edgeIndexById) return cache.edgeIndexById
	const map = new Map<string, number>()
	for (let i = 0; i < cache.modelEdgeCount; i++) map.set(cache.edges[i].id, i)
	cache.edgeIndexById = map
	return map
}

/** Iterate all entries, or only the candidate indices when provided. */
function forEachCandidate<T>(arr: T[], candidates: number[] | null, fn: (item: T) => void): void {
	if (candidates) {
		for (const i of candidates) fn(arr[i])
	} else {
		for (const item of arr) fn(item)
	}
}

/** Ray-AABB slab test for t ∈ [0, ∞) — conservative face-hit prefilter. */
function rayIntersectsBox(ray: { origin: Vec3; direction: Vec3 }, min: Vec3, max: Vec3): boolean {
	let tmin = 0
	let tmax = Infinity
	for (let i = 0; i < 3; i++) {
		const o = ray.origin[i]
		const d = ray.direction[i]
		if (Math.abs(d) < 1e-12) {
			if (o < min[i] || o > max[i]) return false
			continue
		}
		let t1 = (min[i] - o) / d
		let t2 = (max[i] - o) / d
		if (t1 > t2) {
			const tmp = t1
			t1 = t2
			t2 = tmp
		}
		if (t1 > tmin) tmin = t1
		if (t2 < tmax) tmax = t2
		if (tmin > tmax) return false
	}
	return true
}

/** True when the ray (t ≥ 0) definitely misses the sphere. */
function rayMissesSphere(ray: { origin: Vec3; direction: Vec3 }, center: Vec3, radius: number): boolean {
	if (radius <= 0) return true
	const ox = center[0] - ray.origin[0]
	const oy = center[1] - ray.origin[1]
	const oz = center[2] - ray.origin[2]
	const t = ox * ray.direction[0] + oy * ray.direction[1] + oz * ray.direction[2]
	if (t + radius < 0) return true // sphere entirely behind the origin
	const d2 = ox * ox + oy * oy + oz * oz - t * t
	return d2 > radius * radius
}

/**
 * True when no point of the sphere can project within pixelRadius of the
 * cursor — conservative screen-space reject for instance edge picking.
 * The (1 + |ndc|) inflation covers the off-axis enlargement of a projected
 * sphere; crossing the camera plane always returns false (never skip).
 */
function screenMissesSphere(
	camera: THREE.Camera,
	w: number,
	h: number,
	mouseX: number,
	mouseY: number,
	center: Vec3,
	radius: number,
	pixelRadius: number,
): boolean {
	const proj = camera.projectionMatrix.elements
	const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true
	let scale: number
	if (persp) {
		const inv = camera.matrixWorldInverse.elements
		const vz = inv[2] * center[0] + inv[6] * center[1] + inv[10] * center[2] + inv[14]
		const closest = -vz - radius
		if (closest < 1e-3) return false
		scale = Math.max(proj[0] * w, proj[5] * h) / 2 / closest
	} else {
		scale = Math.max(proj[0] * w, proj[5] * h) / 2
	}
	const [sx, sy] = worldToScreenUtil(center, camera, w, h)
	if (!Number.isFinite(sx) || !Number.isFinite(sy)) return false
	const ndcX = (sx / w) * 2 - 1
	const ndcY = 1 - (sy / h) * 2
	const screenR = radius * scale * (1 + Math.sqrt(ndcX * ndcX + ndcY * ndcY))
	const sd = Math.sqrt((sx - mouseX) ** 2 + (sy - mouseY) ** 2)
	return sd > screenR + pixelRadius + 2
}

// ─── Constrained Snap ─────────────────────────────────────────────────────────

export interface ConstrainedSnapResult {
	/** Signed distance along axis from startPoint */
	distance: number
	/** World position: startPoint + axis * distance */
	snapPoint: Vec3
	/** World position of the geometry element that drove the snap */
	guideSource: Vec3
	guideEntityId?: string
	guideEntityType: 'face' | 'edge' | 'vertex' | 'midpoint'
	/** World-space polygon for face candidates that live inside an instance. */
	guideFacePoints?: Vec3[]
	label: string
}

/**
 * Given an operation constrained to a line (startPoint + axis * t), find the
 * best snap candidate by checking:
 *   1. Screen-proximity: mouse is near a geometry element → project it onto the
 *      axis to derive a snap distance.
 *   2. Distance-proximity: current t value is within worldSnapThreshold of a
 *      geometry element's projected distance.
 *
 * Screen-proximity snaps take priority over distance-proximity snaps.
 * Used by PushPullTool (axis = face normal) and LineTool axis lock.
 */
export function computeConstrainedSnap(opts: {
	startPoint: Vec3
	axis: Vec3
	currentDistance: number
	model: SceneModel
	excludeFaceId?: string
	excludeVertexIds?: Set<string>
	camera: THREE.Camera
	canvasWidth: number
	canvasHeight: number
	mouseX: number
	mouseY: number
	screenSnapRadius?: number
	worldSnapThreshold?: number
}): ConstrainedSnapResult | null {
	const {
		startPoint,
		axis,
		currentDistance,
		model,
		excludeFaceId,
		excludeVertexIds = new Set(),
		camera,
		canvasWidth,
		canvasHeight,
		mouseX,
		mouseY,
		screenSnapRadius = 20,
		worldSnapThreshold = 0.25,
	} = opts

	type Candidate = ConstrainedSnapResult & { priority: number; screenDist: number }
	const candidates: Candidate[] = []

	const mouseRay = getRayFromScreen(mouseX, mouseY, canvasWidth, canvasHeight, camera)

	const layerVisible = (layerId: string): boolean => {
		const layer = model.layers[layerId]
		return !layer || layer.visible
	}

	// 1. Faces whose normal is (anti-)parallel to the axis
	for (const face of Object.values(model.faces)) {
		if (face.id === excludeFaceId) continue
		if (face.hidden || !layerVisible(face.layerId)) continue
		const faceNormal = face.normal as Vec3
		if (Math.abs(vec3Dot(faceNormal, axis)) < 0.95) continue

		const facePoints = getFaceVertexPositions(model, face)
		const center = vec3Centroid(facePoints)
		const dist = vec3Dot(vec3Sub(center, startPoint), axis)
		if (Math.abs(dist) < 1e-6) continue // skip coplanar with start

		// Screen snap: check if mouse ray hits the face (hole-aware — P0.4)
		const faceHit = intersectFace(mouseRay, facePoints, faceNormal, false, getFaceHoleLoops(model, face).points)
		const isScreenSnap = faceHit !== null

		// Distance snap fallback
		const isDistanceSnap = Math.abs(dist - currentDistance) < worldSnapThreshold

		if (isScreenSnap || isDistanceSnap) {
			const sd = isScreenSnap ? 0 : Infinity
			candidates.push({
				distance: dist,
				snapPoint: vec3Add(startPoint, vec3Scale(axis, dist)),
				guideSource: center,
				guideEntityId: face.id,
				guideEntityType: 'face',
				label: 'On Face',
				priority: isScreenSnap ? 0 : 2,
				screenDist: sd,
			})
		}
	}

	// Group/component faces live in definition-local geometry rather than the
	// model's root face dictionary. Include their transformed world geometry so
	// constrained tools (notably Push/Pull) can infer to faces inside instances.
	const instanceGeometry = getSnapCache(model).instances
	for (const instance of instanceGeometry) {
		for (const face of instance.faces) {
			if (Math.abs(vec3Dot(face.normal, axis)) < 0.95) continue

			const center = vec3Centroid(face.points)
			const dist = vec3Dot(vec3Sub(center, startPoint), axis)
			if (Math.abs(dist) < 1e-6) continue

			const faceHit = intersectFace(mouseRay, face.points, face.normal, false, face.holes)
			const isScreenSnap = faceHit !== null
			const isDistanceSnap = Math.abs(dist - currentDistance) < worldSnapThreshold

			if (isScreenSnap || isDistanceSnap) {
				candidates.push({
					distance: dist,
					snapPoint: vec3Add(startPoint, vec3Scale(axis, dist)),
					guideSource: center,
					guideEntityId: instance.instanceId,
					guideEntityType: 'face',
					guideFacePoints: face.points,
					label: 'On Face',
					priority: isScreenSnap ? 0 : 2,
					screenDist: isScreenSnap ? 0 : Infinity,
				})
			}
		}
	}

	// 2. Vertices
	for (const vertex of Object.values(model.vertices)) {
		if (excludeVertexIds.has(vertex.id)) continue
		const vpos: Vec3 = [vertex.x, vertex.y, vertex.z]
		const dist = vec3Dot(vec3Sub(vpos, startPoint), axis)
		if (Math.abs(dist) < 1e-6) continue

		const sd = screenDistanceToPoint(vpos, camera, canvasWidth, canvasHeight, mouseX, mouseY)
		const isScreenSnap = sd < screenSnapRadius
		const isDistanceSnap = Math.abs(dist - currentDistance) < worldSnapThreshold

		if (isScreenSnap || isDistanceSnap) {
			candidates.push({
				distance: dist,
				snapPoint: vec3Add(startPoint, vec3Scale(axis, dist)),
				guideSource: vpos,
				guideEntityId: vertex.id,
				guideEntityType: 'vertex',
				label: 'On Point',
				priority: isScreenSnap ? 1 : 3,
				screenDist: isScreenSnap ? sd : Infinity,
			})
		}
	}
	for (const instance of instanceGeometry) {
		for (const vpos of instance.vertices) {
			const dist = vec3Dot(vec3Sub(vpos, startPoint), axis)
			if (Math.abs(dist) < 1e-6) continue

			const sd = screenDistanceToPoint(vpos, camera, canvasWidth, canvasHeight, mouseX, mouseY)
			const isScreenSnap = sd < screenSnapRadius
			const isDistanceSnap = Math.abs(dist - currentDistance) < worldSnapThreshold

			if (isScreenSnap || isDistanceSnap) {
				candidates.push({
					distance: dist,
					snapPoint: vec3Add(startPoint, vec3Scale(axis, dist)),
					guideSource: vpos,
					guideEntityId: instance.instanceId,
					guideEntityType: 'vertex',
					label: 'On Point',
					priority: isScreenSnap ? 1 : 3,
					screenDist: isScreenSnap ? sd : Infinity,
				})
			}
		}
	}

	// 3. Edge midpoints (screen proximity only)
	for (const edge of Object.values(model.edges)) {
		if (edgeExcluded(edge) || !layerVisible(edge.layerId)) continue
		const v1 = getVertexPos(model, edge.v1)
		const v2 = getVertexPos(model, edge.v2)
		const mid = midpoint(v1, v2)
		const dist = vec3Dot(vec3Sub(mid, startPoint), axis)
		if (Math.abs(dist) < 1e-6) continue

		const sd = screenDistanceToPoint(mid, camera, canvasWidth, canvasHeight, mouseX, mouseY)
		if (sd < screenSnapRadius) {
			candidates.push({
				distance: dist,
				snapPoint: vec3Add(startPoint, vec3Scale(axis, dist)),
				guideSource: mid,
				guideEntityId: edge.id,
				guideEntityType: 'midpoint',
				label: 'On Midpoint',
				priority: 1,
				screenDist: sd,
			})
		}
	}
	for (const instance of instanceGeometry) {
		for (const [v1, v2] of instance.edges) {
			const mid = midpoint(v1, v2)
			const dist = vec3Dot(vec3Sub(mid, startPoint), axis)
			if (Math.abs(dist) < 1e-6) continue

			const sd = screenDistanceToPoint(mid, camera, canvasWidth, canvasHeight, mouseX, mouseY)
			if (sd < screenSnapRadius) {
				candidates.push({
					distance: dist,
					snapPoint: vec3Add(startPoint, vec3Scale(axis, dist)),
					guideSource: mid,
					guideEntityId: instance.instanceId,
					guideEntityType: 'midpoint',
					label: 'On Midpoint',
					priority: 1,
					screenDist: sd,
				})
			}
		}
	}

	if (candidates.length === 0) return null

	// Sort: lower priority number wins; ties broken by screen distance
	candidates.sort((a, b) => {
		if (a.priority !== b.priority) return a.priority - b.priority
		return a.screenDist - b.screenDist
	})

	const best = candidates[0]
	return {
		distance: best.distance,
		snapPoint: best.snapPoint,
		guideSource: best.guideSource,
		guideEntityId: best.guideEntityId,
		guideEntityType: best.guideEntityType,
		guideFacePoints: best.guideFacePoints,
		label: best.label,
	}
}

export type AxisLock =
	| 'none'
	| 'x'
	| 'y'
	| 'z'
	| 'xy'
	| 'xz'
	| 'yz'
	/** Shift/ArrowDown lock along an arbitrary direction (parallel/perpendicular). */
	| { kind: 'direction'; direction: Vec3; inferenceType: 'parallel' | 'perpendicular' }
	/** Shift lock onto a plane (face under the cursor, or ground). */
	| { kind: 'plane'; normal: Vec3; origin: Vec3; label?: string }

// ─── Inference Memory (SketchUp "encourage" mechanism) ───────────────────────
// Hovering an endpoint/midpoint or an edge briefly "encourages" it: later
// mousemoves can infer FROM it (from-point axis alignment, perpendicular-to-
// reference-edge) even after the cursor has moved away.

const MEMORY_TTL_MS = 4000
const MAX_REMEMBERED_POINTS = 3

let rememberedPoints: Array<{ pos: Vec3; time: number }> = []
let rememberedEdge: { a: Vec3; b: Vec3; time: number } | null = null

/** Forget all hover-encouraged geometry (used by tests / tool resets). */
export function clearInferenceMemory(): void {
	rememberedPoints = []
	rememberedEdge = null
}

/** Record the winning inference so later mousemoves can infer FROM it. */
function rememberResult(result: InferenceResult, model: SceneModel): InferenceResult {
	const now = Date.now()
	if (result.type === 'endpoint' || result.type === 'midpoint') {
		const pos = result.position
		rememberedPoints = rememberedPoints.filter(p => vec3Distance(p.pos, pos) > 1e-6)
		rememberedPoints.unshift({ pos: [pos[0], pos[1], pos[2]], time: now })
		if (rememberedPoints.length > MAX_REMEMBERED_POINTS) rememberedPoints.length = MAX_REMEMBERED_POINTS
	}
	if ((result.type === 'onEdge' || result.type === 'midpoint') && result.entityId) {
		const edge = model.edges[result.entityId]
		if (edge) {
			try {
				rememberedEdge = { a: getVertexPos(model, edge.v1), b: getVertexPos(model, edge.v2), time: now }
			} catch {
				// dangling vertex refs — ignore
			}
		}
	}
	return result
}

export interface InferenceOptions {
	camera: THREE.Camera
	canvasWidth: number
	canvasHeight: number
	model: SceneModel
	mouseX: number
	mouseY: number
	startPoint?: Vec3
	axisLock: AxisLock
	snapRadius: number // pixels
}

// ─── Main Inference Function ──────────────────────────────────────────────────

export function computeInference(opts: InferenceOptions): InferenceResult {
	const ray = getRay(opts)
	const model = opts.model

	// 1. Ground plane intersection as fallback
	const groundHit = intersectGroundPlane(ray)

	// Apply explicit locks (letter/arrow keys, Shift) first if active.
	// Plane/axis locks follow the model's drawing axes (P2.10) — world default
	// when no custom axes are set.
	const modelAxes = getModelAxes(model)
	const lock = opts.axisLock
	if (lock !== 'none') {
		if (typeof lock === 'object' && lock.kind === 'plane') {
			return rememberResult(computePlaneLockInference(opts, ray, lock.normal, lock.origin, lock.label), model)
		}
		if (opts.startPoint) {
			if (lock === 'xy' || lock === 'xz' || lock === 'yz') {
				const normal = lock === 'xy' ? modelAxes.zDir : lock === 'xz' ? modelAxes.yDir : modelAxes.xDir
				return rememberResult(
					computePlaneLockInference(opts, ray, normal, opts.startPoint, `Locked ${lock.toUpperCase()} plane`),
					model,
				)
			}
			return rememberResult(computeAxisLockInference(opts, ray), model)
		}
	}

	// P4.2: visibility guards, resolved edge segments and instance world
	// geometry come from the per-model snap cache (rebuilt per operation, not
	// per mousemove). Above FULL_SCAN_LIMIT entities, a per-camera-pose screen
	// bucket index prefilters candidates near the cursor; below it (or with
	// spatial indexing disabled) every entry is tested — bit-identical to the
	// legacy full scan.
	const cache = getSnapCache(model)
	const useIndex = isSpatialIndexingEnabled() && cache.entityCount > FULL_SCAN_LIMIT
	let cand: ScreenBucketQuery | null = null
	if (useIndex) {
		cand = ensureScreenIndex(cache, opts.camera, opts.canvasWidth, opts.canvasHeight).query(
			opts.mouseX,
			opts.mouseY,
			opts.snapRadius,
		)
	}

	// 2. Check snapping in priority order
	const results: InferenceResult[] = []

	// Origin snap — the drawing-axes origin is always a snap target (the world
	// origin when no custom axes are set).
	const originPos: Vec3 = modelAxes.origin
	const originScreenDist = screenDistanceToPoint(originPos, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
	if (originScreenDist < opts.snapRadius) {
		results.push({ type: 'endpoint', position: originPos, description: 'Origin' })
	}

	// Endpoint snap (model vertices, then instance world vertices — same
	// entity semantics as before: instance internals stay closed, entityId is
	// the instance id for instance-owned geometry).
	forEachCandidate(cache.points, cand ? cand.points : null, entry => {
		if (!entry.inferEligible) return
		const screenDist = screenDistanceToPoint(entry.pos, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (screenDist < opts.snapRadius) {
			results.push({ type: 'endpoint', position: entry.pos, entityId: entry.id })
		}
	})

	// Midpoint snaps (model edges + instance edges)
	forEachCandidate(cache.edges, cand ? cand.mids : null, e => {
		if (!e.isInstance && !e.layerVisible) return
		const mid = midpoint(e.a, e.b)
		const midDist = screenDistanceToPoint(mid, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (midDist < opts.snapRadius) {
			results.push({ type: 'midpoint', position: mid, entityId: e.id })
		}
	})

	// On-edge snaps (model edges + instance edges)
	forEachCandidate(cache.edges, cand ? cand.segs : null, e => {
		if (!e.isInstance && !e.layerVisible) return
		const closest = closestPointOnSegmentToRay(ray, e.a, e.b)
		const screenDist = screenDistanceToPoint(closest, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (screenDist < opts.snapRadius * 0.7) {
			results.push({ type: 'onEdge', position: closest, entityId: e.id })
		}
	})

	// Guide snaps — guide points behave like endpoints, guide lines like edges.
	for (const guide of Object.values(opts.model.guides ?? {})) {
		if (guide.type === 'point') {
			const pos: Vec3 = [guide.x, guide.y, guide.z]
			const screenDist = screenDistanceToPoint(pos, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
			if (screenDist < opts.snapRadius) {
				results.push({ type: 'endpoint', position: pos, entityId: guide.id, description: 'Guide Point' })
			}
		} else {
			const a = vec3Add(guide.origin as Vec3, vec3Scale(guide.direction as Vec3, -GUIDE_EXTENT))
			const b = vec3Add(guide.origin as Vec3, vec3Scale(guide.direction as Vec3, GUIDE_EXTENT))
			const closest = closestPointOnSegmentToRay(ray, a, b)
			const screenDist = screenDistanceToPoint(closest, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
			if (screenDist < opts.snapRadius * 0.7) {
				results.push({ type: 'onEdge', position: closest, entityId: guide.id, description: 'On Guide Line' })
			}
		}
	}

	// Rubber-band inferences — only while an operation is in progress and no
	// stronger point snap has already claimed the cursor.
	if (opts.startPoint) {
		const hasStrong = results.some(r => r.type === 'endpoint' || r.type === 'midpoint')
		if (!hasStrong) {
			collectIntersectionCandidates(opts, ray, groundHit, cache, cand, results)
			if (results.length === 0) {
				collectParallelPerpendicularCandidates(opts, ray, cache, useIndex, results)
			}
		}
	}

	// Sort by priority and screen distance
	results.sort((a, b) => {
		const prioA = getInferencePriority(a.type)
		const prioB = getInferencePriority(b.type)
		if (prioA !== prioB) return prioA - prioB
		const distA = screenDistanceToPoint(a.position, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		const distB = screenDistanceToPoint(b.position, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		return distA - distB
	})

	if (results.length > 0) {
		return rememberResult(results[0], model)
	}

	// On-face snap (bbox slab prefilter — first hit in face-dict order, same
	// as the legacy scan)
	for (const f of cache.faces) {
		if (f.face.hidden || !f.layerVisible) continue
		if (!rayIntersectsBox(ray, f.min, f.max)) continue
		const hit = intersectFace(ray, f.points, f.face.normal as Vec3, false, f.holes)
		if (hit) {
			return rememberResult({ type: 'onFace', position: hit, entityId: f.face.id, planeNormal: f.face.normal as Vec3 }, model)
		}
	}

	// On-face snap against instance faces (position only — entityId is the
	// instance, so draw tools fall back to the ground plane through the point).
	// Bounding-sphere pre-test skips whole instances the ray cannot touch.
	for (const inst of cache.instances) {
		if (rayMissesSphere(ray, inst.center, inst.radius)) continue
		for (const face of inst.faces) {
			const hit = intersectFace(ray, face.points, face.normal, false, face.holes)
			if (hit) {
				return rememberResult({ type: 'onFace', position: hit, entityId: inst.instanceId, planeNormal: face.normal }, model)
			}
		}
	}

	// Axis / from-point linear inference (weakest before the ground fallback):
	// alignment along a world axis through the operation start point or through
	// a recently hovered ("encouraged") endpoint/midpoint.
	const fromPoint = computeFromPointInference(opts, ray)
	if (fromPoint) {
		return rememberResult(fromPoint, model)
	}

	// Ground plane fallback — deliberately the WORLD ground (y = 0) even when
	// custom drawing axes are set (SketchUp parity: axes don't move the ground).
	if (groundHit) {
		return rememberResult({ type: 'onFace', position: groundHit, planeNormal: [0, 1, 0] }, model)
	}

	return { type: 'none', position: [0, 0, 0] }
}

// ─── Rubber-Band Inferences (parallel / perpendicular / intersection) ────────

/** Point on the ray closest to p (t clamped ≥ 0). */
function pointOnRayClosestTo(ray: { origin: Vec3; direction: Vec3 }, p: Vec3): Vec3 {
	const t = Math.max(0, vec3Dot(vec3Sub(p, ray.origin), ray.direction))
	return vec3Add(ray.origin, vec3Scale(ray.direction, t))
}

/**
 * True when a direction is nearly parallel to the pick-ray/view direction —
 * its screen projection degenerates (the whole line collapses toward a point
 * or the ray-ray solve blows up). P4.4b: such directions are skipped as snap
 * CANDIDATES; explicit locks fall back to a stable formulation instead.
 */
function isNearViewParallel(dir: Vec3, ray: { origin: Vec3; direction: Vec3 }): boolean {
	return Math.abs(vec3Dot(dir, ray.direction)) > 0.99
}

/**
 * Parameter t of the point on the line (origin + t·dir, dir unit) closest to
 * the pick ray — the shared math behind axis locks, parallel inference and
 * from-point alignment.
 *
 * P4.4b: the ray-ray solve is ill-conditioned when the line is near-parallel
 * to the ray (denom = 1 − b² → 0 makes t blow up). In that regime fall back
 * to the STABLE closest-point-to-the-ray-origin parameter (t = dot(dir,
 * rayOrigin − origin)) — the canonical choice as the closest-point pair
 * becomes ambiguous. Non-finite results clamp to that fallback too.
 */
function closestParamOnLineToRay(origin: Vec3, dir: Vec3, ray: { origin: Vec3; direction: Vec3 }): number {
	const w0 = vec3Sub(origin, ray.origin)
	const b = vec3Dot(dir, ray.direction)
	const d = vec3Dot(dir, w0)
	const e = vec3Dot(ray.direction, w0)
	const denom = 1 - b * b // unit vectors
	if (Math.abs(denom) < 2e-4) return -d // |b| > ~0.9999 — near-parallel
	const t = (b * e - d) / denom
	return Number.isFinite(t) ? t : -d
}

/**
 * Edge-edge intersection inference: when the rubber-band line (start→cursor)
 * crosses a visible edge and the cursor sits near the crossing, snap to the
 * exact 3D point ON the edge.
 */
function collectIntersectionCandidates(
	opts: InferenceOptions,
	ray: { origin: Vec3; direction: Vec3 },
	groundHit: Vec3 | null,
	cache: SnapCache,
	cand: ScreenBucketQuery | null,
	results: InferenceResult[],
): void {
	const start = opts.startPoint!
	// Rubber-band direction: start → the cursor's free point (ground hit when
	// available, else the point on the pick ray closest to start).
	const free = groundHit ?? pointOnRayClosestTo(ray, start)
	const dir = vec3Sub(free, start)
	const len = vec3Length(dir)
	if (len < 1e-6) return
	const dn = vec3Scale(dir, 1 / len)

	// An accepted intersection lies ON the edge within snapRadius of the
	// cursor, so the screen-bucket segment candidates are a valid superset.
	const processEdge = (E: CachedEdge): void => {
		if (E.isInstance || !E.layerVisible) return
		const d2 = vec3Sub(E.b, E.a)
		const e = vec3Dot(d2, d2)
		if (e < 1e-10) return
		const b = vec3Dot(dn, d2)
		const denom = e - b * b
		if (denom < 1e-10) return // parallel lines never cross
		const r = vec3Sub(start, E.a)
		const c = vec3Dot(dn, r)
		const f = vec3Dot(d2, r)
		const s = (b * f - c * e) / denom
		if (s < 1e-4) return // crossing must lie forward of the start point
		const u = (f + s * b) / e
		if (u < 1e-4 || u > 1 - 1e-4) return // at/beyond endpoints — endpoint snap owns those
		// Exact point ON the edge; early-out on cursor proximity before more projections.
		const p2 = vec3Add(E.a, vec3Scale(d2, u))
		const sd = screenDistanceToPoint(p2, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (sd >= opts.snapRadius) return
		// The two lines must genuinely cross (within ~3px on screen), not merely pass by.
		const p1 = vec3Add(start, vec3Scale(dn, s))
		const s1 = worldToScreenUtil(p1, opts.camera, opts.canvasWidth, opts.canvasHeight)
		const s2 = worldToScreenUtil(p2, opts.camera, opts.canvasWidth, opts.canvasHeight)
		if ((s1[0] - s2[0]) ** 2 + (s1[1] - s2[1]) ** 2 > 9) return
		results.push({ type: 'intersection', position: p2, entityId: E.id, description: 'Intersection' })
	}

	if (cand) {
		for (const i of cand.segs) {
			if (i < cache.modelEdgeCount) processEdge(cache.edges[i])
		}
	} else {
		for (let i = 0; i < cache.modelEdgeCount; i++) processEdge(cache.edges[i])
	}
}

/**
 * Parallel / perpendicular inference (magenta in SketchUp).
 *
 * Parallel generalizes the axis-lock code path to every visible edge
 * direction: project the cursor ray onto the line through start parallel to
 * the edge, and claim only when the ray passes within snap radius of that
 * line (screen-space test — the same soft test the axis lock uses).
 *
 * Perpendicular is only meaningful relative to a reference edge: an edge the
 * start point lies on, or the most recently hovered edge (inference memory).
 */
function collectParallelPerpendicularCandidates(
	opts: InferenceOptions,
	ray: { origin: Vec3; direction: Vec3 },
	cache: SnapCache,
	useIndex: boolean,
	results: InferenceResult[],
): void {
	const start = opts.startPoint!
	const { camera, canvasWidth: w, canvasHeight: h, mouseX, mouseY } = opts

	// Ignore jitter right around the start point.
	if (screenDistanceToPoint(start, camera, w, h, mouseX, mouseY) < opts.snapRadius) return

	// ── Parallel ──
	let best: InferenceResult | null = null
	let bestSd = opts.snapRadius * 0.8
	const tryParallel = (E: CachedEdge): boolean => {
		const d = vec3Sub(E.b, E.a)
		const dl = vec3Length(d)
		if (dl < 1e-6) return false
		const dn = vec3Scale(d, 1 / dl)
		// Skip edges collinear with the start point — that is an edge
		// extension, not a parallel inference.
		const rel = vec3Sub(start, E.a)
		const off = vec3Sub(rel, vec3Scale(dn, vec3Dot(rel, dn)))
		if (vec3Length(off) < 1e-5) return false
		// P4.4b: skip directions near-parallel to the view — the projected line
		// degenerates and the proximity test would hijack the cursor.
		if (isNearViewParallel(dn, ray)) return true
		const t = closestParamOnLineToRay(start, dn, ray)
		if (Math.abs(t) < 1e-4) return true
		const point = vec3Add(start, vec3Scale(dn, t))
		const sd = screenDistanceToPoint(point, camera, w, h, mouseX, mouseY)
		if (sd < bestSd) {
			bestSd = sd
			best = {
				type: 'parallel',
				position: point,
				entityId: E.id,
				description: 'Parallel',
				direction: t >= 0 ? dn : vec3Negate(dn),
			}
		}
		return true
	}
	if (!useIndex) {
		for (let i = 0; i < cache.modelEdgeCount; i++) {
			const E = cache.edges[i]
			if (E.layerVisible) tryParallel(E)
		}
	} else {
		// P4.2 candidate cap: parallel inference only depends on edge
		// DIRECTIONS, so above the threshold edges are deduped by quantized
		// unit direction and one representative per direction is tested (all
		// same-direction edges produce the same snap point; the first
		// non-collinear-with-start member represents its group). This bounds
		// the loop by the number of distinct directions instead of edge count.
		for (const group of getDirectionGroups(cache)) {
			for (const idx of group.members) {
				if (tryParallel(cache.edges[idx])) break // tested (or degenerate) — next group
			}
		}
	}
	if (best) results.push(best)

	// ── Perpendicular ──
	const now = Date.now()
	const perpRefs: Array<[Vec3, Vec3]> = []
	if (!useIndex) {
		for (let i = 0; i < cache.modelEdgeCount; i++) {
			const E = cache.edges[i]
			if (E.layerVisible && distancePointToSegment(start, E.a, E.b) < 1e-4) perpRefs.push([E.a, E.b])
		}
	} else {
		// Only edges CONTAINING the start point qualify — query the world-space
		// edge grid around it instead of sweeping every edge.
		const byId = getEdgeIndexById(cache)
		for (const id of edgesNearPoint(opts.model, start, 1e-4)) {
			const idx = byId.get(id)
			if (idx === undefined) continue
			const E = cache.edges[idx]
			if (E.layerVisible && distancePointToSegment(start, E.a, E.b) < 1e-4) perpRefs.push([E.a, E.b])
		}
	}
	if (rememberedEdge && now - rememberedEdge.time < MEMORY_TTL_MS) {
		perpRefs.push([rememberedEdge.a, rememberedEdge.b])
	}
	if (perpRefs.length === 0) return

	const freeRef = pointOnRayClosestTo(ray, start)
	const wDir = vec3Sub(freeRef, start)
	const wLen = vec3Length(wDir)
	if (wLen < 1e-6) return
	for (const [a, b] of perpRefs) {
		const d = vec3Normalize(vec3Sub(b, a))
		const along = vec3Dot(wDir, d)
		// Angular gate: current direction within ~7° of perpendicular to the reference.
		if (Math.abs(along / wLen) > 0.12) continue
		const perp = vec3Sub(wDir, vec3Scale(d, along))
		const perpLen = vec3Length(perp)
		if (perpLen < 1e-6) continue
		const perpDir = vec3Scale(perp, 1 / perpLen)
		// P4.4b: same view-parallel degeneracy guard as the parallel candidates.
		if (isNearViewParallel(perpDir, ray)) continue
		const t = closestParamOnLineToRay(start, perpDir, ray)
		if (t < 1e-4) continue
		const point = vec3Add(start, vec3Scale(perpDir, t))
		const sd = screenDistanceToPoint(point, camera, w, h, mouseX, mouseY)
		if (sd < opts.snapRadius) {
			results.push({ type: 'perpendicular', position: point, description: 'Perpendicular', direction: perpDir })
			return // one perpendicular claim is enough
		}
	}
}

// ─── Axis / From-Point Linear Inference ───────────────────────────────────────

/**
 * The three axis-lock candidate directions for a model — the model's drawing
 * axes (P2.10), which are the world axes unless customized. Colors/labels stay
 * red/green/blue regardless of orientation (SketchUp behavior).
 */
function axisCandidates(model: SceneModel): Array<{ axis: Vec3; color: 'red' | 'green' | 'blue' }> {
	const axes = getModelAxes(model)
	return [
		{ axis: axes.xDir, color: 'red' },
		{ axis: axes.yDir, color: 'green' },
		{ axis: axes.zDir, color: 'blue' },
	]
}

/**
 * Weak linear alignments along the world axes:
 * - through the operation start point ("On <color> axis", SketchUp auto-axis)
 * - through recently hovered endpoints/midpoints ("From Point" — dashed guide
 *   line back to the encouraging point via guideSource).
 */
function computeFromPointInference(opts: InferenceOptions, ray: { origin: Vec3; direction: Vec3 }): InferenceResult | null {
	const now = Date.now()
	let best: InferenceResult | null = null
	let bestSd = opts.snapRadius * 0.8

	const consider = (origin: Vec3, axis: Vec3, color: 'red' | 'green' | 'blue', fromPoint: boolean): void => {
		// P4.4b: an axis near-parallel to the view direction (e.g. the vertical
		// axis in a top-down view) projects degenerately — with the camera near
		// the axis line, EVERY cursor ray passes close to it, so its snap point
		// lands under the cursor and hijacks clicks. Skip it as a candidate.
		if (isNearViewParallel(axis, ray)) return
		const t = closestParamOnLineToRay(origin, axis, ray)
		if (Math.abs(t) < 1e-3) return
		const point = vec3Add(origin, vec3Scale(axis, t))
		const sd = screenDistanceToPoint(point, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (sd >= bestSd) return
		bestSd = sd
		best = {
			type: 'onAxis',
			position: point,
			axisColor: color,
			description: fromPoint ? 'From Point' : `On ${color} axis`,
			direction: t >= 0 ? axis : vec3Negate(axis),
			...(fromPoint ? { guideSource: [origin[0], origin[1], origin[2]] as Vec3, guideEntityType: 'vertex' as const } : {}),
		}
	}

	const candidates = axisCandidates(opts.model)
	if (opts.startPoint) {
		for (const { axis, color } of candidates) consider(opts.startPoint, axis, color, false)
	}
	for (const rp of rememberedPoints) {
		if (now - rp.time > MEMORY_TTL_MS) continue
		if (opts.startPoint && vec3Distance(rp.pos, opts.startPoint) < 1e-6) continue
		for (const { axis, color } of candidates) consider(rp.pos, axis, color, true)
	}
	return best
}

/** Ray-plane lock: every returned position stays exactly on the locked plane. */
function computePlaneLockInference(
	opts: InferenceOptions,
	ray: { origin: Vec3; direction: Vec3 },
	normal: Vec3,
	origin: Vec3,
	label?: string,
): InferenceResult {
	const denom = vec3Dot(normal, ray.direction)
	let position: Vec3 | null = null
	if (Math.abs(denom) > 1e-10) {
		const t = vec3Dot(normal, vec3Sub(origin, ray.origin)) / denom
		if (t >= 0) {
			position = vec3Add(ray.origin, vec3Scale(ray.direction, t))
		}
	}
	if (!position) position = opts.startPoint ?? origin
	return {
		type: 'onFace',
		position,
		planeNormal: normal,
		description: label ?? 'On Face (locked)',
		locked: true,
	}
}

// ─── Axis Lock Inference ──────────────────────────────────────────────────────

function computeAxisLockInference(opts: InferenceOptions, ray: { origin: Vec3; direction: Vec3 }): InferenceResult {
	const start = opts.startPoint!
	const lock = opts.axisLock

	let axis: Vec3
	let axisColor: 'red' | 'green' | 'blue' | undefined
	let resultType: 'onAxis' | 'parallel' | 'perpendicular' = 'onAxis'
	let baseLabel: string

	if (typeof lock === 'object' && lock.kind === 'direction') {
		// Shift/ArrowDown lock along an arbitrary (parallel/perpendicular) direction
		axis = lock.direction
		resultType = lock.inferenceType
		baseLabel = lock.inferenceType === 'parallel' ? 'Parallel (locked)' : 'Perpendicular (locked)'
	} else {
		// x/y/z locks constrain along the model's drawing axes (P2.10) — the
		// world axes unless customized. Colors/labels are unchanged.
		const axes = getModelAxes(opts.model)
		switch (lock) {
			case 'x':
				axis = axes.xDir
				axisColor = 'red'
				break
			case 'y':
				axis = axes.yDir
				axisColor = 'green'
				break
			case 'z':
				axis = axes.zDir
				axisColor = 'blue'
				break
			default:
				axis = axes.yDir
				axisColor = 'green'
		}
		baseLabel = `On ${axisColor} axis`
	}

	// Closest point on the locked line to the camera ray (ray vs ray) —
	// correct for all directions, including vertical. P4.4b: explicit locks
	// along a view-parallel axis are legitimately ill-conditioned — keep them
	// working, but swap the blowing-up ray-ray solve for the stable closest
	// point of the lock line to the camera-ray origin.
	const t = isNearViewParallel(axis, ray)
		? vec3Dot(axis, vec3Sub(ray.origin, start))
		: closestParamOnLineToRay(start, axis, ray)
	const axisPoint = vec3Add(start, vec3Scale(axis, t))

	// Check for geometry-driven constrained snaps (screen proximity + distance)
	const snap = computeConstrainedSnap({
		startPoint: start,
		axis,
		currentDistance: t,
		model: opts.model,
		camera: opts.camera,
		canvasWidth: opts.canvasWidth,
		canvasHeight: opts.canvasHeight,
		mouseX: opts.mouseX,
		mouseY: opts.mouseY,
		screenSnapRadius: opts.snapRadius * 1.5,
		worldSnapThreshold: 0.25,
	})

	if (snap) {
		return {
			type: resultType,
			position: snap.snapPoint,
			axisColor,
			description: snap.label,
			guideSource: snap.guideSource,
			guideEntityType: snap.guideEntityType,
			direction: axis,
			locked: true,
		}
	}

	return {
		type: resultType,
		position: axisPoint,
		axisColor,
		description: baseLabel,
		direction: axis,
		locked: true,
	}
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Priority order (strongest snap wins, SketchUp convention):
// endpoint > midpoint > intersection > on-edge > parallel/perpendicular >
// on-face > axis/from-point.
function getInferencePriority(type: InferenceType): number {
	switch (type) {
		case 'endpoint':
			return 0
		case 'midpoint':
			return 1
		case 'intersection':
			return 2
		case 'onEdge':
			return 3
		case 'parallel':
		case 'perpendicular':
			return 4
		case 'onFace':
			return 5
		case 'onAxis':
			return 6
		default:
			return 10
	}
}

function getRayFromScreen(x: number, y: number, w: number, h: number, camera: THREE.Camera): { origin: Vec3; direction: Vec3 } {
	return rayFromCamera(...screenToNDC(x, y, w, h), camera)
}

function getRay(opts: InferenceOptions): { origin: Vec3; direction: Vec3 } {
	return getRayFromScreen(opts.mouseX, opts.mouseY, opts.canvasWidth, opts.canvasHeight, opts.camera)
}

function intersectGroundPlane(ray: { origin: Vec3; direction: Vec3 }): Vec3 | null {
	// Ground plane: Y = 0
	if (Math.abs(ray.direction[1]) < 1e-10) return null
	const t = -ray.origin[1] / ray.direction[1]
	if (t < 0) return null
	return [ray.origin[0] + ray.direction[0] * t, 0, ray.origin[2] + ray.direction[2] * t]
}

function intersectFace(ray: { origin: Vec3; direction: Vec3 }, facePoints: Vec3[], normal: Vec3, doubleSided = false, holes?: Vec3[][]): Vec3 | null {
	const d = vec3Dot(normal, ray.direction)
	if (Math.abs(d) < 1e-10) return null

	// Single-sided: skip backfaces (ray coming from behind, d > 0).
	if (!doubleSided && d > 0) return null

	const p0 = facePoints[0]
	const t = vec3Dot(normal, vec3Sub(p0, ray.origin)) / d
	if (t < 0) return null

	const hit: Vec3 = [ray.origin[0] + ray.direction[0] * t, ray.origin[1] + ray.direction[1] * t, ray.origin[2] + ray.direction[2] * t]

	if (!isPointInPolygon(hit, facePoints, normal)) return null

	// P0.4 hole support: hits inside a hole loop fall THROUGH the face —
	// clicks/snaps in the hole reach whatever is behind it.
	if (holes) {
		for (const hole of holes) {
			if (hole.length >= 3 && pointInPlanarPolygon(hit, hole, normal)) return null
		}
	}

	return hit
}

function isPointInPolygon(point: Vec3, polygon: Vec3[], normal: Vec3): boolean {
	const n = polygon.length
	for (let i = 0; i < n; i++) {
		const a = polygon[i]
		const b = polygon[(i + 1) % n]
		const edge = vec3Sub(b, a)
		const toPoint = vec3Sub(point, a)
		const cross = [edge[1] * toPoint[2] - edge[2] * toPoint[1], edge[2] * toPoint[0] - edge[0] * toPoint[2], edge[0] * toPoint[1] - edge[1] * toPoint[0]] as Vec3
		// Allow a small negative tolerance to handle points exactly on an edge.
		if (vec3Dot(cross, normal) < -1e-8) return false
	}
	return true
}

// ─── Raycasting for Selection ─────────────────────────────────────────────────

export interface RaycastHit {
	type: 'face' | 'edge' | 'vertex' | 'instance'
	id: string
	distance: number
	point: Vec3
}

/**
 * Returns ALL hits at the given ray/mouse position, sorted by priority then
 * distance. Face hits include every overlapping face, enabling callers to
 * implement click-through cycling.
 *
 * Robustness guarantees:
 * - Faces with fewer than 3 vertices are silently skipped.
 * - Faces or edges whose vertex references are missing (dangling IDs) are
 *   silently skipped instead of throwing.
 * - Faces whose stored normal is a zero vector (degenerate) are skipped.
 */
export function raycastModelAll(
	model: SceneModel,
	ray: { origin: Vec3; direction: Vec3 },
	camera: THREE.Camera,
	width: number,
	height: number,
	mouseX: number,
	mouseY: number,
	pixelRadius = 8,
): RaycastHit[] {
	const hits: RaycastHit[] = []

	// P4.2: shared per-model snap cache + screen-bucket candidate prefilter
	// over the threshold (below it every entry is tested, exactly like the
	// legacy full scan).
	const cache = getSnapCache(model)
	const useIndex = isSpatialIndexingEnabled() && cache.entityCount > FULL_SCAN_LIMIT
	const cand = useIndex
		? ensureScreenIndex(cache, camera, width, height).query(mouseX, mouseY, pixelRadius)
		: null

	// Check faces (double-sided so backfaces are selectable). Hidden faces are
	// pickable only with View → Hidden Geometry on (P3.4); locked-tag faces
	// are never pickable (P3.4 tag lock). The bbox slab test is a conservative
	// prefilter — hit results are identical.
	for (const f of cache.faces) {
		const face = f.face
		if (face.hidden && !hiddenGeometryPickable) continue
		if (!f.layerVisible || f.layerLocked) continue
		if (face.vertices.length < 3) continue

		// Guard against zero/degenerate stored normal.
		const normal = face.normal as Vec3
		const normalLenSq = normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]
		if (normalLenSq < 0.5) continue

		if (!rayIntersectsBox(ray, f.min, f.max)) continue
		const hit = intersectFace(ray, f.points, normal, true, f.holes)
		if (hit) {
			const dist = vec3Distance(ray.origin, hit)
			hits.push({ type: 'face', id: face.id, distance: dist, point: hit })
		}
	}

	// Check edges (within pixel radius). Locked-tag edges are unpickable.
	// NOTE (pre-existing behavior, preserved): edges on INVISIBLE layers are
	// still tested here — only excluded/locked edges are skipped.
	forEachCandidate(cache.edges, cand ? cand.segs : null, e => {
		if (e.isInstance || e.layerLocked) return

		const s1 = worldToScreenUtil(e.a, camera, width, height)
		const s2 = worldToScreenUtil(e.b, camera, width, height)

		const distToLine = pointToLineSegment2D([mouseX, mouseY], s1, s2)
		if (distToLine < pixelRadius) {
			const mid = midpoint(e.a, e.b)
			const dist = vec3Distance(ray.origin, mid)
			hits.push({ type: 'edge', id: e.id, distance: dist, point: mid })
		}
	})

	// Check vertices
	forEachCandidate(cache.points, cand ? cand.points : null, entry => {
		if (entry.isInstance) return
		const s = worldToScreenUtil(entry.pos, camera, width, height)
		const dist = Math.sqrt((s[0] - mouseX) ** 2 + (s[1] - mouseY) ** 2)
		if (dist < pixelRadius * 0.8) {
			hits.push({ type: 'vertex', id: entry.id, distance: vec3Distance(ray.origin, entry.pos), point: entry.pos })
		}
	})

	// Check component instances — closed-instance behavior: any hit on an
	// instance's geometry (face intersection or edge proximity) yields ONE hit
	// carrying the INSTANCE id. Entering instances comes with edit-in-place.
	// Locked-tag instances (P3.4) and per-object LOCKED instances (P3.11) are
	// unpickable — filtered here rather than in collectInstanceWorldGeometry
	// so inference snapping still sees them (SketchUp infers to locked).
	// P4.2: a bounding-sphere pre-test (3D ray for faces + conservative
	// screen-space for edge proximity) skips instances the cursor cannot hit.
	for (const inst of cache.instances) {
		const record = model.componentInstances[inst.instanceId]
		if (record && (record.locked || layerLocked(model, record.layerId))) continue
		if (
			rayMissesSphere(ray, inst.center, inst.radius) &&
			screenMissesSphere(camera, width, height, mouseX, mouseY, inst.center, inst.radius, pixelRadius)
		) continue
		let best: RaycastHit | null = null
		for (const face of inst.faces) {
			const hit = intersectFace(ray, face.points, face.normal, true, face.holes)
			if (hit) {
				const dist = vec3Distance(ray.origin, hit)
				if (!best || dist < best.distance) {
					best = { type: 'instance', id: inst.instanceId, distance: dist, point: hit }
				}
			}
		}
		if (!best) {
			for (const [v1, v2] of inst.edges) {
				const s1 = worldToScreenUtil(v1, camera, width, height)
				const s2 = worldToScreenUtil(v2, camera, width, height)
				if (pointToLineSegment2D([mouseX, mouseY], s1, s2) < pixelRadius) {
					const mid = midpoint(v1, v2)
					const dist = vec3Distance(ray.origin, mid)
					if (!best || dist < best.distance) {
						best = { type: 'instance', id: inst.instanceId, distance: dist, point: mid }
					}
				}
			}
		}
		if (best) hits.push(best)
	}

	// Sort by priority (vertex > edge > face/instance) then distance
	const priorityOf = (t: RaycastHit['type']): number =>
		t === 'vertex' ? 0 : t === 'edge' ? 1 : 2
	hits.sort((a, b) => {
		const prioA = priorityOf(a.type)
		const prioB = priorityOf(b.type)
		if (prioA !== prioB) return prioA - prioB
		return a.distance - b.distance
	})

	return hits
}

// ─── Guide Picking (Eraser) ───────────────────────────────────────────────────

export interface GuideHit {
	id: string
	guideType: 'point' | 'line'
	distance: number
	point: Vec3
}

/**
 * Pick the closest guide (point or line) under the cursor. Kept SEPARATE from
 * raycastModelAll on purpose: guides are erasable but not selectable, so the
 * Select tool never sees them while the Eraser queries this explicitly.
 */
export function raycastGuides(
	model: SceneModel,
	ray: { origin: Vec3; direction: Vec3 },
	camera: THREE.Camera,
	width: number,
	height: number,
	mouseX: number,
	mouseY: number,
	pixelRadius = 8,
): GuideHit | null {
	let best: GuideHit | null = null
	for (const guide of Object.values(model.guides ?? {})) {
		if (guide.type === 'point') {
			const pos: Vec3 = [guide.x, guide.y, guide.z]
			const sd = screenDistanceToPoint(pos, camera, width, height, mouseX, mouseY)
			if (sd < pixelRadius) {
				const dist = vec3Distance(ray.origin, pos)
				if (!best || dist < best.distance) {
					best = { id: guide.id, guideType: 'point', distance: dist, point: pos }
				}
			}
		} else {
			const a = vec3Add(guide.origin as Vec3, vec3Scale(guide.direction as Vec3, -GUIDE_EXTENT))
			const b = vec3Add(guide.origin as Vec3, vec3Scale(guide.direction as Vec3, GUIDE_EXTENT))
			const closest = closestPointOnSegmentToRay(ray, a, b)
			const sd = screenDistanceToPoint(closest, camera, width, height, mouseX, mouseY)
			if (sd < pixelRadius) {
				const dist = vec3Distance(ray.origin, closest)
				if (!best || dist < best.distance) {
					best = { id: guide.id, guideType: 'line', distance: dist, point: closest }
				}
			}
		}
	}
	return best
}

/** Returns the single best hit (highest priority, then closest). */
export function raycastModel(
	model: SceneModel,
	ray: { origin: Vec3; direction: Vec3 },
	camera: THREE.Camera,
	width: number,
	height: number,
	mouseX: number,
	mouseY: number,
	pixelRadius = 8,
): RaycastHit | null {
	return raycastModelAll(model, ray, camera, width, height, mouseX, mouseY, pixelRadius)[0] ?? null
}

function pointToLineSegment2D(p: [number, number], a: [number, number], b: [number, number]): number {
	const dx = b[0] - a[0],
		dy = b[1] - a[1]
	const lenSq = dx * dx + dy * dy
	if (lenSq === 0) return Math.sqrt((p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2)
	const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq))
	return Math.sqrt((p[0] - (a[0] + t * dx)) ** 2 + (p[1] - (a[1] + t * dy)) ** 2)
}
