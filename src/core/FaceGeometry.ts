/**
 * FaceGeometry — shared helpers for faces with HOLE loops (P0.4 island
 * support). A closed shape drawn fully inside an existing face (an "island")
 * becomes its own face while the host face records the loop in
 * `Face.holes`, so the host's triangulation excludes the island region
 * (SketchUp behavior — no z-fighting, click-through inside erased islands).
 *
 * Everything that turns a Face into triangles (renderer, exporters, CSG) or
 * measures its area goes through these helpers so hole handling lives in one
 * place.
 */

import type { Face, SceneModel, Vec3 } from '@/types'
import { Box3, Vector3 } from 'three'
import { BoundsTree } from './BoundsTree'
import { canonicalCycleKey } from './SpatialIndex'
import {
  getFaceVertexPositions,
  getVertexPos,
  removeFace,
  type VertexSource,
} from './GeometryModel'
import {
  arePointsCoplanar,
  buildPlaneAxes,
  pointInPlanarPolygon,
  polygonArea,
  triangulate,
  triangulateWithHoles,
  vec3Dot,
  vec3Sub,
} from '@/utils/math3d'

// ─── Hole Loop Resolution ────────────────────────────────────────────────────

export interface FaceHoleLoops {
  /** Hole loops (vertex ids) that resolved fully — parallel to `points`. */
  ids: string[][]
  /** Resolved positions per surviving hole loop. */
  points: Vec3[][]
}

/**
 * Resolve a face's hole loops to positions. Loops with fewer than 3 ids or
 * any missing vertex are skipped (tolerant — a broken hole renders solid
 * rather than crashing; removal paths prune broken loops eagerly anyway).
 */
export function getFaceHoleLoops(model: VertexSource, face: Face): FaceHoleLoops {
  const holes = face.holes
  if (!holes || holes.length === 0) return { ids: [], points: [] }
  const ids: string[][] = []
  const points: Vec3[][] = []
  for (const loop of holes) {
    if (loop.length < 3) continue
    const pts: Vec3[] = []
    let ok = true
    for (const vid of loop) {
      const v = model.vertices[vid]
      if (!v) {
        ok = false
        break
      }
      pts.push([v.x, v.y, v.z])
    }
    if (!ok) continue
    ids.push(loop)
    points.push(pts)
  }
  return { ids, points }
}

// ─── Triangulation ───────────────────────────────────────────────────────────

export interface FaceTriangulation {
  /** Outer-loop positions followed by each valid hole loop's positions. */
  positions: Vec3[]
  /** Vertex ids parallel to `positions`. */
  vertexIds: string[]
  /** Triangle indices into `positions`. */
  indices: number[]
}

/**
 * Resolve the outer loop once. Only faces with cutouts need additional
 * position and id buffers. Missing outer vertices throw as in
 * getFaceVertexPositions while unresolved hole loops are skipped.
 */
export function getFaceTriangulation(model: VertexSource, face: Face): FaceTriangulation {
  const outer = getFaceVertexPositions(model, face)
  if (!face.holes?.length) {
    return { positions: outer, vertexIds: face.vertices, indices: triangulate(outer) }
  }
  const { ids, points } = getFaceHoleLoops(model, face)
  return {
    positions: [...outer, ...points.flat()],
    vertexIds: [...face.vertices, ...ids.flat()],
    indices: triangulateWithHoles(outer, points, face.normal as Vec3),
  }
}

// ─── Area ────────────────────────────────────────────────────────────────────

/** Face area = outer loop area minus hole loop areas (SketchUp parity). */
export function getFaceArea(model: VertexSource, face: Face): number {
  const outer = polygonArea(getFaceVertexPositions(model, face))
  const { points } = getFaceHoleLoops(model, face)
  return Math.max(0, points.reduce((area, hole) => area - polygonArea(hole), outer))
}

// ─── Island Subdivision ──────────────────────────────────────────────────────

export interface AttachIslandResult {
  model: SceneModel
  /** Id of the face that gained a hole, or null when no host matched. */
  hostId: string | null
  /** A newly drawn loop crossing existing geometry must stay as linework. */
  blocked?: boolean
}

interface Perimeter {
  faceId?: string
  ids: string[]
  points: Vec3[]
}

/**
 * Insert an island into the smallest containing face. A newly drawn loop
 * can itself enclose older islands or empty openings. Transfer those holes
 * from the host, so nested loops work in any drawing order.
 */
