/**
 * FaceDetection — automatic face creation when edges form closed planar loops.
 * Called after any edge addition to check if new faces should be created.
 */

import type { SceneModel } from '@/types'
import {
  addEdge,
  addFace,
  findEdge,
  getFacesForVertexPair,
  getVertexPos,
  removeFace,
  splitAllEdgesAtVertex,
} from './GeometryModel'
import { arePointsCoplanar, pointInPlanarPolygon, polygonArea, polygonCentroid } from '@/utils/math3d'
import type { Vec3 } from '@/types'
import { attachIslandFace, resolveLoopPositions } from './FaceGeometry'
import { canonicalCycleKey, findFaceIdByCycle, getVertexEdgesIndex } from './SpatialIndex'

// Re-export: canonicalCycleKey historically lived here (CommitGeometry and
// others import it from FaceDetection); the implementation moved to
// SpatialIndex so GeometryModel's addFace can use it without an import cycle.
export { canonicalCycleKey }

// ─── Main Entry Point ─────────────────────────────────────────────────────────

/**
 * After adding an edge between v1 and v2, detect if any new planar faces
 * should be created. Returns updated model with any new faces.
 */
export function detectFacesAfterEdge(
  model: SceneModel,
  newEdgeV1: string,
  newEdgeV2: string,
): SceneModel {
  let updatedModel = model

  // Find all cycles that contain this new edge
  const cycles = findCyclesContainingEdge(model, newEdgeV1, newEdgeV2)

  // Sort smallest cycles first (prefer smaller faces)
  cycles.sort((a, b) => cycleArea(model, a) - cycleArea(model, b))

  // P4.2: isCycleEnclosed's findEdge is now O(1) (pair map) and
  // cycleAlreadyHasFace goes through the identity-cached face cycle-key map
  // instead of scanning every face per cycle.
  for (const cycle of cycles) {
    const points = cycle.map(id => getVertexPos(updatedModel, id))
    if (!arePointsCoplanar(points)) continue
    if (!isCycleEnclosed(updatedModel, cycle)) continue
    if (findFaceIdByCycle(updatedModel.faces, cycle) !== null) continue
    // P0.4 hole support: a cycle that would partially re-tile a HOLED face
    // (chord-chain across it) is skipped — see cycleBlockedByHoledHost.
    if (cycleBlockedByHoledHost(updatedModel, cycle, points)) continue

    const [newModel] = addFace(updatedModel, cycle)
    updatedModel = newModel
  }

  return updatedModel
}

/**
 * True when the cycle shares at least one vertex with a coplanar face that
 * HAS hole loops and lies inside that face's outer boundary. Such a cycle is
 * a partial re-tiling of the holed face (a chord/chain split): the split
 * path refuses holed faces when a hole would be crossed (splitFaceWithEdge),
 * and creating the covering cycle faces here would stack solid faces over
 * the holes — so those cycles are skipped too. Annotated limitation: the
 * chain-closed region on a holed face stays un-subdivided (loose edges).
 * Island cycles (no shared vertices) are unaffected.
 */
function cycleBlockedByHoledHost(model: SceneModel, cycle: string[], points: Vec3[]): boolean {
  const cycleSet = new Set(cycle)
  const centroid = polygonCentroid(points)
  for (const host of Object.values(model.faces)) {
    if (!host.holes || host.holes.length === 0) continue
    const shares =
      host.vertices.some(v => cycleSet.has(v)) ||
      host.holes.some(loop => loop.some(v => cycleSet.has(v)))
    if (!shares) continue
    const hostPts = resolveLoopPositions(model, host.vertices)
    if (!hostPts) continue
    if (!arePointsCoplanar([...hostPts, ...points])) continue
    if (pointInPlanarPolygon(centroid, hostPts, host.normal as Vec3)) return true
  }
  return false
}

/**
 * Check if a cycle is actually enclosed (all edges exist in the model).
 */
function isCycleEnclosed(model: SceneModel, cycle: string[]): boolean {
  for (let i = 0; i < cycle.length; i++) {
    const a = cycle[i]
    const b = cycle[(i + 1) % cycle.length]
    if (!findEdge(model, a, b)) return false
  }
  return true
}

// ─── Cycle Finding ────────────────────────────────────────────────────────────

/**
 * Global DFS node-expansion budget per detection call (P4.2). Pathological
 * meshes (dense grids with huge cycle spaces) degrade gracefully — the search
 * stops and returns whatever complete cycles it found so far instead of
 * hanging; typical models never come close to the budget.
 */
const CYCLE_SEARCH_BUDGET = 20000

