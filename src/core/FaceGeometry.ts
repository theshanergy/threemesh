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
import {
  getFaceVertexPositions,
  getVertexPos,
  type VertexSource,
} from './GeometryModel'
import {
  arePointsCoplanar,
  pointInPlanarPolygon,
  polygonArea,
  triangulate,
  triangulateWithHoles,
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
 * Triangulation of a face including its hole loops. Hole-free faces produce
 * exactly the legacy ear-clip output (positions = outer loop). Throws when an
 * OUTER vertex is missing (same contract as getFaceVertexPositions — callers
 * already guard); broken hole loops degrade to solid.
 */
export function getFaceTriangulation(model: VertexSource, face: Face): FaceTriangulation {
  const outer = getFaceVertexPositions(model, face)
  const { ids, points } = getFaceHoleLoops(model, face)
  if (points.length === 0) {
    return { positions: outer, vertexIds: face.vertices, indices: triangulate(outer) }
  }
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
  /** Id of the host face that gained a hole, or null when no host matched. */
  hostId: string | null
}

/**
 * Island subdivision: if `faceId` is a coplanar loop STRICTLY inside another
 * face — no shared vertices with the host's outer boundary or existing
 * holes, every vertex inside the host's outer loop and outside its holes,
 * and no existing hole inside the island — add the island's outer loop as a
 * hole of that host. The island face itself is kept on top (SketchUp
 * result: island face + host-with-hole, no z-fighting).
 *
 * Nested islands work naturally: a loop inside an existing island face is
 * rejected by the OUTER host (its points fall inside the host's hole) and
 * attaches to the island face instead; when several hosts qualify the
 * smallest-area one wins.
 *
 * Annotated limitations: loops crossing or overlapping an existing hole, or
 * enclosing one, are left alone (no hole added — today's behavior).
 */
export function attachIslandFace(model: SceneModel, faceId: string): AttachIslandResult {
  const face = model.faces[faceId]
  if (!face || face.vertices.length < 3) return { model, hostId: null }
  let facePts: Vec3[]
  try {
    facePts = getFaceVertexPositions(model, face)
  } catch {
    return { model, hostId: null }
  }
  const faceVertexSet = new Set(face.vertices)

  let best: { id: string; area: number } | null = null
  for (const host of Object.values(model.faces)) {
    if (host.id === faceId || host.vertices.length < 3) continue
    let hostPts: Vec3[]
    try {
      hostPts = getFaceVertexPositions(model, host)
    } catch {
      continue
    }

    // No shared vertices with the host boundary or its existing holes — a
    // loop touching the host is the subdivision path, not an island.
    // (Cheap check first: subdivision-created faces bail here.)
    if (host.vertices.some(v => faceVertexSet.has(v))) continue
    const { ids: holeIds, points: holePts } = getFaceHoleLoops(model, host)
    if (holeIds.some(loop => loop.some(v => faceVertexSet.has(v)))) continue

    // Coplanar: the combined point set must lie on one plane.
    if (!arePointsCoplanar([...hostPts, ...facePts])) continue

    const normal = host.normal as Vec3
    // Every island vertex strictly inside the host's outer loop…
    if (!facePts.every(p => pointInPlanarPolygon(p, hostPts, normal))) continue
    // …outside every existing hole (a loop crossing/overlapping a hole is
    // left as today)…
    if (holePts.some(h => facePts.some(p => pointInPlanarPolygon(p, h, normal)))) continue
    // …and not enclosing an existing hole either (hole-in-hole is
    // unrepresentable for the triangulator).
    if (holePts.some(h => h.some(p => pointInPlanarPolygon(p, facePts, normal)))) continue

    const area = polygonArea(hostPts)
    if (!best || area < best.area) best = { id: host.id, area }
  }
  if (!best) return { model, hostId: null }

  const host = model.faces[best.id]
  const holes = [...(host.holes ?? []), [...face.vertices]]
  return {
    model: { ...model, faces: { ...model.faces, [best.id]: { ...host, holes } } },
    hostId: best.id,
  }
}

// ─── Loop Utilities ──────────────────────────────────────────────────────────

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