export function attachIslandFace(model: SceneModel, faceId: string): AttachIslandResult {
  const face = model.faces[faceId]
  const unchanged = { model, hostId: null }
  const blocked = { ...unchanged, blocked: true }
  const points = face && resolveLoopPositions(model, face.vertices)
  if (!points || points.length < 3) return unchanged
  const vertices = new Set(face.vertices)
  const enclosed: Perimeter[] = []
  let best: { host: Face; area: number; keep: string[][]; transfer: Perimeter[] } | null = null
  for (const host of overlappingFaces(model, points)) {
    if (host.id === faceId || host.vertices.length < 3) continue
    // A shared vertex belongs to a perimeter subdivision or a redrawn hole.
    if (host.vertices.some(id => vertices.has(id)) ||
        host.holes?.some(loop => loop.some(id => vertices.has(id)))) continue
    const boundary = resolveLoopPositions(model, host.vertices)
    if (!boundary || !arePointsCoplanar([...boundary, ...points])) continue

    const relation = loopRelation(points, boundary, face.normal)
    if (relation === 'contact') return blocked
    if (relation === 'disjoint') continue
    if (relation === 'contains') {
      enclosed.push({ faceId: host.id, ids: host.vertices, points: boundary })
      continue
    }

    let inHole = false
    const keep: string[][] = []
    const transfer: Perimeter[] = []
    for (const ids of host.holes ?? []) {
      const hole = resolveLoopPositions(model, ids)
      if (!hole) return blocked
      const location = loopRelation(hole, points, face.normal)
      if (location === 'contact') return blocked
      if (location === 'contains') {
        inHole = true
        break
      }
      if (location === 'inside') transfer.push({ ids, points: hole })
      else keep.push(ids)
    }
    if (inHole) continue
    const area = polygonArea(boundary)
    if (!best || area < best.area) best = { host, area, keep, transfer }
  }
  if (!best && !enclosed.length) return unchanged

  // Outside any host, the new perimeter can surround a whole stack of
  // nested islands. Only its immediate children become holes.
  const incoming = best?.transfer ?? enclosed.sort((a, b) => polygonArea(b.points) - polygonArea(a.points))
  const holes = getFaceHoleLoops(model, face)
  const previous = holes.ids.length
  const accepted = new Map<string, number>()
  for (const ring of incoming) {
    let covered = false
    // Existing host holes are disjoint by construction. For independent
    // islands, only check earlier perimeters whose boxes can overlap.
    const candidates = Array.from({ length: previous }, (_, i) => i)
    if (accepted.size) {
      for (const other of overlappingFaces(model, ring.points)) {
        const index = accepted.get(other.id)
        if (index !== undefined) candidates.push(index)
      }
    }
    for (const i of candidates) {
      const relation = loopRelation(ring.points, holes.points[i], face.normal)
      if (relation === 'inside' ||
          (relation === 'contact' && canonicalCycleKey(ring.ids) === canonicalCycleKey(holes.ids[i]))) {
        covered = true
        break
      }
      if (relation !== 'disjoint') return blocked
    }
    if (!covered) {
      if (ring.faceId) accepted.set(ring.faceId, holes.ids.length)
      holes.ids.push(ring.ids)
      holes.points.push(ring.points)
    }
  }
  if (!best && previous === holes.ids.length) return unchanged

  const faces = { ...model.faces }
  if (previous < holes.ids.length) faces[faceId] = { ...face, holes: holes.ids }
  if (best) faces[best.host.id] = { ...best.host, holes: [...best.keep, [...face.vertices]] }
  return { model: { ...model, faces }, hostId: best?.host.id ?? faceId }
}

/** Existing faces are never deleted by a failed imprint. For a newly drawn
 * contour, retain just the edges when filling would create overlapping faces. */
export function integrateDrawnFace(model: SceneModel, faceId: string): SceneModel {
  const result = attachIslandFace(model, faceId)
  return result.blocked ? removeFace(model, faceId) : result.model
}

// ─── Loop Utilities ──────────────────────────────────────────────────────────

const perimeterTrees = new WeakMap<SceneModel['faces'], {
  vertices: SceneModel['vertices']
  tree: BoundsTree<Face>
}>()

/**
 * A conservative shortlist for planar edits. Unlike a screen pick this must
 * include every face in the edit context, even hidden or locked neighbors.
 */
