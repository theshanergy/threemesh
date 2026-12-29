/**
 * FaceDetection — automatic face creation when edges form closed planar loops.
 * Called after any edge addition to check if new faces should be created.
 */

import type { Face, SceneModel, Vec3 } from '@/types'
import {
  addFace,
  appendGeometry,
  findEdge,
  getFacesForVertexPair,
  getVertexPos,
  removeFace,
  splitAllEdgesAtVertex,
} from './GeometryModel'
import {
  arePointsCoplanar, pointInPlanarPolygon, polygonArea, polygonCentroid, polygonNormal,
  vec3Cross, vec3Dot, vec3Length, vec3Negate, vec3Normalize, vec3Sub,
} from '@/utils/math3d'
import { boundariesIntersect, integrateDrawnFace, loopRelation, overlappingFaces, resolveLoopPositions } from './FaceGeometry'
import { canonicalCycleKey, edgePairKey, findFaceIdByCycle, getVertexEdgesIndex } from './SpatialIndex'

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
  const cycles: string[][] = []
  regions: for (const regions of findAdjacentRegions(model, newEdgeV1, newEdgeV2)) {
    // A completed arc or multi-segment cut can partition a host even when
    // neither endpoint of its final segment belongs to the outer loop.
    if (regions.length === 2) {
      const [a, b] = regions
      const boundary = pairBoundary(a, b)
      const candidates = overlappingFaces(model, a.map(id => getVertexPos(model, id)))
      for (const host of candidates) {
        if (!hasBoundary(host.vertices, boundary)) continue
        const split = partitionFace(updatedModel, host, a, b, boundary, newEdgeV1, newEdgeV2)
        if (split) {
          updatedModel = split
          continue regions
        }
      }
    }
    cycles.push(...regions)
  }

  // Sort smallest cycles first (prefer smaller faces)
  cycles.sort((a, b) => cycleArea(model, a) - cycleArea(model, b))

  for (const cycle of cycles) {
    const points = cycle.map(id => getVertexPos(updatedModel, id))
    if (findFaceIdByCycle(updatedModel.faces, cycle) !== null) continue
    // An unmatched cycle must not cover an opening.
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
 * a partial re-tiling of the holed face. Complete partitions have already
 * been handled, so these unmatched cycles could cover an existing opening.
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
function findAdjacentRegions(
  model: SceneModel,
  v1: string,
  v2: string,
): string[][][] {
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

  const regions: string[][][] = []
  for (const n of planes) {
    if (checksLeft <= 0) break
    const cycles: string[][] = []
    for (const normal of [n, vec3Negate(n)]) {
      const cycle = walk(normal)
      if (cycle) cycles.push(cycle)
    }
    if (cycles.length) regions.push(cycles)
  }
  return regions
}

/** Can a drawn perimeter be refilled without covering a subdivision? */
export function isFaceBoundary(model: SceneModel, loop: string[]): boolean {
  if (loop.length < 3) return false
  const key = canonicalCycleKey(loop)
  return findAdjacentRegions(model, loop[0], loop[1]).flat().some(cycle =>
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

/** The shared arc cancels. The remaining edges must be the host perimeter
 * and any complete cutout boundaries opened into the new regions. */
function pairBoundary(a: string[], b: string[]): Set<string> {
  const keys = new Set<string>()
  for (const loop of [a, b]) {
    for (let i = 0; i < loop.length; i++) {
      const key = edgePairKey(loop[i], loop[(i + 1) % loop.length])
      if (!keys.delete(key)) keys.add(key)
    }
  }
  return keys
}

function hasBoundary(ids: string[], keys: Set<string>): boolean {
  return ids.every((v, i) => keys.has(edgePairKey(v, ids[(i + 1) % ids.length])))
}

/**
 * Replace exactly one face with two regions. Intact holes belong wholly to
 * one region. A cut through an annulus can instead make the full hole
 * perimeter part of the two outer loops. Reject partial or crossing cuts.
 * Null means these regions do not describe this host's boundary.
 */
function partitionFace(
  model: SceneModel, face: Face, a: string[], b: string[], boundary: Set<string>, v1: string, v2: string,
): SceneModel | null {
  let edgeCount = face.vertices.length
  const original = resolveLoopPositions(model, face.vertices)
  if (!original) return null
  let area = polygonArea(original)
  const intact: string[][] = []
  for (const hole of face.holes ?? []) {
    if (!hasBoundary(hole, boundary)) {
      intact.push(hole)
      continue
    }
    const loop = resolveLoopPositions(model, hole)
    if (!loop) return model
    edgeCount += hole.length
    area -= polygonArea(loop)
  }
  if (edgeCount !== boundary.size) return null

  const p = resolveLoopPositions(model, a), q = resolveLoopPositions(model, b)
  if (!p || !q || !arePointsCoplanar([...p, ...q])) return null
  const sum = polygonArea(p) + polygonArea(q)
  if (Math.abs(sum - area) > Math.max(1e-8, area * 1e-7)) return null

  const left: string[][] = [], right: string[][] = []
  for (const hole of intact) {
    const points = resolveLoopPositions(model, hole)
    if (!points) return model
    if (loopRelation(points, p, face.normal) === 'inside') left.push(hole)
    else if (loopRelation(points, q, face.normal) === 'inside') right.push(hole)
    else return model
  }

  const oriented = (ids: string[], points: Vec3[]) =>
    vec3Dot(polygonNormal(points), face.normal) < 0 ? [...ids].reverse() : ids
  const { layerId, materialId, hidden, reversed } = face
  const attrs = { layerId, materialId, hidden, reversed }
  const next = appendGeometry(model, add => {
    add.edge(v1, v2, { layerId })
    add.face(oriented(a, p), { ...attrs, holes: left })
    add.face(oriented(b, q), { ...attrs, holes: right })
  })
  delete next.faces[face.id]
  return next
}

/** Split an existing face by a direct chord between two boundary vertices. */
export function splitFaceWithEdge(
  model: SceneModel, faceId: string, splitV1: string, splitV2: string,
): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model
  const vertices = face.vertices
  const i = vertices.indexOf(splitV1), j = vertices.indexOf(splitV2)
  const first = Math.min(i, j), last = Math.max(i, j)
  if (first < 0 || last - first <= 1 || last - first === vertices.length - 1) return model
  const a = vertices.slice(first, last + 1)
  const b = [...vertices.slice(last), ...vertices.slice(0, first + 1)]
  for (const loop of [a, b]) {
    const points = resolveLoopPositions(model, loop)
    if (!points || boundariesIntersect(points, face.normal)) return model
  }
  return partitionFace(model, face, a, b, pairBoundary(a, b), splitV1, splitV2) ?? model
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
 * 3. Drop any remaining pre-existing faces exactly tiled by new regions.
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
  // removePartitionedFaces). Simple chord and paired-region splits already
  // removed their host and preserved its attributes.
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
    // Only partitionFace can safely redistribute or open cutouts.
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