/**
 * Cap on raw cycles collected per search (P4.2). On pathological dense
 * meshes the (pre-existing) exhaustive enumeration would return thousands of
 * coplanar covering cycles and detectFacesAfterEdge would stack a face for
 * each; breadth-first order means the SMALLEST cycles are collected first,
 * so the cap keeps the useful faces and drops the degenerate tail. Normal
 * models produce a handful of cycles and never hit it.
 */
const MAX_CYCLES_PER_SEARCH = 64

/**
 * Find all simple cycles in the edge graph that contain the edge (v1, v2).
 * Uses DFS. Returns cycles as ordered vertex ID arrays.
 *
 * P4.2: the vertex→neighbors adjacency map is built ONCE per call (the old
 * getEdgesForVertex was an O(E) scan per DFS node), and expansion is capped
 * by CYCLE_SEARCH_BUDGET.
 */
function findCyclesContainingEdge(
  model: SceneModel,
  v1: string,
  v2: string,
  maxCycleLen = 32,
): string[][] {
  const cycles: string[][] = []

  // Adjacency from the identity-cached vertex→edge-ids index (edge-dict
  // insertion order, so per-vertex neighbor order matches the legacy
  // getEdgesForVertex filter order exactly). Stale edge ids from a shared
  // branched index resolve to missing records and are skipped.
  const adjacency = getVertexEdgesIndex(model.edges)
  const neighborsOf = (vertexId: string): string[] => {
    const edgeIds = adjacency.get(vertexId)
    if (!edgeIds) return []
    const out: string[] = []
    for (const eid of edgeIds) {
      const e = model.edges[eid]
      if (!e || (e.v1 !== vertexId && e.v2 !== vertexId)) continue // stale
      out.push(e.v1 === vertexId ? e.v2 : e.v1)
    }
    return out
  }

  let budget = CYCLE_SEARCH_BUDGET

  // Breadth-first simple-path enumeration from v2 back to v1 (not
  // re-traversing the (v1,v2) edge). Enumerates the same simple-path set the
  // old recursive DFS did when the budget is not exhausted — the found-cycle
  // SET is identical (order differs, but callers dedupe by canonical key and
  // sort by area, so results are unchanged). Breadth-first matters when the
  // budget IS hit on dense meshes: the shortest cycles (the ones that become
  // faces) are found before the budget burns on deep wandering paths, so
  // degradation keeps small faces working instead of finding nothing.
  // Each queue entry is a simple path [v1, v2, ...]; a found cycle of length
  // N means N vertices total (v1 included).
  const queue: string[][] = [[v1, v2]]
  let head = 0
  while (head < queue.length) {
    if (--budget <= 0 || cycles.length >= MAX_CYCLES_PER_SEARCH) break
    const path = queue[head++]
    if (path.length >= maxCycleLen) continue
    const current = path[path.length - 1]
    // Path-local visited set (simple paths only).
    const visited = new Set(path)

    for (const neighbor of neighborsOf(current)) {
      // Skip back along the new edge (v2→v1 direct return)
      if (neighbor === v1 && current === v2) continue

      // Found a cycle back to v1 — need at least 3 vertices total
      if (neighbor === v1 && path.length >= 3) {
        cycles.push([...path])
        continue
      }

      if (neighbor === v1) continue // too short to form a face
      if (visited.has(neighbor)) continue

      queue.push([...path, neighbor])
    }
  }

  // Deduplicate cycles (same cycle in different rotation/reflection)
  return deduplicateCycles(cycles)
}

function deduplicateCycles(cycles: string[][]): string[][] {
  const seen = new Set<string>()
  const result: string[][] = []

  for (const cycle of cycles) {
    const key = canonicalCycleKey(cycle)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(cycle)
    }
  }

  return result
}


// ─── Face Validation ─────────────────────────────────────────────────────────

function cycleArea(model: SceneModel, cycle: string[]): number {
  const points = cycle.map(id => getVertexPos(model, id))
  return polygonArea(points)
}

// ─── Face Subdivision ────────────────────────────────────────────────────────

/**
 * When a new edge is drawn across an existing face, split the face into two.
 * Returns model with original face removed and two new faces added.
 */
