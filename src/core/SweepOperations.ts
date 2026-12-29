/**
 * SweepOperations — Follow Me: extrude a profile face along a path of edges.
 *
 * SketchUp semantics: the user pre-selects a connected, non-branching chain of
 * edges (the path), then clicks a face (the profile). The profile is swept
 * along the whole path in one shot, emitting a ring of side faces per path
 * segment. Open paths get caps at both ends; closed-loop paths produce a
 * torus-like tube with no caps (last ring welds to the first).
 *
 * The working section stays perpendicular to each segment. At a corner,
 * project it along the incoming segment onto the bisector plane, then rotate
 * the working section by the whole turn. Consecutive bands share that
 * miter, so straight-sided profiles keep planar walls through the corner.
 * Outer and hole loops travel together in the same section.
 *
 * Profile attachment is tolerant: the path end (open) / path vertex (closed)
 * nearest the profile centroid becomes the sweep start, and the profile is
 * rotated (minimal rotation about the start vertex) so its plane is
 * perpendicular to the first segment — SketchUp does the same reorientation.
 * There is no distance-based rejection.
 */

import type { Edge, SceneModel, Vec3 } from '@/types'
import {
  appendGeometry,
  findEdge,
  getOrCreateVerticesBatch,
  getFaceVertexPositions,
  removeFace,
  removeMeshEntities,
  reverseFace,
} from './GeometryModel'
import {
  polygonNormal,
  vec3Add,
  vec3Sub,
  vec3Scale,
  vec3Dot,
  vec3Cross,
  vec3Length,
  vec3Normalize,
  vec3Distance,
  vec3Centroid,
} from '@/utils/math3d'
import { getFaceHoleLoops } from './FaceGeometry'
import { EDITABLE_RECORDS } from './geometryLimits'
import { edgePairKey } from './SpatialIndex'
import { isVolumeCap, rotatePoint } from './Operations'

export interface FollowMeResult {
  model: SceneModel
  /** All faces created by the sweep (side faces + caps). */
  newFaceIds: string[]
}

interface OrderedPath {
  /** Path vertex ids in walk order. Open: n+1 ids for n edges. Closed: n ids (last connects back to first). */
  vertexIds: string[]
  closed: boolean
}

/**
 * Order a set of path edges into a single connected, non-branching chain.
 * Throws a user-readable Error when the selection is not a valid path.
 */
function orderPathEdges(model: SceneModel, pathEdgeIds: string[]): OrderedPath {
  const edgeIds = [...new Set(pathEdgeIds)]
  const edges = edgeIds.map(id => {
    const e = model.edges[id]
    if (!e) throw new Error('a selected path edge no longer exists')
    return e
  })
  if (edges.length === 0) throw new Error('select a path of edges first')

  // Vertex → adjacent path edges
  const adj = new Map<string, { edgeId: string; other: string }[]>()
  for (const e of edges) {
    if (e.v1 === e.v2) throw new Error('the path contains a degenerate edge')
    if (!adj.has(e.v1)) adj.set(e.v1, [])
    if (!adj.has(e.v2)) adj.set(e.v2, [])
    adj.get(e.v1)!.push({ edgeId: e.id, other: e.v2 })
    adj.get(e.v2)!.push({ edgeId: e.id, other: e.v1 })
  }

  const endpoints: string[] = []
  for (const [vid, list] of adj) {
    if (list.length > 2) throw new Error('the path branches — select a single chain of edges')
    if (list.length === 1) endpoints.push(vid)
  }
  if (endpoints.length !== 0 && endpoints.length !== 2) {
    throw new Error('the path edges are not connected')
  }
  const closed = endpoints.length === 0

  // Walk the chain from an endpoint (or anywhere on a closed loop).
  const start = closed ? edges[0].v1 : endpoints[0]
  const visited = new Set<string>()
  const vertexIds: string[] = [start]
  let current = start
  for (;;) {
    const next = (adj.get(current) ?? []).find(n => !visited.has(n.edgeId))
    if (!next) break
    visited.add(next.edgeId)
    current = next.other
    if (closed && current === start) break
    vertexIds.push(current)
  }
  if (visited.size !== edges.length) {
    throw new Error('the path edges are not connected')
  }
  if (closed && vertexIds.length < 3) {
    throw new Error('a closed path needs at least 3 edges')
  }
  return { vertexIds, closed }
}

/** Rotate every point of a section about an axis through a center. */
function rotateSection(section: Vec3[], center: Vec3, axis: Vec3, angle: number): Vec3[] {
  if (Math.abs(angle) < 1e-12) return section
  return section.map(p => rotatePoint(p, center, axis, angle))
}

/** Translate every point of a section by a delta. */
function translateSection(section: Vec3[], delta: Vec3): Vec3[] {
  return section.map(p => vec3Add(p, delta))
}

