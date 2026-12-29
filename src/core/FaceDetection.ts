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
import {
  arePointsCoplanar, pointInPlanarPolygon, polygonArea, polygonCentroid,
  vec3Cross, vec3Dot, vec3Length, vec3Negate, vec3Normalize, vec3Sub,
} from '@/utils/math3d'
import type { Vec3 } from '@/types'
import { boundariesIntersect, integrateDrawnFace, resolveLoopPositions } from './FaceGeometry'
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

  // A planar edge has at most two immediate regions on each supporting plane.
  const cycles = findCyclesContainingEdge(model, newEdgeV1, newEdgeV2)

  // Sort smallest cycles first (prefer smaller faces)
  cycles.sort((a, b) => cycleArea(model, a) - cycleArea(model, b))

  for (const cycle of cycles) {
    const points = cycle.map(id => getVertexPos(updatedModel, id))
    if (findFaceIdByCycle(updatedModel.faces, cycle) !== null) continue
    // P0.4 hole support: a cycle that would partially re-tile a HOLED face
    // (chord-chain across it) is skipped — see cycleBlockedByHoledHost.
    if (cycleBlockedByHoledHost(updatedModel, cycle, points)) continue

    const [newModel] = addFace(updatedModel, cycle, {
      layerId: findEdge(model, newEdgeV1, newEdgeV2)?.layerId,
    })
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
    if (!pointInPlanarPolygon(centroid, hostPts, host.normal as Vec3)) continue
    // Redrawing a previously erased island refills that exact opening.
    const key = canonicalCycleKey(cycle)
    if (!host.holes.some(h => canonicalCycleKey(h) === key)) return true
  }
  return false
}

// ─── Cycle Finding ────────────────────────────────────────────────────────────

/**
 * Follow the two sides of an edge in each plane incident to it. Walking the
 * next half-edge in angular order traces the adjacent region directly.
 * Enumerating simple graph cycles also finds every union of adjacent regions,
 * stacking larger faces over their subdivisions, and grows exponentially.
 */
function findCyclesContainingEdge(
  model: SceneModel,
  v1: string,
  v2: string,
): string[][] {
  const adjacency = getVertexEdgesIndex(model.edges)
  if ((adjacency.get(v1)?.length ?? 0) < 2 || (adjacency.get(v2)?.length ?? 0) < 2) return []
  if (!findEdge(model, v1, v2)) return []
  const origin = getVertexPos(model, v1)
  const direction = vec3Normalize(vec3Sub(getVertexPos(model, v2), origin))
  const otherEnd = (edgeId: string, id: string) => {
    const e = model.edges[edgeId]
    return e.v1 === id ? e.v2 : e.v1
  }

  // The first non-collinear turn determines a plane. Continue along split
  // straight runs, whose immediate neighbors alone cannot determine one.
  const planes: Vec3[] = []
  const seenPlanes = new Set<string>()
  const straight = new Set([v2])
  for (const id of straight) {
    for (const eid of adjacency.get(id) ?? []) {
      const next = otherEnd(eid, id)
      if (next === v1 || straight.has(next)) continue
      const cross = vec3Cross(direction, vec3Sub(getVertexPos(model, next), origin))
      if (vec3Length(cross) < 1e-10) {
        straight.add(next)
        continue
      }
      const n = vec3Normalize(cross)
      const key = n.map(value => Math.round(value * 1e8))
      if (seenPlanes.has(key.join(','))) continue
      seenPlanes.add(key.join(','))
      seenPlanes.add(key.map(value => -value).join(','))
      planes.push(n)
    }
  }

  // Bound pathological non-manifold fans and malformed coincident edges by
  // work proportional to model size. An ordinary ring needs four neighbor
  // checks per vertex for both walks, regardless of its length.
  let checksLeft = 32 * adjacency.size
  function walk(normal: Vec3): string[] | null {
    const path = [v1, v2]
    const position = new Map([[v1, 0], [v2, 1]])
    let prev = v1
    let current = v2
    while (checksLeft > 0) {
      const p = getVertexPos(model, current)
      const incoming = vec3Sub(p, getVertexPos(model, prev))
      let bestTurn = -Infinity
      let next = prev
      for (const eid of adjacency.get(current) ?? []) {
        if (--checksLeft < 0) return null
        const candidate = otherEnd(eid, current)
        if (candidate === prev || candidate === current) continue
        const q = getVertexPos(model, candidate)
        if (Math.abs(vec3Dot(normal, vec3Sub(q, origin))) > 1e-4) continue
        const outgoing = vec3Sub(q, p)
        const turn = Math.atan2(vec3Dot(normal, vec3Cross(incoming, outgoing)), vec3Dot(incoming, outgoing))
        if (turn > bestTurn) {
          bestTurn = turn
          next = candidate
        }
      }
      if (next === v1) {
        if (path.length < 3) return null
        const points = path.map(id => getVertexPos(model, id))
        // The exterior walk winds backwards. Reject it and zero-area loops.
        let area = 0
        for (let i = 1; i + 1 < points.length; i++) {
          const a = vec3Sub(points[i], origin)
          const b = vec3Sub(points[i + 1], origin)
          area += vec3Dot(normal, vec3Cross(a, b))
        }
        return area > 1e-10 && arePointsCoplanar(points) && !boundariesIntersect(points, normal) ? path : null
      }
      // Loose branches walk out and back. Erase the excursion from the
      // result while keeping the incoming direction for the next turn.
      const existing = position.get(next)
      if (existing === undefined) {
        position.set(next, path.length)
        path.push(next)
      } else {
        while (path.length > existing + 1) position.delete(path.pop()!)
      }
      prev = current
      current = next
    }
    return null
  }

  const cycles: string[][] = []
  for (const n of planes) {
    if (checksLeft <= 0) break
    for (const normal of [n, vec3Negate(n)]) {
      const cycle = walk(normal)
      if (cycle) cycles.push(cycle)
    }
  }
  return cycles
}

