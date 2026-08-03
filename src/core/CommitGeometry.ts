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
 *   5. fallback addFace when detection produced no face for the loop
 *      (e.g. every loop edge already existed), so a closed loop always
 *      yields a face
 *   6. cleanup — remove a pre-existing face that the newly created faces
 *      exactly partition, avoiding a stale full-size face stacked under
 *      its own subdivision
 */

import type { SceneModel, Vec3 } from '@/types'
import {
  addEdge,
  addFace,
  findEdge,
  getOrCreateVerticesBatch,
  getVertexPos,
  removeFace,
  splitAllEdgesAtVertex,
} from './GeometryModel'
import { runFaceDetection } from './FaceDetection'
import { findFaceIdByCycle } from './SpatialIndex'
import { arePointsCoplanar, polygonArea } from '@/utils/math3d'

export interface CommitLoopOptions {
  /** Soft flag applied to newly created loop edges (circle/polygon segments). */
  soft?: boolean
  /** Smooth flag applied to newly created loop edges. */
  smooth?: boolean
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
  const vertexIds: string[] = []
  for (const vid of allIds) {
    if (vertexIds[vertexIds.length - 1] !== vid) vertexIds.push(vid)
  }
  while (vertexIds.length > 1 && vertexIds[0] === vertexIds[vertexIds.length - 1]) {
    vertexIds.pop()
  }

  const facesBefore = new Set(Object.keys(m.faces))

  // 2. Split every existing edge that geometrically passes through one of
  // the loop vertices, so the loop connects into surrounding topology.
  for (const vid of vertexIds) {
    m = splitAllEdgesAtVertex(m, vid)
  }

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
      layerId: opts.layerId,
    })
    m = nm
    edgeIds.push(eid)
    m = runFaceDetection(m, a, b)
  }

  // Surviving faces created by this commit (subdivision may have replaced
  // intermediate ones, so diff against the final face set).
  let newFaceIds = Object.keys(m.faces).filter(id => !facesBefore.has(id))

  // 5. Guarantee a face for the closed loop. Face detection covers the
  // normal cases; the fallback handles loops made entirely of pre-existing
  // edges (no detection ran) or detection bailing out.
  let loopFaceId = findFaceForCycle(m, vertexIds)
  if (!loopFaceId && vertexIds.length >= 3) {
    const [nm, fid] = addFace(m, vertexIds, { layerId: opts.layerId })
    m = nm
    loopFaceId = fid
    newFaceIds.push(fid)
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
  /** False when the point list collapsed below two distinct vertices. */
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
  const vertexIds: string[] = []
  for (const vid of allIds) {
    if (vertexIds[vertexIds.length - 1] !== vid) vertexIds.push(vid)
  }
  if (vertexIds.length < 2) return { model, vertexIds, changed: false }

  // Split any existing edge passing through a chain vertex.
  for (const vid of vertexIds) {
    m = splitAllEdgesAtVertex(m, vid)
  }

  // Add each segment; run face detection on newly created edges only.
  for (let i = 0; i < vertexIds.length - 1; i++) {
    const a = vertexIds[i]
    const b = vertexIds[i + 1]
    if (a === b || findEdge(m, a, b)) continue
    const [nm] = addEdge(m, a, b, {
      soft: opts.soft ?? false,
      smooth: opts.smooth ?? false,
      layerId: opts.layerId,
    })
    m = nm
    m = runFaceDetection(m, a, b)
  }

  return { model: m, vertexIds, changed: true }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Find a face whose vertex cycle exactly matches the given cycle.
 *  P4.2: O(1) amortized via the identity-cached face cycle-key map. */
function findFaceForCycle(model: SceneModel, cycle: string[]): string | null {
  return findFaceIdByCycle(model.faces, cycle)
}

/**
 * Remove pre-existing faces that are exactly tiled by the faces created in
 * this commit. This happens when a loop touches a host face's boundary:
 * cycle detection creates both the loop's face and the remainder region,
 * but the original full-size host face survives underneath. Conditions are
 * deliberately strict — coplanarity, boundary coverage, and area equality —
 * so nothing is removed unless the new faces fully replace it.
 */
function removePartitionedFaces(
  model: SceneModel,
  preExistingIds: Set<string>,
  newFaceIds: string[],
): SceneModel {
  let m = model
  const newFaces = newFaceIds.map(id => m.faces[id]).filter(Boolean)
  // A partition needs at least two pieces (loop face + remainder).
  if (newFaces.length < 2) return m

  // P4.2: cheap necessary-condition prefilter — a tiled face's every vertex
  // must appear in some new face, so any face with an unshared vertex is
  // skipped before the per-vertex position/coplanarity work below.
  const allNewVertexSet = new Set(newFaces.flatMap(nf => nf.vertices))

  for (const fid of preExistingIds) {
    const face = m.faces[fid]
    if (!face) continue
    if (!face.vertices.every(v => allNewVertexSet.has(v))) continue

    const facePoints = face.vertices.map(id => getVertexPos(m, id))

    // Only new faces coplanar with this face can tile it.
    const coplanarNew = newFaces.filter(nf =>
      arePointsCoplanar([...facePoints, ...nf.vertices.map(id => getVertexPos(m, id))]),
    )
    if (coplanarNew.length < 2) continue

    // The new faces must reach the old boundary everywhere: every vertex
    // of the old face appears in one of the new faces.
    const newVertexSet = new Set(coplanarNew.flatMap(nf => nf.vertices))
    if (!face.vertices.every(v => newVertexSet.has(v))) continue

    // The new faces must exactly tile the old area.
    const faceArea = polygonArea(facePoints)
    const sumArea = coplanarNew.reduce(
      (sum, nf) => sum + polygonArea(nf.vertices.map(id => getVertexPos(m, id))),
      0,
    )
    if (Math.abs(sumArea - faceArea) > Math.max(1e-6, faceArea * 1e-4)) continue

    m = removeFace(m, fid)
  }

  return m
}