/** Project each point parallel to the current segment to meet the next one. */
function miter(section: Vec3[], pivot: Vec3, direction: Vec3, other: Vec3): Vec3[] {
  const normal = vec3Add(direction, other)
  const denominator = vec3Dot(normal, direction)
  if (denominator < 1e-10) throw new Error('the path doubles back on itself')
  return section.map(p => vec3Add(p, vec3Scale(direction,
    vec3Dot(vec3Sub(pivot, p), normal) / denominator)))
}

/**
 * Sweep the profile face along the ordered path (Follow Me).
 * Throws a user-readable Error for invalid inputs; the model is untouched in
 * that case (all geometry helpers are immutable).
 */
export function followMe(
  model: SceneModel,
  profileFaceId: string,
  pathEdgeIds: string[],
): FollowMeResult {
  const face = model.faces[profileFaceId]
  if (!face) throw new Error('the profile face no longer exists')
  if (face.vertices.length < 3) throw new Error('the profile face is degenerate')

  // ── Order + orient the path ────────────────────────────────────────────────
  const { vertexIds: pathVerts, closed } = orderPathEdges(model, pathEdgeIds)
  let pathPoints = pathVerts.map(vid => {
    const v = model.vertices[vid]
    if (!v) throw new Error('a path vertex no longer exists')
    return [v.x, v.y, v.z] as Vec3
  })

  const profilePointsOriginal = getFaceVertexPositions(model, face)
  const centroid = vec3Centroid(profilePointsOriginal)

  if (closed) {
    // Rotate the loop ordering so it starts at the vertex nearest the profile.
    let best = 0
    let bestDist = Infinity
    for (let i = 0; i < pathPoints.length; i++) {
      const d = vec3Distance(pathPoints[i], centroid)
      if (d < bestDist) { bestDist = d; best = i }
    }
    pathPoints = [...pathPoints.slice(best), ...pathPoints.slice(0, best)]
  } else {
    // Tolerant attach: sweep starts from whichever open end is nearest the
    // profile centroid — no distance-based rejection.
    const dStart = vec3Distance(pathPoints[0], centroid)
    const dEnd = vec3Distance(pathPoints[pathPoints.length - 1], centroid)
    if (dEnd < dStart) pathPoints = [...pathPoints].reverse()
  }

  // Segment directions. Closed paths wrap (segment i runs v_i → v_{i+1 mod n}).
  const segCount = closed ? pathPoints.length : pathPoints.length - 1
  const dirs: Vec3[] = []
  for (let i = 0; i < segCount; i++) {
    const a = pathPoints[i]
    const b = pathPoints[(i + 1) % pathPoints.length]
    const d = vec3Sub(b, a)
    if (vec3Length(d) < 1e-6) throw new Error('the path contains a zero-length segment')
    dirs.push(vec3Normalize(d))
  }

  // Give outer and inner walls opposite winding before transporting them.
  const d0 = dirs[0]
  const alongSweep = vec3Dot(face.normal, d0) >= 0
  const effNormal = alongSweep ? face.normal : vec3Scale(face.normal, -1)
  const holes = getFaceHoleLoops(model, face)
  if (holes.ids.length !== (face.holes?.length ?? 0)) throw new Error('a profile opening is incomplete')
  const positions = [profilePointsOriginal, ...holes.points]
  const profile = [face.vertices, ...holes.ids].map((loop, i) => {
    const reverse = (vec3Dot(polygonNormal(positions[i]), effNormal) < 0) !== (i > 0)
    const ids = reverse ? [...loop].reverse() : loop
    return {
      points: reverse ? [...positions[i]].reverse() : positions[i],
      edges: ids.map((id, j) => findEdge(model, id, ids[(j + 1) % ids.length])),
    }
  })
  let section = profile.flatMap(loop => loop.points)

  // Minimal rotation about the start vertex bringing the profile plane ⊥ d0.
  // Zero rotation when the profile is already perpendicular to the path start
  // (the typical case) — then ring 0 reuses the original vertices verbatim.
  const startPos = pathPoints[0]
  const alignAxis = vec3Cross(effNormal, d0)
  const alignSin = vec3Length(alignAxis)
  const alignCos = vec3Dot(effNormal, d0)
  const rotated = alignSin > 1e-6
  // Each profile vertex contributes a point, two edges and one wall per
  // step. A rotated open sweep also needs a fresh start loop and cap.
  const extraStart = rotated && !closed ? 2 * section.length + 1 : 0
  const records = 4 * section.length * segCount + extraStart + (closed ? 0 : 1)
  if (records > EDITABLE_RECORDS) throw new Error('simplify the profile or path before sweeping this many segments')
  if (rotated) {
    section = rotateSection(section, startPos, vec3Scale(alignAxis, 1 / alignSin), Math.atan2(alignSin, alignCos))
  }

  const rings: Vec3[][] = [closed ? miter(section, startPos, d0, dirs[segCount - 1]) : section]

  // Interior corners: path vertices 1..segCount-1 (open paths end one vertex
  // later with a plain translated end ring; closed paths already emitted the
  // start-vertex miter above).
  for (let j = 1; j <= segCount - 1; j++) {
    // Carry the perpendicular section along segment j-1 to path vertex j…
    section = translateSection(section, vec3Sub(pathPoints[j], pathPoints[j - 1]))
    const dIn = dirs[j - 1]
    const dOut = dirs[j % segCount]
    rings.push(miter(section, pathPoints[j], dIn, dOut))
    const axis = vec3Cross(dIn, dOut)
    const sin = vec3Length(axis)
    if (sin > 1e-9) {
      const theta = Math.atan2(sin, vec3Dot(dIn, dOut))
      const unit = vec3Scale(axis, 1 / sin)
      section = rotateSection(section, pathPoints[j], unit, theta)
    }
  }
  if (!closed) {
    // End ring: translate along the final segment, ⊥ d_last.
    const last = pathPoints.length - 1
    section = translateSection(section, vec3Sub(pathPoints[last], pathPoints[last - 1]))
    rings.push(section)
  }

  // A miter extending past the next turn would invert a wall. Reject the
  // whole sweep before allocating model records, even for a closed seam.
  for (let j = 0; j < segCount; j++) {
    const next = rings[(j + 1) % rings.length]
    for (let i = 0; i < section.length; i++) {
      if (vec3Dot(vec3Sub(next[i], rings[j][i]), dirs[j]) < -1e-6) {
        throw new Error('the profile is too wide for this path corner')
      }
    }
  }

  // Weld all stations together before adding any edges. Keep separate id
  // loops for the perimeter and each opening at every station.
  const [welded, vertices] = getOrCreateVerticesBatch(model, rings.flat())
  let cursor = 0
  const stations = rings.map(() => profile.map(loop => {
    const start = cursor
    cursor += loop.points.length
    const ids = vertices.slice(start, cursor)
    if (new Set(ids).size !== ids.length) throw new Error('a profile boundary collapses along the path')
    return ids
  }))

  const consume = closed || rotated || isVolumeCap(model, face)
  const base = consume ? removeFace(welded, profileFaceId) :
    alongSweep ? reverseFace(welded, profileFaceId) : welded
  const { materialId, layerId, hidden } = face
  const attrs = { materialId, layerId, hidden }
  const curved = (edge: Edge | undefined) => edge?.curve || edge?.soft || edge?.smooth || false
  const newFaceIds: string[] = []
  const result = appendGeometry(base, add => {
    for (const [j, station] of stations.entries()) {
      for (const [index, ring] of station.entries()) {
        const source = profile[index].edges
        const other = stations[(j + 1) % stations.length][index]
        for (let i = 0; i < ring.length; i++) {
          const next = (i + 1) % ring.length
          add.edge(ring[i], ring[next], source[i] ?? { layerId })
          if (j === segCount) continue // final station of an open sweep
          if (ring[i] !== other[i]) {
            const smooth = curved(source[i]) && curved(source[(i + ring.length - 1) % ring.length])
            add.edge(ring[i], other[i], { layerId, soft: smooth, smooth })
          }
          const wall = [...new Set([ring[i], ring[next], other[next], other[i]])]
          if (wall.length >= 3) newFaceIds.push(add.face(wall, attrs))
        }
      }
    }
    if (!closed) {
      const [end, ...openings] = stations[stations.length - 1]
      newFaceIds.push(add.face(end, { ...attrs, holes: openings }))
      if (rotated) {
        const [start, ...cutouts] = stations[0]
        newFaceIds.push(add.face([...start].reverse(), { ...attrs, holes: cutouts }))
      }
    }
  })

  if (!consume) return { model: result, newFaceIds }

  // The original profile can share edges with path or neighboring faces.
  // Retire only unused perimeter edges, in one pass including all cutouts.
  const path = new Set(pathEdgeIds)
  const unused = new Map<string, string>()
  for (const loop of profile) {
    for (const edge of loop.edges) {
      if (edge && !path.has(edge.id)) unused.set(edgePairKey(edge.v1, edge.v2), edge.id)
    }
  }
  for (const other of Object.values(result.faces)) {
    if (!unused.size) break
    for (const loop of [other.vertices, ...(other.holes ?? [])]) {
      for (let i = 0; i < loop.length; i++) unused.delete(edgePairKey(loop[i], loop[(i + 1) % loop.length]))
    }
  }
  return {
    model: unused.size ? removeMeshEntities(result, new Set(unused.values())) : result,
    newFaceIds,
  }
}
