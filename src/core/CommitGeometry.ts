/**
 * CommitGeometry — shared commit path for draw tools that produce a closed
 * loop of edges (Rectangle, Circle, Polygon).
 *
 * Mirrors LineTool's per-segment integration steps so shapes merge with
 * existing geometry instead of stacking disconnected duplicates on top:
 *   1. getOrCreateVertex for every loop point
 *   2. splitAllEdgesAtVertex so existing edges passing through the new
 *      points get split (and their faces updated)
 *   3. addEdge per loop segment, deduped against existing edges
 *   4. runFaceDetection per newly created edge — subdivides any existing
 *      face the segment chords across, and fills the loop's own face when
 *      the last segment closes it
 *   5. refill a pre-existing perimeter only if it bounds a single region
 *   6. cleanup — remove a pre-existing face that the newly created faces
 *      exactly partition, avoiding a stale full-size face stacked under
 *      its own subdivision
 */

import type { SceneModel, Vec3 } from '@/types'
import {
  addEdge,
  addFace,
  appendGeometry,
  findEdge,
  getOrCreateVerticesBatch,
  getVertexPos,
  splitAllEdgesAtVertex,
} from './GeometryModel'
import { isFaceBoundary, removePartitionedFaces, runFaceDetection } from './FaceDetection'
import { boundariesIntersect, integrateDrawnFace } from './FaceGeometry'
import { findFaceIdByCycle, getVertexEdgesIndex, getVertexGrid, isSpatialIndexingEnabled } from './SpatialIndex'
import { arePointsCoplanar, isPointOnSegment, planeFromPoints, vec3Dot, vec3Sub } from '@/utils/math3d'

export interface CommitLoopOptions {
  /** Soft flag applied to newly created loop edges (circle/polygon segments). */
  soft?: boolean
  /** Smooth flag applied to newly created loop edges. */
  smooth?: boolean
  /** Curve flag (arc/circle/polygon perimeter segments) — visible edges
   *  that extrusion treats as curve-like (see Edge.curve). */
  curve?: boolean
  /** Layer for new entities. Defaults to the model's active layer. */
  layerId?: string
}

export interface CommitLoopResult {
  model: SceneModel
  /** Loop vertex ids in order (consecutive duplicates collapsed). */
  vertexIds: string[]
  /** Ids of the loop's edges (newly created or matched pre-existing). */
  edgeIds: string[]
  /** All faces created by this commit, including subdivision results. */
  newFaceIds: string[]
  /** The face whose boundary exactly matches the drawn loop, if any. */
  loopFaceId: string | null
}

/**
 * Commit a closed loop of points into the model, integrating with any
 * existing geometry (edge splitting, face subdivision, loop face creation).
 */
