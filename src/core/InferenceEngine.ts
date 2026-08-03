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
	midpoint,
	closestPointOnSegment,
	worldToScreen as worldToScreenUtil,
	screenDistanceToPoint,
	vec3Centroid,
	rayFromCamera,
	screenToNDC,
	AXIS_X,
	AXIS_Y,
	AXIS_Z,
} from '@/utils/math3d'
import { getVertexPos, getFaceVertexPositions } from './GeometryModel'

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

	// 1. Faces whose normal is (anti-)parallel to the axis
	for (const face of Object.values(model.faces)) {
		if (face.id === excludeFaceId) continue
		if (face.hidden) continue
		const faceNormal = face.normal as Vec3
		if (Math.abs(vec3Dot(faceNormal, axis)) < 0.95) continue

		const facePoints = getFaceVertexPositions(model, face)
		const center = vec3Centroid(facePoints)
		const dist = vec3Dot(vec3Sub(center, startPoint), axis)
		if (Math.abs(dist) < 1e-6) continue // skip coplanar with start

		// Screen snap: check if mouse ray hits the face
		const faceHit = intersectFace(mouseRay, facePoints, faceNormal)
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

	// 3. Edge midpoints (screen proximity only)
	for (const edge of Object.values(model.edges)) {
		if (edge.hidden) continue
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
		label: best.label,
	}
}

