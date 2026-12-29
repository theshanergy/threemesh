import * as THREE from 'three'
import type { ModelUnits, Vec3 } from '@/types'
import { getCurrentUnits, UNIT_TO_INCHES } from '@/utils/units'

// ─── Basic Vector Operations ─────────────────────────────────────────────────

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

export function vec3Scale(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s]
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

export function vec3Length(v: Vec3): number {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
}

export function vec3Normalize(v: Vec3): Vec3 {
  const len = vec3Length(v)
  if (len < 1e-10) return [0, 0, 0]
  return [v[0] / len, v[1] / len, v[2] / len]
}

export function vec3Lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

export function vec3Distance(a: Vec3, b: Vec3): number {
  return vec3Length(vec3Sub(b, a))
}

export function vec3Equal(a: Vec3, b: Vec3, eps = 1e-6): boolean {
  return Math.abs(a[0] - b[0]) < eps && Math.abs(a[1] - b[1]) < eps && Math.abs(a[2] - b[2]) < eps
}

export function vec3Negate(v: Vec3): Vec3 {
  return [-v[0], -v[1], -v[2]]
}

// ─── Three.js Conversion ──────────────────────────────────────────────────────

export function toThree(v: Vec3): THREE.Vector3 {
  return new THREE.Vector3(v[0], v[1], v[2])
}

export function fromThree(v: THREE.Vector3): Vec3 {
  return [v.x, v.y, v.z]
}

// ─── Plane Operations ────────────────────────────────────────────────────────

export interface Plane {
  normal: Vec3
  constant: number // distance from origin (n·p + d = 0)
}

export function planeFromPoints(points: Vec3[]): Plane | null {
  if (points.length < 3) return null

  // Newell's method for best-fit plane normal
  let nx = 0, ny = 0, nz = 0
  const n = points.length
  for (let i = 0; i < n; i++) {
    const curr = points[i]
    const next = points[(i + 1) % n]
    nx += (curr[1] - next[1]) * (curr[2] + next[2])
    ny += (curr[2] - next[2]) * (curr[0] + next[0])
    nz += (curr[0] - next[0]) * (curr[1] + next[1])
  }

  const normal = vec3Normalize([nx, ny, nz])
  if (vec3Length(normal) < 1e-10) return null

  // Use centroid to compute constant
  const centroid: Vec3 = [
    points.reduce((s, p) => s + p[0], 0) / n,
    points.reduce((s, p) => s + p[1], 0) / n,
    points.reduce((s, p) => s + p[2], 0) / n,
  ]

  return { normal, constant: -vec3Dot(normal, centroid) }
}

export function pointToPlaneDistance(point: Vec3, plane: Plane): number {
  return vec3Dot(plane.normal, point) + plane.constant
}

export function arePointsCoplanar(points: Vec3[], eps = 1e-4): boolean {
  if (points.length <= 3) return true

  // Build the test plane from a ROBUST basis, not points[0..2]: once split
  // vertices are inserted into a face loop, the first three points are often
  // collinear (all on one boundary edge), which would degenerate the plane
  // and wrongly report "not coplanar" for a perfectly flat loop.
  const p0 = points[0]

  // Farthest point from p0 spans the longest available baseline.
  let p1 = p0
  let bestD = 0
  for (const p of points) {
    const d = vec3Dot(vec3Sub(p, p0), vec3Sub(p, p0))
    if (d > bestD) {
      bestD = d
      p1 = p
    }
  }
  if (bestD < 1e-20) return true // all points coincident

  // Point with the largest deviation from the p0→p1 line.
  const base = vec3Sub(p1, p0)
  let normal: Vec3 = [0, 0, 0]
  let bestCross = 0
  for (const p of points) {
    const c = vec3Cross(base, vec3Sub(p, p0))
    const len = vec3Dot(c, c)
    if (len > bestCross) {
      bestCross = len
      normal = c
    }
  }
  if (bestCross < 1e-20) return true // all points collinear

  const n = vec3Normalize(normal)
  return points.every(p => Math.abs(vec3Dot(n, vec3Sub(p, p0))) < eps)
}

export function projectPointOntoPlane(point: Vec3, plane: Plane): Vec3 {
  const dist = pointToPlaneDistance(point, plane)
  return vec3Sub(point, vec3Scale(plane.normal, dist))
}

// ─── Ray Operations ──────────────────────────────────────────────────────────

export interface Ray {
  origin: Vec3
  direction: Vec3
}