export function splitFaceWithEdge(
  model: SceneModel,
  faceId: string,
  splitV1: string,
  splitV2: string,
): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model

  const verts = face.vertices
  const idx1 = verts.indexOf(splitV1)
  const idx2 = verts.indexOf(splitV2)

  if (idx1 === -1 || idx2 === -1) return model

  // Check that the two vertices are not adjacent in the cycle
  const n = verts.length
  const fwd = (idx2 - idx1 + n) % n
  const bwd = (idx1 - idx2 + n) % n
  if (fwd <= 1 || bwd <= 1) return model

  // Split the vertex loop into two new loops
  let i1 = idx1, i2 = idx2
  if (i1 > i2) [i1, i2] = [i2, i1]

  const loop1 = verts.slice(i1, i2 + 1)
  const loop2 = [...verts.slice(i2), ...verts.slice(0, i1 + 1)]

  // P0.4 hole support: distribute each hole loop to the half that fully
  // contains it. A chord that would CROSS a hole (the hole is not fully
  // inside either half) refuses the whole split and keeps the face intact —
  // splitting the outer loop while a hole straddles the chord would produce
  // solid faces covering the hole (annotated limitation).
  const holes1: string[][] = []
  const holes2: string[][] = []
  if (face.holes && face.holes.length > 0) {
    const pts1 = resolveLoopPositions(model, loop1)
    const pts2 = resolveLoopPositions(model, loop2)
    if (!pts1 || !pts2) return model
    const normal = face.normal as Vec3
    for (const hole of face.holes) {
      const holePts = resolveLoopPositions(model, hole)
      if (!holePts) continue // broken loop — drop it with the split
      if (holePts.every(p => pointInPlanarPolygon(p, pts1, normal))) holes1.push(hole)
      else if (holePts.every(p => pointInPlanarPolygon(p, pts2, normal))) holes2.push(hole)
      else return model // chord crosses the hole — refuse the split
    }
  }

  // Ensure the splitting edge exists in the model
  let updatedModel = model
  if (!findEdge(updatedModel, splitV1, splitV2)) {
    const [m] = addEdge(updatedModel, splitV1, splitV2, { layerId: face.layerId })
    updatedModel = m
  }

  // Remove old face
  const { [faceId]: _, ...faces } = updatedModel.faces
  updatedModel = { ...updatedModel, faces }

  // Add two new faces (each carrying the holes it contains)
  if (loop1.length >= 3) {
    const [m1] = addFace(updatedModel, loop1, { materialId: face.materialId, layerId: face.layerId, holes: holes1 })
    updatedModel = m1
  }
  if (loop2.length >= 3) {
    const [m2] = addFace(updatedModel, loop2, { materialId: face.materialId, layerId: face.layerId, holes: holes2 })
    updatedModel = m2
  }

  return updatedModel
}

// ─── Detect Subdivisions ─────────────────────────────────────────────────────

/**
 * Check if the new edge's endpoints are both on an existing face boundary,
 * meaning the face should be split.
 *
 * Before checking vertex membership in face loops, this function ensures
 * that any face-boundary edge geometrically containing v1 or v2 has been
 * split so the vertex actually appears in the face's vertex list.
 *
 * Handles ALL matching faces (not just the first), since both vertices
 * may appear on multiple coplanar faces.
 */
export function detectFaceSubdivision(
  model: SceneModel,
  v1: string,
  v2: string,
): SceneModel {
  // Ensure every edge that geometrically contains v1 or v2 is split.
  // This is critical when a vertex was placed on a face boundary edge via
  // snapping, but the caller only split the one edge the inference pointed
  // at — or didn't split any edge at all (e.g. the point came from an
  // on-face snap or an intersection).
  let m = splitAllEdgesAtVertex(model, v1)
  m = splitAllEdgesAtVertex(m, v2)

  // Now scan faces for subdivision candidates. P4.2: a SINGLE pass over the
  // snapshot of face ids suffices — the old restart-after-each-split loop was
  // O(F²) for nothing. Both halves produced by splitFaceWithEdge(face, v1, v2)
  // contain v1 and v2 ADJACENT (joined by the new chord edge), so a freshly
  // created face can never be a subdivision candidate for the same (v1, v2)
  // pair; and splitting one face never removes any other, so every surviving
  // pre-existing candidate is still visited exactly once.
  const candidateIds = Object.keys(m.faces)
  for (const faceId of candidateIds) {
    const face = m.faces[faceId]
    if (!face) continue

    const hasV1 = face.vertices.includes(v1)
    const hasV2 = face.vertices.includes(v2)
    if (!hasV1 || !hasV2) continue

    // Check they're not adjacent (that would just be a face edge)
    const idx1 = face.vertices.indexOf(v1)
    const idx2 = face.vertices.indexOf(v2)
    const n = face.vertices.length
    const fwd = (idx2 - idx1 + n) % n
    const bwd = (idx1 - idx2 + n) % n
    if (fwd <= 1 || bwd <= 1) continue

    m = splitFaceWithEdge(m, face.id, v1, v2)
  }

  return m
}

// ─── Combined Face Detection ──────────────────────────────────────────────────