export function commitLoop(
  model: SceneModel,
  points: Vec3[],
  opts: CommitLoopOptions = {},
): CommitLoopResult {
  let m = model

  // 1. Create/find a vertex per point, collapsing consecutive duplicates
  // (getOrCreateVertex may merge nearly-coincident points). P4.2: batched —
  // one vertices-dict copy for the whole loop.
  const [mv, allIds] = getOrCreateVerticesBatch(m, points)
  m = mv
  let vertexIds: string[] = []
  for (const vid of allIds) {
    if (vertexIds[vertexIds.length - 1] !== vid) vertexIds.push(vid)
  }
  while (vertexIds.length > 1 && vertexIds[0] === vertexIds[vertexIds.length - 1]) {
    vertexIds.pop()
  }

  // 2. Split every existing edge that geometrically passes through one of
  // the loop vertices, so the loop connects into surrounding topology.
  for (const vid of vertexIds) {
    m = splitAllEdgesAtVertex(m, vid)
  }
  const detached = appendDetachedContour(model, m, vertexIds, true, opts)
  if (detached) return detached
  vertexIds = includeBoundarySplits(m, vertexIds, true)
  const facesBefore = new Set(Object.keys(m.faces))

  // 3 + 4. Add loop edges; run face detection for each newly created edge.
  // Pre-existing edges are reused as-is and skipped for detection — their
  // cycles/faces were already resolved when they were first drawn, and
  // re-running detection on them could re-fill merged outer cycles.
  const edgeIds: string[] = []
  for (let i = 0; i < vertexIds.length; i++) {
    const a = vertexIds[i]
    const b = vertexIds[(i + 1) % vertexIds.length]
    if (a === b) continue

    const existing = findEdge(m, a, b)
    if (existing) {
      edgeIds.push(existing.id)
      continue
    }

    const [nm, eid] = addEdge(m, a, b, {
      soft: opts.soft ?? false,
      smooth: opts.smooth ?? false,
      curve: opts.curve ?? false,
      layerId: opts.layerId,
    })
    m = nm
    edgeIds.push(eid)
    m = runFaceDetection(m, a, b)
  }

  // Surviving faces created by this commit (subdivision may have replaced
  // intermediate ones, so diff against the final face set).
  let newFaceIds = Object.keys(m.faces).filter(id => !facesBefore.has(id))

  // 5. All edges may have existed already (no detection ran). Redrawing a
  // divided perimeter must never stack a second face across the pieces.
  let loopFaceId = findFaceForCycle(m, vertexIds)
  if (!loopFaceId && isFaceBoundary(m, vertexIds)) {
    const [nm, fid] = addFace(m, vertexIds, { layerId: opts.layerId })
    m = nm
    loopFaceId = fid
    newFaceIds.push(fid)
    // P0.4 hole support: the fallback face may be an island redrawn over
    // pre-existing edges (face detection never ran) — attach it as a hole
    // of its coplanar host. No-op when the host already carries the loop
    // (shared vertices reject the attach).
    m = integrateDrawnFace(m, fid)
    if (!m.faces[fid]) loopFaceId = null
  }

  // 6. Drop pre-existing faces that the new faces exactly partition.
  m = removePartitionedFaces(m, facesBefore, newFaceIds)
  newFaceIds = newFaceIds.filter(id => m.faces[id])

  return { model: m, vertexIds, edgeIds, newFaceIds, loopFaceId }
}

export interface CommitChainResult {
  model: SceneModel
  /** Chain vertex ids in order (consecutive duplicates collapsed). */
  vertexIds: string[]
  /** False when the chain collapsed or all its edges already existed. */
  changed: boolean
}

/**
 * Commit an OPEN chain of points (polyline) into the model, LineTool-style:
 * per-point vertex creation/welding, edge splitting at every new vertex,
 * per-segment edge dedupe, and face detection per newly created segment so
 * a chain that closes a region fills it with a face. A chain whose last
 * point welds onto its first vertex forms a closed loop naturally.
 * Shared by Arc, center-based Arc and Freehand.
 */