/** Can a drawn perimeter be refilled without covering a subdivision? */
export function isFaceBoundary(model: SceneModel, loop: string[]): boolean {
  if (loop.length < 3) return false
  const key = canonicalCycleKey(loop)
  return findCyclesContainingEdge(model, loop[0], loop[1]).some(cycle =>
    canonicalCycleKey(cycle) === key &&
    !cycleBlockedByHoledHost(model, cycle, cycle.map(id => getVertexPos(model, id))),
  )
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
    const [m1] = addFace(updatedModel, loop1, { ...face, holes: holes1 })
    updatedModel = m1
  }
  if (loop2.length >= 3) {
    const [m2] = addFace(updatedModel, loop2, { ...face, holes: holes2 })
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
  return subdivideFaces(splitAllEdgesAtVertex(splitAllEdgesAtVertex(model, v1), v2), v1, v2)
}

function subdivideFaces(model: SceneModel, v1: string, v2: string): SceneModel {
  let m = model
  for (const face of Object.values(model.faces)) {
    if (!face.vertices.includes(v1) || !face.vertices.includes(v2)) continue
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
  const split = splitAllEdgesAtVertex(splitAllEdgesAtVertex(model, v1), v2)
  const adjacency = getVertexEdgesIndex(split.edges)
  // A loose end cannot close a region. During a freehand stroke this skips
  // all face scans until the new segment actually connects to the drawing.
  if ((adjacency.get(v1)?.length ?? 0) < 2 || (adjacency.get(v2)?.length ?? 0) < 2) return split
  let m = subdivideFaces(split, v1, v2)
  if (m === split) m = detectFacesAfterEdge(m, v1, v2)
  if (m === split) return m

  // Step 3: remove any pre-existing face that the faces created by THIS
  // pass exactly tile (strict coplanarity/boundary/area conditions — see
  // removePartitionedFaces). Subdivision removes its host itself; this
  // covers the cycle-detection path, where the two region faces of a chord
  // chain are created while the host face survives.
  const newFaceIds = Object.keys(m.faces).filter(id => !split.faces[id])
  if (newFaceIds.length > 1) m = removePartitionedFaces(m, new Set(Object.keys(split.faces)), newFaceIds)

  // Step 4 (P0.4 hole support): a surviving new face that is a coplanar
  // ISLAND strictly inside an existing face (no boundary contact) adds its
  // loop as a HOLE of that host — the island face stays on top, the host
  // stops covering the island region (SketchUp behavior, no z-fighting).
  // Runs here so both the closed-loop tools (circle/rect via commitLoop) and
  // open-chain tools that close a loop (arc pairs/lines/freehand via
  // commitChain) get island handling.
  for (const fid of newFaceIds) {
    if (m.faces[fid]) m = integrateDrawnFace(m, fid)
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