/**
 * Full face detection pass after adding edge (v1, v2).
 * 1. Check for face subdivision (splits existing faces crossed by the new edge)
 * 2. Check for new loop faces (fills closed planar loops)
 * 3. Drop pre-existing faces exactly partitioned by the faces created here
 *    (an open chain — arc/freehand/multi-click line — whose intermediate
 *    vertices are interior to a host face never triggers subdivision; its
 *    closing segment makes cycle detection fill BOTH regions, and without
 *    this cleanup the original full-size host face would survive underneath
 *    and z-fight its own subdivision).
 */
export function runFaceDetection(
  model: SceneModel,
  v1: string,
  v2: string,
): SceneModel {
  // Remember which faces exist before subdivision so we can tell what
  // subdivision added.
  const facesBeforeSplit = new Set(Object.keys(model.faces))
  let m = detectFaceSubdivision(model, v1, v2)

  // Faces created by subdivision — cycle detection should not duplicate them.
  const subdivisionFaceIds = new Set(
    Object.keys(m.faces).filter(id => !facesBeforeSplit.has(id)),
  )

  // Only run cycle detection if subdivision didn’t already create faces
  // covering this edge.  If both v1 and v2 already belong to freshly
  // created subdivision faces sharing the (v1,v2) edge, cycle detection
  // would just re-find the same loops.
  const edgeCoveredBySubdivision = [...subdivisionFaceIds].some(fid => {
    const f = m.faces[fid]
    if (!f) return false
    const verts = f.vertices
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i]
      const b = verts[(i + 1) % verts.length]
      if ((a === v1 && b === v2) || (a === v2 && b === v1)) return true
    }
    return false
  })

  if (!edgeCoveredBySubdivision) {
    m = detectFacesAfterEdge(m, v1, v2)
  }

  // Step 3: remove any pre-existing face that the faces created by THIS
  // pass exactly tile (strict coplanarity/boundary/area conditions — see
  // removePartitionedFaces). Subdivision removes its host itself; this
  // covers the cycle-detection path, where the two region faces of a chord
  // chain are created while the host face survives.
  const newFaceIds = Object.keys(m.faces).filter(id => !facesBeforeSplit.has(id))
  m = removePartitionedFaces(m, facesBeforeSplit, newFaceIds)

  // Step 4 (P0.4 hole support): a surviving new face that is a coplanar
  // ISLAND strictly inside an existing face (no boundary contact) adds its
  // loop as a HOLE of that host — the island face stays on top, the host
  // stops covering the island region (SketchUp behavior, no z-fighting).
  // Runs here so both the closed-loop tools (circle/rect via commitLoop) and
  // open-chain tools that close a loop (arc pairs/lines/freehand via
  // commitChain) get island handling.
  for (const fid of newFaceIds) {
    if (m.faces[fid]) m = attachIslandFace(m, fid).model
  }

  return m
}

/**
 * Remove pre-existing faces that are exactly tiled by newly created faces.
 * This happens when a drawn loop or chain touches a host face's boundary:
 * cycle detection creates both the enclosed region's face and the remainder
 * region, but the original full-size host face survives underneath (visible
 * as z-fighting). Conditions are deliberately strict — coplanarity, boundary
 * coverage, and area equality — so nothing is removed unless the new faces
 * fully replace it.
 */
export function removePartitionedFaces(
  model: SceneModel,
  preExistingIds: Set<string>,
  newFaceIds: string[],
): SceneModel {
  let m = model
  const newFaces = newFaceIds.map(id => m.faces[id]).filter(Boolean)
  // A partition needs at least two pieces (region face + remainder).
  if (newFaces.length < 2) return m

  // P4.2: cheap necessary-condition prefilter — a tiled face's every vertex
  // must appear in some new face, so any face with an unshared vertex is
  // skipped before the per-vertex position/coplanarity work below.
  const allNewVertexSet = new Set(newFaces.flatMap(nf => nf.vertices))

  for (const fid of preExistingIds) {
    const face = m.faces[fid]
    if (!face) continue
    // P0.4 hole support: a HOLED face is never re-tiled — its area math
    // excludes the holes and replacing it with solid tiles would cover them
    // (splitFaceWithEdge handles holed splits; cycle re-tiling is blocked).
    if (face.holes && face.holes.length > 0) continue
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

// ─── Helper: Check Shared Edges ──────────────────────────────────────────────

export function getFaceAdjacentFaces(model: SceneModel, faceId: string): string[] {
  const face = model.faces[faceId]
  if (!face) return []
  const adjacent = new Set<string>()

  for (const loop of [face.vertices, ...(face.holes ?? [])]) {
    for (let i = 0; i < loop.length; i++) {
      const sharedFaces = getFacesForVertexPair(model, loop[i], loop[(i + 1) % loop.length])
      for (const sf of sharedFaces) {
        if (sf.id !== faceId) adjacent.add(sf.id)
      }
    }
  }

  return [...adjacent]
}