export function overlappingFaces(model: SceneModel, points: Vec3[]): Face[] {
  const { vertices, faces } = model
  let cached = perimeterTrees.get(faces)
  if (!cached || cached.vertices !== vertices) {
    const items = Object.values(faces)
    if (items.length <= 1) return items
    const source = { vertices }
    const tree = new BoundsTree<Face>(items, face => {
      const loop = resolveLoopPositions(source, face.vertices)
      return loop?.length ? loop : [[0, 0, 0]]
    })
    cached = { vertices, tree }
    perimeterTrees.set(faces, cached)
  }
  const box = new Box3(), temp = new Vector3()
  for (const p of points) box.expandByPoint(temp.set(...p))
  box.expandByScalar(1e-4)
  const candidates = cached.tree.query(candidate => candidate.intersectsBox(box))
  const bounds = new Box3()
  return candidates.filter(face => {
    bounds.makeEmpty()
    for (const id of face.vertices) {
      const v = vertices[id]
      if (v) bounds.expandByPoint(temp.set(v.x, v.y, v.z))
    }
    return bounds.intersectsBox(box)
  })
}

/**
 * Test one perimeter for self-intersection, or two for contact. Project into
 * the face plane, sort by left extent and only compare overlapping boxes.
 * Touching counts as intersection, except for adjacent edges of one loop.
 */
export function boundariesIntersect(a: Vec3[], normal: Vec3, b?: Vec3[]): boolean {
  if (a.length < 3 || (b && (a === b || b.length < 3))) return true
  const { xAxis, yAxis } = buildPlaneAxes(normal)
  const epsilon = 1e-8
  const segments = (points: Vec3[]) => {
    const projected = points.map(p => {
      const offset = vec3Sub(p, a[0])
      return { x: vec3Dot(offset, xAxis), y: vec3Dot(offset, yAxis) }
    })
    return projected.map((p, i) => {
      const q = projected[(i + 1) % projected.length]
      const dx = q.x - p.x, dy = q.y - p.y
      return {
        p, q, dx, dy, points,
        minX: Math.min(p.x, q.x), maxX: Math.max(p.x, q.x),
        minY: Math.min(p.y, q.y), maxY: Math.max(p.y, q.y),
        tolerance: epsilon * Math.hypot(dx, dy),
      }
    })
  }
  const edges = segments(a)
  if (b) for (const edge of segments(b)) edges.push(edge)
  edges.sort((l, r) => l.minX - r.minX)
  type Segment = typeof edges[number]
  const separated = (e: Segment, f: Segment): boolean => {
    const u = e.dx * (f.p.y - e.p.y) - e.dy * (f.p.x - e.p.x)
    const v = e.dx * (f.q.y - e.p.y) - e.dy * (f.q.x - e.p.x)
    return (u > e.tolerance && v > e.tolerance) || (u < -e.tolerance && v < -e.tolerance)
  }
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]
    if (e.tolerance <= epsilon * epsilon) return true
    for (let j = i + 1; j < edges.length; j++) {
      const f = edges[j]
      if (f.minX > e.maxX + epsilon) break
      if (e.minY > f.maxY + epsilon || f.minY > e.maxY + epsilon) continue
      if (b && e.points === f.points) continue
      if (e.p === f.q || e.q === f.p) {
        // Adjacent segments may continue in a straight line but not fold back.
        if (e.dx * f.dx + e.dy * f.dy < 0 && Math.abs(e.dx * f.dy - e.dy * f.dx) <= e.tolerance) return true
        continue
      }
      if (!separated(e, f) && !separated(f, e)) return true
    }
  }
  return false
}

/** Classification of two simple coplanar loops, from the first loop's perspective. */
export function loopRelation(a: Vec3[], b: Vec3[], normal: Vec3): 'inside' | 'contains' | 'disjoint' | 'contact' {
  if (boundariesIntersect(a, normal, b)) return 'contact'
  if (pointInPlanarPolygon(a[0], b, normal)) return 'inside'
  if (pointInPlanarPolygon(b[0], a, normal)) return 'contains'
  return 'disjoint'
}

/**
 * True when every vertex of `loopIds` resolves and lies strictly inside the
 * planar polygon `boundary` (parity test in the plane of `normal`).
 */
export function loopInsidePolygon(
  model: VertexSource,
  loopIds: string[],
  boundary: Vec3[],
  normal: Vec3,
): boolean {
  for (const vid of loopIds) {
    const v = model.vertices[vid]
    if (!v) return false
    if (!pointInPlanarPolygon([v.x, v.y, v.z], boundary, normal)) return false
  }
  return true
}

/** Resolve a loop of vertex ids to positions, or null when any is missing. */
export function resolveLoopPositions(model: VertexSource, loopIds: string[]): Vec3[] | null {
  const pts: Vec3[] = []
  for (const vid of loopIds) {
    const v = model.vertices[vid]
    if (!v) return null
    pts.push(getVertexPos(model, vid))
  }
  return pts
}