export function commitChain(
  model: SceneModel,
  points: Vec3[],
  opts: CommitLoopOptions = {},
): CommitChainResult {
  let m = model

  // Create/find vertices, collapsing consecutive duplicates (P4.2: batched).
  const [mv, allIds] = getOrCreateVerticesBatch(m, points)
  m = mv
  let vertexIds: string[] = []
  for (const vid of allIds) {
    if (vertexIds[vertexIds.length - 1] !== vid) vertexIds.push(vid)
  }
  if (vertexIds.length < 2) return { model, vertexIds, changed: false }

  // Split any existing edge passing through a chain vertex.
  for (const vid of vertexIds) {
    m = splitAllEdgesAtVertex(m, vid)
  }
  const detached = appendDetachedContour(model, m, vertexIds, false, opts)
  if (detached) return { model: detached.model, vertexIds, changed: true }
  vertexIds = includeBoundarySplits(m, vertexIds, false)

  // Add each segment; run face detection on newly created edges only.
  for (let i = 0; i < vertexIds.length - 1; i++) {
    const a = vertexIds[i]
    const b = vertexIds[i + 1]
    if (a === b || findEdge(m, a, b)) continue
    const [nm] = addEdge(m, a, b, {
      soft: opts.soft ?? false,
      smooth: opts.smooth ?? false,
      curve: opts.curve ?? false,
      layerId: opts.layerId,
    })
    m = nm
    m = runFaceDetection(m, a, b)
  }

  return { model: m, vertexIds, changed: m !== model }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * With all-new vertices, no edge splits and a simple planar path, no
 * intermediate segment can close a region. Append the whole stroke once.
 * An open stroke may close back onto its own first point. Any contact with
 * existing topology takes the ordinary segment-by-segment path.
 */
function appendDetachedContour(
  original: SceneModel, model: SceneModel, ids: string[], closed: boolean, opts: CommitLoopOptions,
): CommitLoopResult | null {
  if (ids.length < 3 || model.edges !== original.edges || ids.some(id => original.vertices[id])) return null
  const repeatsFirst = !closed && ids[0] === ids[ids.length - 1]
  const loop = repeatsFirst ? ids.slice(0, -1) : ids
  if (new Set(loop).size !== loop.length) return null
  const points = loop.map(id => getVertexPos(model, id))
  const plane = planeFromPoints(points)
  if (!plane || !arePointsCoplanar(points) || boundariesIntersect(points, plane.normal)) return null

  const edgeIds: string[] = []
  const newFaceIds: string[] = []
  const next = appendGeometry(model, add => {
    const edgeCount = closed ? ids.length : ids.length - 1
    for (let i = 0; i < edgeCount; i++) {
      edgeIds.push(add.edge(ids[i], ids[(i + 1) % ids.length], opts))
    }
    if (closed || repeatsFirst) newFaceIds.push(add.face(loop, { layerId: opts.layerId }))
  })
  const result = newFaceIds.length ? integrateDrawnFace(next, newFaceIds[0]) : next
  if (newFaceIds.length && !result.faces[newFaceIds[0]]) newFaceIds.pop()
  return { model: result, vertexIds: ids, edgeIds, newFaceIds, loopFaceId: newFaceIds[0] ?? null }
}

/**
 * Reuse a subdivided boundary when redrawing a segment between two existing
 * junctions. A single spanning edge would overlap the shorter pieces and
 * leave a second route around the same face.
 */
function includeBoundarySplits(model: SceneModel, ids: string[], closed: boolean): string[] {
  const adjacency = getVertexEdgesIndex(model.edges)
  if (!adjacency.size) return ids
  const result: string[] = []
  for (let i = 0; i < ids.length; i++) {
    const a = ids[i]
    result.push(a)
    if (!closed && i + 1 === ids.length) break
    const b = ids[(i + 1) % ids.length]
    if (!adjacency.has(a) || !adjacency.has(b) || findEdge(model, a, b)) continue
    const p = getVertexPos(model, a)
    const q = getVertexPos(model, b)
    const delta = vec3Sub(q, p)
    const lengthSq = vec3Dot(delta, delta)
    const eps = 1e-4
    const candidates = isSpatialIndexingEnabled()
      ? getVertexGrid(model.vertices).queryBox(
          Math.min(p[0], q[0]) - eps, Math.min(p[1], q[1]) - eps, Math.min(p[2], q[2]) - eps,
          Math.max(p[0], q[0]) + eps, Math.max(p[1], q[1]) + eps, Math.max(p[2], q[2]) + eps,
        )
      : Object.values(model.vertices)
    const splits: { id: string; along: number }[] = []
    for (const { id, x, y, z } of candidates) {
      if (id === a || id === b || !adjacency.has(id)) continue
      const along = vec3Dot(delta, vec3Sub([x,y,z], p))
      if (along > 0 && along < lengthSq && isPointOnSegment([x,y,z], p, q, eps)) splits.push({ id, along })
    }
    for (const split of splits.sort((l, r) => l.along - r.along)) result.push(split.id)
  }
  return result
}

/** Find a face whose vertex cycle exactly matches the given cycle. */
function findFaceForCycle(model: SceneModel, cycle: string[]): string | null {
  return findFaceIdByCycle(model.faces, cycle)
}