export function rayPlaneIntersect(ray: Ray, plane: Plane): Vec3 | null {
  const denom = vec3Dot(plane.normal, ray.direction)
  if (Math.abs(denom) < 1e-10) return null
  const t = -(vec3Dot(plane.normal, ray.origin) + plane.constant) / denom
  if (t < 0) return null
  return vec3Add(ray.origin, vec3Scale(ray.direction, t))
}

/**
 * How far an orthographic pick-ray origin is pushed back behind the camera's
 * near plane. Ortho rays are conceptually infinite lines; pushing the origin
 * back keeps every `t >= 0` intersection test working even when the
 * unprojected near-plane point sits past the target plane (e.g. below the
 * ground in a zoomed-in top view).
 */
const ORTHO_RAY_PUSHBACK = 100000

export function rayFromCamera(
  ndcX: number,
  ndcY: number,
  camera: THREE.Camera,
): Ray {
  const origin = new THREE.Vector3()
  const direction = new THREE.Vector3()
  if (camera instanceof THREE.PerspectiveCamera) {
    const vec = new THREE.Vector3(ndcX, ndcY, 0.5)
    vec.unproject(camera)
    origin.setFromMatrixPosition(camera.matrixWorld)
    direction.subVectors(vec, origin).normalize()
  } else {
    // Orthographic: unproject on the NEAR plane (ndcZ = -1) so the origin is
    // on the camera side of the scene, then push it back along the view
    // direction by a large margin. Unprojecting mid-frustum (the old ndcZ=0.5)
    // put the origin past the ground plane in top views, so every t>=0 plane
    // test failed and ground picking returned nothing.
    const vec = new THREE.Vector3(ndcX, ndcY, -1)
    vec.unproject(camera)
    direction.set(0, 0, -1).transformDirection(camera.matrixWorld)
    origin.copy(vec).addScaledVector(direction, -ORTHO_RAY_PUSHBACK)
  }
  return { origin: fromThree(origin), direction: fromThree(direction) }
}

export function screenToNDC(x: number, y: number, width: number, height: number): [number, number] {
  return [(x / width) * 2 - 1, -(y / height) * 2 + 1]
}

// ─── Polygon Operations ──────────────────────────────────────────────────────

export function polygonArea(points: Vec3[]): number {
  if (points.length < 3) return 0
  // Newell's method: accumulate the cross-product (vector area), then take
  // half its magnitude. Correct for planar polygons in any orientation.
  let ax = 0, ay = 0, az = 0
  const n = points.length
  for (let i = 0; i < n; i++) {
    const a = points[i]
    const b = points[(i + 1) % n]
    ax += a[1] * b[2] - b[1] * a[2]
    ay += a[2] * b[0] - b[2] * a[0]
    az += a[0] * b[1] - b[0] * a[1]
  }
  return Math.sqrt(ax * ax + ay * ay + az * az) / 2
}

export function polygonCentroid(points: Vec3[]): Vec3 {
  const n = points.length
  return [
    points.reduce((s, p) => s + p[0], 0) / n,
    points.reduce((s, p) => s + p[1], 0) / n,
    points.reduce((s, p) => s + p[2], 0) / n,
  ]
}

export function polygonNormal(points: Vec3[]): Vec3 {
  const plane = planeFromPoints(points)
  return plane ? plane.normal : [0, 1, 0]
}

/** Ear-clipping triangulation. Returns indices into the points array. */
export function triangulate(points: Vec3[]): number[] {
  const n = points.length
  if (n < 3) return []
  if (n === 3) return [0, 1, 2]

  const indices: number[] = []
  const remaining = Array.from({ length: n }, (_, i) => i)
  const normal = polygonNormal(points)

  let iterations = 0
  while (remaining.length > 3 && iterations < n * n) {
    iterations++
    for (let i = 0; i < remaining.length; i++) {
      const prev = remaining[(i - 1 + remaining.length) % remaining.length]
      const curr = remaining[i]
      const next = remaining[(i + 1) % remaining.length]

      const a = points[prev]
      const b = points[curr]
      const c = points[next]

      if (isEar(a, b, c, points, remaining, normal)) {
        indices.push(prev, curr, next)
        remaining.splice(i, 1)
        break
      }
    }
  }

  if (remaining.length === 3) {
    indices.push(remaining[0], remaining[1], remaining[2])
  }

  return indices
}

function isEar(a: Vec3, b: Vec3, c: Vec3, points: Vec3[], remaining: number[], normal: Vec3): boolean {
  // Check if triangle ABC is convex (winding correct)
  const ab = vec3Sub(b, a)
  const bc = vec3Sub(c, b)
  const cross = vec3Cross(ab, bc)
  if (vec3Dot(cross, normal) < 0) return false

  // Check no other points inside this triangle
  for (const idx of remaining) {
    const p = points[idx]
    if (vec3Equal(p, a) || vec3Equal(p, b) || vec3Equal(p, c)) continue
    if (pointInTriangle(p, a, b, c, normal)) return false
  }
  return true
}