export type AxisLock = 'none' | 'x' | 'y' | 'z' | 'xy' | 'xz' | 'yz'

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

	// 1. Ground plane intersection as fallback
	const groundHit = intersectGroundPlane(ray)

	// Apply axis lock first if active
	if (opts.axisLock !== 'none' && opts.startPoint) {
		return computeAxisLockInference(opts, ray, groundHit)
	}

	// 2. Check snapping in priority order
	const results: InferenceResult[] = []

	// Origin snap — scene center is always a snap target
	const originPos: Vec3 = [0, 0, 0]
	const originScreenDist = screenDistanceToPoint(originPos, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
	if (originScreenDist < opts.snapRadius) {
		results.push({ type: 'endpoint', position: originPos, description: 'Origin' })
	}

	// Endpoint snap
	for (const vertex of Object.values(opts.model.vertices)) {
		const pos: Vec3 = [vertex.x, vertex.y, vertex.z]
		const screenDist = screenDistanceToPoint(pos, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (screenDist < opts.snapRadius) {
			results.push({ type: 'endpoint', position: pos, entityId: vertex.id })
		}
	}

	// Midpoint snap
	for (const edge of Object.values(opts.model.edges)) {
		const v1pos = getVertexPos(opts.model, edge.v1)
		const v2pos = getVertexPos(opts.model, edge.v2)
		const mid = midpoint(v1pos, v2pos)
		const screenDist = screenDistanceToPoint(mid, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (screenDist < opts.snapRadius) {
			results.push({ type: 'midpoint', position: mid, entityId: edge.id })
		}
	}

	// On-edge snap
	for (const edge of Object.values(opts.model.edges)) {
		const v1pos = getVertexPos(opts.model, edge.v1)
		const v2pos = getVertexPos(opts.model, edge.v2)
		const closest = closestPointOnSegment(groundHit || [0, 0, 0], v1pos, v2pos)
		const screenDist = screenDistanceToPoint(closest, opts.camera, opts.canvasWidth, opts.canvasHeight, opts.mouseX, opts.mouseY)
		if (screenDist < opts.snapRadius * 0.7) {
			results.push({ type: 'onEdge', position: closest, entityId: edge.id })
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
		return results[0]
	}

	// On-face snap
	for (const face of Object.values(opts.model.faces)) {
		const facePoints = getFaceVertexPositions(opts.model, face)
		const hit = intersectFace(ray, facePoints, face.normal as Vec3)
		if (hit) {
			return { type: 'onFace', position: hit, entityId: face.id }
		}
	}

	// Ground plane fallback
	if (groundHit) {
		return { type: 'onFace', position: groundHit }
	}

	return { type: 'none', position: [0, 0, 0] }
}

// ─── Axis Lock Inference ──────────────────────────────────────────────────────

function computeAxisLockInference(opts: InferenceOptions, ray: { origin: Vec3; direction: Vec3 }, groundHit: Vec3 | null): InferenceResult {
	const start = opts.startPoint!

	let axis: Vec3
	let axisColor: 'red' | 'green' | 'blue'

	switch (opts.axisLock) {
		case 'x':
			axis = AXIS_X
			axisColor = 'red'
			break
		case 'y':
			axis = AXIS_Y
			axisColor = 'green'
			break
		case 'z':
			axis = AXIS_Z
			axisColor = 'blue'
			break
		default:
			axis = AXIS_Y
			axisColor = 'green'
	}

	// Find closest point on the axis line to the camera ray (ray vs ray)
	// This works correctly for all axes, including Y (vertical).
	const w0 = vec3Sub(start, ray.origin)
	const a = vec3Dot(axis, axis) // always 1 for unit axis
	const b = vec3Dot(axis, ray.direction)
	const c = vec3Dot(ray.direction, ray.direction) // always 1 for unit ray dir
	const d = vec3Dot(axis, w0)
	const e = vec3Dot(ray.direction, w0)
	const denom = a * c - b * b
	let t: number
	if (Math.abs(denom) < 1e-8) {
		// Ray is parallel to axis — no unique solution, stay at start
		t = 0
	} else {
		t = (b * e - c * d) / denom
	}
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
			type: 'onAxis',
			position: snap.snapPoint,
			axisColor,
			description: snap.label,
			guideSource: snap.guideSource,
			guideEntityType: snap.guideEntityType,
		}
	}

	return {
		type: 'onAxis',
		position: axisPoint,
		axisColor,
		description: `On ${axisColor} axis`,
	}
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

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
		case 'onFace':
			return 4
		case 'onAxis':
			return 5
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

function intersectFace(ray: { origin: Vec3; direction: Vec3 }, facePoints: Vec3[], normal: Vec3, doubleSided = false): Vec3 | null {
	const d = vec3Dot(normal, ray.direction)
	if (Math.abs(d) < 1e-10) return null

	// Single-sided: skip backfaces (ray coming from behind, d > 0).
	if (!doubleSided && d > 0) return null

	const p0 = facePoints[0]
	const t = vec3Dot(normal, vec3Sub(p0, ray.origin)) / d
	if (t < 0) return null

	const hit: Vec3 = [ray.origin[0] + ray.direction[0] * t, ray.origin[1] + ray.direction[1] * t, ray.origin[2] + ray.direction[2] * t]

	if (!isPointInPolygon(hit, facePoints, normal)) return null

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
	type: 'face' | 'edge' | 'vertex'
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

	// Check faces (double-sided so backfaces are selectable)
	for (const face of Object.values(model.faces)) {
		if (face.hidden) continue
		const layer = model.layers[face.layerId]
		if (layer && !layer.visible) continue
		if (face.vertices.length < 3) continue

		// Guard against dangling vertex references — skip rather than throw.
		let points: Vec3[]
		try {
			points = getFaceVertexPositions(model, face)
		} catch {
			continue
		}

		// Guard against zero/degenerate stored normal.
		const normal = face.normal as Vec3
		const normalLenSq = normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]
		if (normalLenSq < 0.5) continue

		const hit = intersectFace(ray, points, normal, true)
		if (hit) {
			const dist = vec3Distance(ray.origin, hit)
			hits.push({ type: 'face', id: face.id, distance: dist, point: hit })
		}
	}

	// Check edges (within pixel radius)
	for (const edge of Object.values(model.edges)) {
		if (edge.hidden) continue

		// Guard against dangling vertex references.
		let v1: Vec3, v2: Vec3
		try {
			v1 = getVertexPos(model, edge.v1)
			v2 = getVertexPos(model, edge.v2)
		} catch {
			continue
		}

		const s1 = worldToScreenUtil(v1, camera, width, height)
		const s2 = worldToScreenUtil(v2, camera, width, height)

		const distToLine = pointToLineSegment2D([mouseX, mouseY], s1, s2)
		if (distToLine < pixelRadius) {
			const mid = midpoint(v1, v2)
			const dist = vec3Distance(ray.origin, mid)
			hits.push({ type: 'edge', id: edge.id, distance: dist, point: mid })
		}
	}

	// Check vertices
	for (const vertex of Object.values(model.vertices)) {
		const pos: Vec3 = [vertex.x, vertex.y, vertex.z]
		const s = worldToScreenUtil(pos, camera, width, height)
		const dist = Math.sqrt((s[0] - mouseX) ** 2 + (s[1] - mouseY) ** 2)
		if (dist < pixelRadius * 0.8) {
			hits.push({ type: 'vertex', id: vertex.id, distance: vec3Distance(ray.origin, pos), point: pos })
		}
	}

	// Sort by priority (vertex > edge > face) then distance
	hits.sort((a, b) => {
		const prioA = a.type === 'vertex' ? 0 : a.type === 'edge' ? 1 : 2
		const prioB = b.type === 'vertex' ? 0 : b.type === 'edge' ? 1 : 2
		if (prioA !== prioB) return prioA - prioB
		return a.distance - b.distance
	})

	return hits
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
