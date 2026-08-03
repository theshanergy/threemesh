import * as THREE from 'three'
import type { Vec3 } from '@/types'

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
  const plane = planeFromPoints(points.slice(0, 3))
  if (!plane) return false
  return points.every(p => Math.abs(pointToPlaneDistance(p, plane)) < eps)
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

export function rayFromCamera(
  ndcX: number,
  ndcY: number,
  camera: THREE.Camera,
): Ray {
  const origin = new THREE.Vector3()
  const direction = new THREE.Vector3()
  const vec = new THREE.Vector3(ndcX, ndcY, 0.5)
  vec.unproject(camera)
  if (camera instanceof THREE.PerspectiveCamera) {
    origin.setFromMatrixPosition(camera.matrixWorld)
    direction.subVectors(vec, origin).normalize()
  } else {
    origin.copy(vec)
    direction.set(0, 0, -1).transformDirection(camera.matrixWorld)
  }
  return { origin: fromThree(origin), direction: fromThree(direction) }
}

export function screenToNDC(x: number, y: number, width: number, height: number): [number, number] {
  return [(x / width) * 2 - 1, -(y / height) * 2 + 1]
}

// ─── Polygon Operations ──────────────────────────────────────────────────────

export function polygonArea(points: Vec3[]): number {
  if (points.length < 3) return 0
  let area = 0
  const n = points.length
  for (let i = 0; i < n; i++) {
    const a = points[i]
    const b = points[(i + 1) % n]
    area += a[0] * b[1] - b[0] * a[1]
    area += a[1] * b[2] - b[1] * a[2]
    area += a[2] * b[0] - b[2] * a[0]
  }
  return Math.abs(area) / 2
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

export function midpoint(a: Vec3, b: Vec3): Vec3 {
  return vec3Lerp(a, b, 0.5)
}

export function formatLength(value: number, unit = 'in'): string {
  if (unit === 'in') {
    if (Math.abs(value) < 0.001) return `0"`
    const feet = Math.floor(Math.abs(value) / 12)
    const inches = Math.abs(value) % 12
    const sign = value < 0 ? '-' : ''
    if (feet > 0) {
      return inches === 0 ? `${sign}${feet}'` : `${sign}${feet}' ${inches.toFixed(3)}"`
    }
    return `${sign}${inches.toFixed(3)}"`
  }
  if (unit === 'mm') return `${(value * 25.4).toFixed(1)}mm`
  if (unit === 'm') return `${(value * 0.0254).toFixed(3)}m`
  return `${value.toFixed(3)}${unit}`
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
