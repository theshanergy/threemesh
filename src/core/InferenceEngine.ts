/**
 * InferenceEngine — snap and inference system.
 * Finds the most relevant geometric snap point for a given screen ray.
 */

import * as THREE from 'three'
import type { Guide, SceneModel, InferenceResult, InferenceType, Vec3 } from '@/types'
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
import { getVertexPos, GUIDE_EXTENT } from './GeometryModel'
import { FULL_SCAN_LIMIT, edgesNearPoint, isSpatialIndexingEnabled } from './SpatialIndex'
import { CameraClip, clearSnapPlacements, SnapQuery, type SnapGeometry, type SnapEdge, type SnapFace } from './SnapIndex'

let sectionCuts = true
export function setPickingSectionCuts(enabled: boolean): void {
	sectionCuts = enabled
}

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

/**
 * Lazy per-cache grouping of visible model edges by quantized unit direction
 * (sign-canonicalized) — the P4.2 candidate cap for parallel inference.
 */
function getDirectionGroups(cache: SnapGeometry): Array<{ members: number[] }> {
	if (cache.dirGroups) return cache.dirGroups
	const groups = new Map<string, { members: number[] }>()
	for (let i = 0; i < cache.edges.length; i++) {
		const e = cache.edges[i]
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
function getEdgeIndexById(cache: SnapGeometry): Map<string, number> {
	if (cache.edgeIndexById) return cache.edgeIndexById
	const map = new Map<string, number>()
	for (let i = 0; i < cache.edges.length; i++) map.set(cache.edges[i].id, i)
	cache.edgeIndexById = map
	return map
}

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
	guideFaceHoles?: Vec3[][]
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
		startPoint, axis, currentDistance, model, excludeFaceId, excludeVertexIds,
		camera, canvasWidth: width, canvasHeight: height, mouseX, mouseY,
		screenSnapRadius: radius = 20, worldSnapThreshold: threshold = 0.25,
	} = opts
	const ray = getRayFromScreen(mouseX, mouseY, width, height, camera)
	const query = new SnapQuery(model, hiddenGeometryPickable, sectionCuts, ray, camera, width, height, mouseX, mouseY, radius)
	let best: ConstrainedSnapResult | null = null
	let priority = Infinity
	let error = Infinity

	function consider(
		source: Vec3, id: string, type: 'face' | 'vertex' | 'midpoint',
		tier: number, score: number, guideFace?: SnapFace,
	) {
		if (tier > priority || (tier === priority && score >= error)) return
		const distance = vec3Dot(vec3Sub(source, startPoint), axis)
		if (Math.abs(distance) < 1e-6) return
		priority = tier
		error = score
		best = {
			distance, snapPoint: vec3Add(startPoint, vec3Scale(axis, distance)),
			guideSource: source, guideEntityId: id, guideEntityType: type,
			guideFacePoints: guideFace?.points, guideFaceHoles: guideFace?.holes,
			label: type === 'face' ? 'On Face' : type === 'vertex' ? 'On Point' : 'On Midpoint',
		}
	}

	// A hit on the nearest parallel face outranks point and midpoint snaps.
	// Search the distance slab only when screen proximity found nothing.
	query.forEach(false, (part, world, near) => {
		const { geometry, instanceId } = part
		for (const local of query.faces(part)) {
			if (instanceId === undefined && local.id === excludeFaceId) continue
			const face = query.worldFace(local, part, world)
			if (!face.triangles && Math.abs(vec3Dot(face.normal, axis)) < 0.95) continue
			const hit = intersectFace(ray, face, query)
			if (!hit || (face.triangles && Math.abs(vec3Dot(hit.normal, axis)) < 0.95)) continue
			const source = face.triangles ? hit.point : vec3Centroid(face.points)
			consider(source, face.id, 'face', 0, vec3Distance(ray.origin, hit.point), instanceId !== undefined ? face : undefined)
		}
		if (priority === 0) return
		const screen = (p: Vec3, id: string, type: 'vertex' | 'midpoint') => {
			if (!query.visible(p)) return
			const pixels = screenDistanceToPoint(p, camera, width, height, mouseX, mouseY)
			if (pixels < radius) consider(p, instanceId ?? id, type, 1, pixels)
		}
		for (const v of geometry.points.query(near)) {
			if (instanceId === undefined && excludeVertexIds?.has(v.id)) continue
			screen(world(v.pos), v.id, 'vertex')
		}
		for (const edge of geometry.segments.query(near)) screen(world(midpoint(edge.a, edge.b)), edge.id, 'midpoint')
	})
	if (best || threshold <= 0) return best

	query.forEach(false, (part, world) => {
		const { geometry, instanceId } = part
		const inSlab = query.distanceSlab(part, startPoint, axis, currentDistance, threshold)
		const delta = (p: Vec3) => Math.abs(vec3Dot(vec3Sub(p, startPoint), axis) - currentDistance)
		for (const local of geometry.polygons.query(inSlab)) {
			if (instanceId === undefined && local.id === excludeFaceId) continue
			// A warped polygon has no single plane to attract a distance-only snap.
			if (local.triangles) continue
			const center = world(vec3Centroid(local.points))
			const diff = delta(center)
			if (diff >= threshold || !query.visible(center)) continue
			const face = query.worldFace(local, part, world)
			if (Math.abs(vec3Dot(face.normal, axis)) < 0.95) continue
			consider(center, face.id, 'face', 2, diff, instanceId !== undefined ? face : undefined)
			if (priority === 2 && error === 0) break
		}
		if (priority === 2) return
		for (const v of geometry.points.query(inSlab)) {
			if (instanceId === undefined && excludeVertexIds?.has(v.id)) continue
			const pos = world(v.pos)
			const diff = delta(pos)
			if (diff < threshold && query.visible(pos)) consider(pos, instanceId ?? v.id, 'vertex', 3, diff)
		}
	})
	return best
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
	clearSnapPlacements()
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

	const { camera, canvasWidth, canvasHeight, mouseX, mouseY, snapRadius } = opts
	const query = new SnapQuery(model, hiddenGeometryPickable, sectionCuts, ray, camera, canvasWidth, canvasHeight, mouseX, mouseY, snapRadius)
	const cache = query.root
	const useIndex = isSpatialIndexingEnabled() && cache.edges.length > FULL_SCAN_LIMIT
	let nearbyEdges: SnapEdge[] = []
	// 2. Check snapping in priority order
	const results: InferenceResult[] = []

	// Origin snap — the drawing-axes origin is always a snap target (the world
	// origin when no custom axes are set).
	const originPos: Vec3 = modelAxes.origin
	const originScreenDist = screenDistanceToPoint(originPos, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
	if (originScreenDist < opts.snapRadius && query.visible(originPos)) {
		results.push({ type: 'endpoint', position: originPos, description: 'Origin' })
	}

	const distance = (p: Vec3) => screenDistanceToPoint(p, camera, canvasWidth, canvasHeight, mouseX, mouseY)
	query.forEach(false, ({ geometry, instanceId }, world, near) => {
		for (const v of geometry.points.query(near)) {
			const pos = world(v.pos)
			if (query.visible(pos) && distance(pos) < snapRadius) {
				results.push({ type: 'endpoint', position: pos, entityId: instanceId ?? v.id })
			}
		}
		const edges = geometry.segments.query(near)
		if (instanceId === undefined) nearbyEdges = edges
		for (const edge of edges) {
			const a = world(edge.a), b = world(edge.b)
			const visible = query.clip(a, b)
			if (!visible) continue
			const entityId = instanceId ?? edge.id
			const mid = midpoint(a, b)
			if (query.visible(mid) && distance(mid) < snapRadius) {
				results.push({ type: 'midpoint', position: mid, entityId })
			}
			const closest = closestPointOnSegmentToRay(ray, visible[0], visible[1])
			if (distance(closest) < snapRadius * 0.7) {
				results.push({ type: 'onEdge', position: closest, entityId })
			}
		}
	})

	// Guide snaps — guide points behave like endpoints, guide lines like edges.
	for (const guide of Object.values(opts.model.guides ?? {})) {
		const position = guidePoint(guide, ray, query)
		if (!position) continue
		const point = guide.type === 'point'
		if (distance(position) < snapRadius * (point ? 1 : 0.7)) {
			results.push({ type: point ? 'endpoint' : 'onEdge', position, entityId: guide.id,
				description: point ? 'Guide Point' : 'On Guide Line' })
		}
	}

	// Rubber-band inferences — only while an operation is in progress and no
	// stronger point snap has already claimed the cursor.
	if (opts.startPoint) {
		const hasStrong = results.some(r => r.type === 'endpoint' || r.type === 'midpoint')
		if (!hasStrong) {
			collectIntersectionCandidates(opts, ray, groundHit, nearbyEdges, query, results)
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

	// Use the nearest visible surface across the root and all instances.
	// Dictionary order is only a tie breaker for exactly coincident faces.
	let closest: InferenceResult | null = null
	let nearest = Infinity
	query.forEach(false, (part, world) => {
		for (const local of query.faces(part)) {
			const face = query.worldFace(local, part, world)
			const hit = intersectFace(ray, face, query)
			if (!hit) continue
			const d = vec3Distance(ray.origin, hit.point)
			if (d >= nearest) continue
			nearest = d
			closest = { type: 'onFace', position: hit.point, entityId: face.id, planeNormal: hit.normal }
		}
	})
	if (closest) return rememberResult(closest, model)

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
	edges: SnapEdge[],
	query: SnapQuery,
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
	// cursor, so the cursor-frustum segment candidates are a valid superset.
	const processEdge = (E: SnapEdge): void => {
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
		if (sd >= opts.snapRadius || !query.visible(p2)) return
		// The two lines must genuinely cross (within ~3px on screen), not merely pass by.
		const p1 = vec3Add(start, vec3Scale(dn, s))
		const s1 = worldToScreenUtil(p1, opts.camera, opts.canvasWidth, opts.canvasHeight)
		const s2 = worldToScreenUtil(p2, opts.camera, opts.canvasWidth, opts.canvasHeight)
		if ((s1[0] - s2[0]) ** 2 + (s1[1] - s2[1]) ** 2 > 9) return
		results.push({ type: 'intersection', position: p2, entityId: E.id, description: 'Intersection' })
	}

	for (const edge of edges) processEdge(edge)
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
	cache: SnapGeometry,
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
	const tryParallel = (E: SnapEdge): boolean => {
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
		for (let i = 0; i < cache.edges.length; i++) {
			const E = cache.edges[i]
			tryParallel(E)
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
		for (let i = 0; i < cache.edges.length; i++) {
			const E = cache.edges[i]
			if (distancePointToSegment(start, E.a, E.b) < 1e-4) perpRefs.push([E.a, E.b])
		}
	} else {
		// Only edges CONTAINING the start point qualify — query the world-space
		// edge grid around it instead of sweeping every edge.
		const byId = getEdgeIndexById(cache)
		for (const id of edgesNearPoint(opts.model, start, 1e-4)) {
			const idx = byId.get(id)
			if (idx === undefined) continue
			const E = cache.edges[idx]
			if (distancePointToSegment(start, E.a, E.b) < 1e-4) perpRefs.push([E.a, E.b])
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

interface SurfaceHit { point: Vec3; normal: Vec3 }

function intersectFace(ray: { origin: Vec3; direction: Vec3 }, face: SnapFace, query: SnapQuery): SurfaceHit | null {
	if (face.triangles) return intersectWarpedFace(ray, face, face.triangles, query)
	const { points, normal, holes } = face
	const d = vec3Dot(normal, ray.direction)
	if (Math.abs(d) < 1e-10) return null
	const t = vec3Dot(normal, vec3Sub(points[0], ray.origin)) / d
	if (t < 0) return null
	const hit = vec3Add(ray.origin, vec3Scale(ray.direction, t))
	if (!pointInPlanarPolygon(hit, points, normal, true)) return null
	for (const hole of holes) if (pointInPlanarPolygon(hit, hole, normal, true)) return null
	return query.visible(hit) ? { point: hit, normal } : null
}

// Moving a corner can fold a polygon. A single plane will then invent depth
// and can obscure a deeper, visible triangle behind a clipped one.
function intersectWarpedFace(
	ray: { origin: Vec3; direction: Vec3 }, face: SnapFace, indices: number[], query: SnapQuery,
): SurfaceHit | null {
	const points = face.holes.length ? face.points.concat(face.holes.flat()) : face.points
	const cast = new THREE.Ray(new THREE.Vector3(...ray.origin), new THREE.Vector3(...ray.direction))
	const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
	const hit = new THREE.Vector3()
	let best: SurfaceHit | null = null
	let nearest = Infinity
	for (let i = 0; i < indices.length; i += 3) {
		a.fromArray(points[indices[i]])
		b.fromArray(points[indices[i + 1]])
		c.fromArray(points[indices[i + 2]])
		if (!cast.intersectTriangle(a, b, c, false, hit)) continue
		const distance = hit.distanceToSquared(cast.origin)
		if (distance >= nearest) continue
		const point = hit.toArray()
		if (!query.visible(point)) continue
		nearest = distance
		const normal = THREE.Triangle.getNormal(a, b, c, hit).toArray()
		best = { point, normal: face.mirrored ? vec3Negate(normal) : normal }
	}
	return best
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

	const query = new SnapQuery(model, hiddenGeometryPickable, sectionCuts, ray, camera, width, height, mouseX, mouseY, pixelRadius)
	const instances = new Map<string, RaycastHit>()
	query.forEach(true, (part, world, near) => {
		const { geometry, instanceId } = part
		const record = (type: RaycastHit['type'], id: string, point: Vec3) => {
			const distance = vec3Distance(ray.origin, point)
			if (instanceId === undefined) {
				hits.push({ type, id, distance, point })
				return
			}
			// A closed instance contributes one hit. Prefer a surface to a
			// nearby edge, even when they belong to different children.
			const previous = instances.get(instanceId)
			if (previous && previous.type === 'face' && type === 'edge') return
			if (previous?.type === type && previous.distance <= distance) return
			instances.set(instanceId, { type, id: instanceId, distance, point })
		}
		for (const face of query.faces(part)) {
			if (!face.selectable) continue
			const hit = intersectFace(ray, query.worldFace(face, part, world), query)
			if (hit) record('face', face.id, hit.point)
		}
		if (pixelRadius <= 0 || (instanceId !== undefined && instances.get(instanceId)?.type === 'face')) return
		for (const edge of geometry.segments.query(near)) {
			if (!edge.selectable) continue
			const segment = query.clip(world(edge.a), world(edge.b))
			if (!segment) continue
			const [a, b] = segment
			const s1 = worldToScreenUtil(a, camera, width, height)
			const s2 = worldToScreenUtil(b, camera, width, height)
			if (pointToLineSegment2D([mouseX, mouseY], s1, s2) < pixelRadius) {
				record('edge', edge.id, closestPointOnSegmentToRay(ray, a, b))
			}
		}
		if (instanceId !== undefined) return
		for (const v of geometry.points.query(near)) {
			if (!v.selectable || !query.visible(v.pos)) continue
			if (screenDistanceToPoint(v.pos, camera, width, height, mouseX, mouseY) < pixelRadius * 0.8) {
				record('vertex', v.id, v.pos)
			}
		}
	})
	for (const hit of instances.values()) hits.push({ ...hit, type: 'instance' })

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

function guidePoint(guide: Guide, ray: { origin: Vec3; direction: Vec3 }, view: CameraClip): Vec3 | null {
	// The guide materials ignore section cuts, but the camera still clips them.
	if (guide.type === 'point') {
		const pos: Vec3 = [guide.x, guide.y, guide.z]
		return view.visible(pos, null) ? pos : null
	}
	const offset = vec3Scale(guide.direction, GUIDE_EXTENT)
	const segment = view.clip(vec3Sub(guide.origin, offset), vec3Add(guide.origin, offset), null)
	return segment ? closestPointOnSegmentToRay(ray, segment[0], segment[1]) : null
}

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
	const guides = Object.values(model.guides ?? {})
	if (!guides.length) return null
	const view = new CameraClip(camera)
	let best: GuideHit | null = null
	for (const guide of guides) {
		const point = guidePoint(guide, ray, view)
		if (!point || screenDistanceToPoint(point, camera, width, height, mouseX, mouseY) >= pixelRadius) continue
		const distance = vec3Distance(ray.origin, point)
		if (!best || distance < best.distance) best = { id: guide.id, guideType: guide.type, distance, point }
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