/**
 * Triangulate a planar polygon WITH hole loops (P0.4 island support).
 * Projects outer + hole points into the plane basis (buildPlaneAxes) and runs
 * THREE.ShapeUtils.triangulateShape (earcut — winding-agnostic for both the
 * contour and the holes). Returns flat triangle indices into the CONCATENATED
 * point array [outer..., hole0..., hole1..., ...]. Callers must pre-filter
 * hole loops to length >= 3 so the concatenation offsets line up. Falls back
 * to the legacy ear-clipper when there are no holes (identical output).
 */
export function triangulateWithHoles(outer: Vec3[], holes: Vec3[][], normal?: Vec3): number[] {
  if (holes.length === 0) return triangulate(outer)
  if (outer.length < 3) return []

  const n = normal && vec3Length(normal) > 0.5 ? normal : polygonNormal(outer)
  const { xAxis, yAxis } = buildPlaneAxes(n)
  const origin = outer[0]
  const to2D = (p: Vec3): THREE.Vector2 => {
    const d = vec3Sub(p, origin)
    return new THREE.Vector2(vec3Dot(d, xAxis), vec3Dot(d, yAxis))
  }

  const contour = outer.map(to2D)
  const holes2D = holes.map(h => h.map(to2D))
  try {
    const tris = THREE.ShapeUtils.triangulateShape(contour, holes2D)
    const indices: number[] = []
    for (const t of tris) indices.push(t[0], t[1], t[2])
    return indices
  } catch {
    // Degenerate input (self-intersecting hole, etc.) — render the outer
    // loop solid rather than nothing.
    return triangulate(outer)
  }
}

/**
 * Crossing parity in the dominant projection handles concave polygons of
 * either winding. Picking includes the boundary. Existing containment tests
 * can leave the default half-open boundary convention in place.
 */
export function pointInPlanarPolygon(point: Vec3, polygon: Vec3[], normal: Vec3, includeBoundary = false): boolean {
  if (polygon.length < 3) return false
  const x = Math.abs(normal[0]), y = Math.abs(normal[1]), z = Math.abs(normal[2])
  const drop = x >= y && x >= z ? 0 : y >= z ? 1 : 2
  const u = (drop + 1) % 3, v = (drop + 2) % 3
  const px = point[u], py = point[v]
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[j], b = polygon[i]
    const dx = b[u] - a[u], dy = b[v] - a[v]
    if (includeBoundary) {
      const epsilon = 1e-8
      if (Math.abs(dx * (py - a[v]) - dy * (px - a[u])) <= epsilon * (Math.abs(dx) + Math.abs(dy)) &&
        px >= Math.min(a[u], b[u]) - epsilon && px <= Math.max(a[u], b[u]) + epsilon &&
        py >= Math.min(a[v], b[v]) - epsilon && py <= Math.max(a[v], b[v]) + epsilon) return true
    }
    if ((a[v] > py) !== (b[v] > py) && px < a[u] + (py - a[v]) * dx / dy) inside = !inside
  }
  return inside
}

function pointInTriangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3, normal: Vec3): boolean {
  const d1 = vec3Dot(vec3Cross(vec3Sub(b, a), vec3Sub(p, a)), normal)
  const d2 = vec3Dot(vec3Cross(vec3Sub(c, b), vec3Sub(p, b)), normal)
  const d3 = vec3Dot(vec3Cross(vec3Sub(a, c), vec3Sub(p, c)), normal)
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

// ─── Geometry Utilities ──────────────────────────────────────────────────────

export function closestPointOnSegment(point: Vec3, segA: Vec3, segB: Vec3): Vec3 {
  const ab = vec3Sub(segB, segA)
  const ap = vec3Sub(point, segA)
  const t = Math.max(0, Math.min(1, vec3Dot(ap, ab) / Math.max(vec3Dot(ab, ab), 1e-10)))
  return vec3Add(segA, vec3Scale(ab, t))
}

export function distancePointToSegment(point: Vec3, segA: Vec3, segB: Vec3): number {
  return vec3Distance(point, closestPointOnSegment(point, segA, segB))
}

/**
 * Closest point on segment [segA, segB] to a ray (origin + t·direction, t ≥ 0).
 * Correct for elevated segments regardless of any ground-plane intersection.
 */
export function closestPointOnSegmentToRay(ray: Ray, segA: Vec3, segB: Vec3): Vec3 {
  const d1 = ray.direction
  const d2 = vec3Sub(segB, segA)
  const r = vec3Sub(ray.origin, segA)

  const e = vec3Dot(d2, d2)
  if (e < 1e-10) return segA // degenerate segment

  const a = vec3Dot(d1, d1)
  const b = vec3Dot(d1, d2)
  const c = vec3Dot(d1, r)
  const f = vec3Dot(d2, r)
  const denom = a * e - b * b

  // Parameter along the ray for the closest approach of the two lines,
  // clamped so the point stays on the ray (t ≥ 0).
  let t = denom > 1e-10 ? (b * f - c * e) / denom : 0
  if (t < 0) t = 0

  // Corresponding parameter along the segment, clamped to [0, 1].
  const s = Math.max(0, Math.min(1, (f + t * b) / e))
  return vec3Add(segA, vec3Scale(d2, s))
}

export function midpoint(a: Vec3, b: Vec3): Vec3 {
  return vec3Lerp(a, b, 0.5)
}

/** Fixed-precision number with trailing zeros (and a dangling dot) trimmed. */
function trimFixed(value: number, precision: number): string {
  const s = value.toFixed(precision)
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

/**
 * Format a world length (inches) in the given units — default: the active
 * model's units from the registry (P3.7), so every existing call site
 * follows the Model Info setting automatically.
 */
export function formatLength(value: number, units: ModelUnits = getCurrentUnits()): string {
  const { lengthUnit, precision } = units
  if (lengthUnit === 'ftin') {
    // SketchUp-style composite feet & inches.
    if (Math.abs(value) < 0.5 * Math.pow(10, -precision)) return `0"`
    const feet = Math.floor(Math.abs(value) / 12)
    const inches = Math.abs(value) % 12
    const sign = value < 0 ? '-' : ''
    const inchStr = trimFixed(inches, precision)
    if (feet > 0) {
      // Rounding may carry inches up to 12 (e.g. 11.999" @ p=2 → "12") —
      // fold the carry into feet.
      if (parseFloat(inchStr) >= 12) return `${sign}${feet + 1}'`
      return parseFloat(inchStr) === 0 ? `${sign}${feet}'` : `${sign}${feet}' ${inchStr}"`
    }
    if (parseFloat(inchStr) >= 12) return `${sign}1'`
    return `${sign}${inchStr}"`
  }
  const converted = value / UNIT_TO_INCHES[lengthUnit]
  const suffix = lengthUnit === 'in' ? '"' : lengthUnit === 'ft' ? "'" : lengthUnit
  return `${trimFixed(converted, precision)}${suffix}`
}

/**
 * Format a world area (square inches) in the given units — default: the
 * active model's units from the registry (P3.7). Imperial promotes to ft²
 * at ≥ 1 ft²; metric formats in the display unit squared.
 */
export function formatArea(value: number, units: ModelUnits = getCurrentUnits()): string {
  const { system, lengthUnit, precision } = units
  if (system === 'imperial') {
    if (Math.abs(value) < 0.001) return `0 in²`
    const sqFeet = value / 144
    if (lengthUnit === 'ft' || Math.abs(sqFeet) >= 1) return `${trimFixed(sqFeet, precision)} ft²`
    return `${trimFixed(value, precision)} in²`
  }
  const factor = UNIT_TO_INCHES[lengthUnit as Exclude<typeof lengthUnit, 'ftin'>]
  return `${trimFixed(value / (factor * factor), precision)} ${lengthUnit}²`
}

export function formatAngle(radians: number): string {
  return `${((radians * 180) / Math.PI).toFixed(1)}°`
}

// ─── Screen-Space Helpers ─────────────────────────────────────────────────

/** Project a world-space position to 2D screen coordinates. */
export function worldToScreen(
  pos: Vec3,
  camera: THREE.Camera,
  width: number,
  height: number,
): [number, number] {
  const vec = toThree(pos).project(camera)
  return [((vec.x + 1) / 2) * width, ((-vec.y + 1) / 2) * height]
}

/** Euclidean screen-pixel distance from a world point to a mouse position. */
export function screenDistanceToPoint(
  worldPos: Vec3,
  camera: THREE.Camera,
  width: number,
  height: number,
  mouseX: number,
  mouseY: number,
): number {
  const [sx, sy] = worldToScreen(worldPos, camera, width, height)
  return Math.sqrt((sx - mouseX) ** 2 + (sy - mouseY) ** 2)
}

// ─── Segment Helpers ─────────────────────────────────────────────────────────

/** Check whether point p lies on the segment a→b (within tolerance). */
export function isPointOnSegment(p: Vec3, a: Vec3, b: Vec3, eps = 1e-4): boolean {
  const ab: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  const ap: Vec3 = [p[0] - a[0], p[1] - a[1], p[2] - a[2]]
  const lenSq = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2]
  if (lenSq < eps * eps) {
    return Math.sqrt(ap[0] * ap[0] + ap[1] * ap[1] + ap[2] * ap[2]) < eps
  }
  const t = (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / lenSq
  if (t < -eps || t > 1 + eps) return false
  const proj: Vec3 = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t]
  const dx = p[0] - proj[0], dy = p[1] - proj[1], dz = p[2] - proj[2]
  return Math.sqrt(dx * dx + dy * dy + dz * dz) < eps
}

// ─── Centroid ────────────────────────────────────────────────────────────────

/** Compute the centroid (average position) of an array of Vec3 points. */
export function vec3Centroid(points: Vec3[]): Vec3 {
  const n = points.length
  return [
    points.reduce((s, p) => s + p[0], 0) / n,
    points.reduce((s, p) => s + p[1], 0) / n,
    points.reduce((s, p) => s + p[2], 0) / n,
  ]
}

// ─── Axis Helpers ────────────────────────────────────────────────────────────

export const AXIS_X: Vec3 = [1, 0, 0]
export const AXIS_Y: Vec3 = [0, 1, 0]
export const AXIS_Z: Vec3 = [0, 0, 1]
export const AXIS_NEG_X: Vec3 = [-1, 0, 0]
export const AXIS_NEG_Y: Vec3 = [0, -1, 0]
export const AXIS_NEG_Z: Vec3 = [0, 0, -1]

export const COLOR_AXIS_X = 0xff2200
export const COLOR_AXIS_Y = 0x00aa00
export const COLOR_AXIS_Z = 0x0055ff

/**
 * Build SketchUp-style in-plane axes for a plane with the given normal.
 * - Non-vertical plane: xAxis = world X projected into the plane
 *   (falls back to world Z × normal when degenerate).
 * - Vertical plane: xAxis = horizontal direction in the plane (normal × worldUp).
 * In both cases yAxis = normal × xAxis, so xAxis × yAxis = normal — a CCW
 * loop in (xAxis, yAxis) coordinates yields a face normal matching the plane.
 */
export function buildPlaneAxes(normal: Vec3): { xAxis: Vec3; yAxis: Vec3 } {
  const n = vec3Normalize(normal)
  let xAxis: Vec3
  if (Math.abs(n[1]) < 1e-6) {
    // Vertical plane
    xAxis = vec3Normalize(vec3Cross(n, AXIS_Y))
  } else {
    const projected = vec3Sub(AXIS_X, vec3Scale(n, vec3Dot(AXIS_X, n)))
    xAxis = vec3Length(projected) > 1e-6 ? vec3Normalize(projected) : vec3Normalize(vec3Cross(AXIS_Z, n))
  }
  const yAxis = vec3Cross(n, xAxis)
  return { xAxis, yAxis }
}

/**
 * SketchUp-like default texture mapping: planar-project face vertices into
 * the face's plane basis (buildPlaneAxes) and divide by the texture scale
 * (world units per repeat). Returns a flat [u0,v0,u1,v1,...] array.
 */
export function planarFaceUVs(positions: Vec3[], normal: Vec3, scaleU: number, scaleV: number): Float32Array {
  const { xAxis, yAxis } = buildPlaneAxes(normal)
  const uvs = new Float32Array(positions.length * 2)
  for (let i = 0; i < positions.length; i++) {
    const [x, y, z] = positions[i]
    uvs[i * 2] = (x * xAxis[0] + y * xAxis[1] + z * xAxis[2]) / scaleU
    uvs[i * 2 + 1] = (x * yAxis[0] + y * yAxis[1] + z * yAxis[2]) / scaleV
  }
  return uvs
}

export function projectOntoAxis(point: Vec3, axisOrigin: Vec3, axisDir: Vec3): Vec3 {
  const t = vec3Dot(vec3Sub(point, axisOrigin), axisDir)
  return vec3Add(axisOrigin, vec3Scale(axisDir, t))
}

export function snapToGrid(value: number, gridSize: number): number {
  return Math.round(value / gridSize) * gridSize
}

export function snapVec3ToGrid(v: Vec3, gridSize: number): Vec3 {
  return [snapToGrid(v[0], gridSize), snapToGrid(v[1], gridSize), snapToGrid(v[2], gridSize)]
}
