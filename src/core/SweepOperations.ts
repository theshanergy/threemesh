/**
 * SweepOperations — Follow Me: extrude a profile face along a path of edges.
 *
 * SketchUp semantics: the user pre-selects a connected, non-branching chain of
 * edges (the path), then clicks a face (the profile). The profile is swept
 * along the whole path in one shot, emitting a ring of side faces per path
 * segment. Open paths get caps at both ends; closed-loop paths produce a
 * torus-like tube with no caps (last ring welds to the first).
 *
 * MITER MATH (the part future readers will struggle with):
 *
 * The sweep maintains a "perpendicular section" — the profile polygon rotated
 * so its plane is perpendicular to the current segment direction. At each
 * interior path vertex (a corner between incoming direction d1 and outgoing
 * direction d2, turn angle θ = angle(d1, d2), corner axis a = cross(d1, d2)):
 *
 *   1. translate the perpendicular section along the incoming segment to the
 *      corner vertex (still ⊥ d1),
 *   2. rotate it by θ/2 about `a` through the corner → this is the MITER ring,
 *      lying in the bisector plane of the two segments. It is EMITTED as the
 *      cross-section at the corner (both adjacent segment bands connect to
 *      this one ring, so corners are welded by construction),
 *   3. rotate by another θ/2 (total θ) → perpendicular section ⊥ d2, which is
 *      NOT emitted; it is the working state carried into the next segment.
 *
 * This is the plain miter WITHOUT the 1/cos(θ/2) scale: every emitted ring is
 * a congruent (rigid) copy of the profile, so side quads at corners are
 * generally non-planar (tolerated — the renderer triangulates), and sharp
 * corners of thick profiles can pinch. That matches SketchUp, which also
 * miters without scaling. The scaled alternative (projecting the section onto
 * the bisector plane along the segment direction, stretching it by
 * 1/cos(θ/2)) keeps side faces planar but distorts cross-sections; we
 * deliberately chose the rotation-only variant for congruent sections and
 * simpler math.
 *
 * Profile attachment is tolerant: the path end (open) / path vertex (closed)
 * nearest the profile centroid becomes the sweep start, and the profile is
 * rotated (minimal rotation about the start vertex) so its plane is
 * perpendicular to the first segment — SketchUp does the same reorientation.
 * There is no distance-based rejection.
 */

import type { SceneModel, Vec3 } from '@/types'
import {
  addEdge,
  addFace,
  findEdge,
  getOrCreateVertex,
  getFaceVertexPositions,
  getFacesForVertexPair,
  removeFace,
  removeEdge,
  removeOrphanedVertices,
  reverseFace,
} from './GeometryModel'
import {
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
import { rotatePoint } from './Operations'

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
  // Reject 180° reversals — the corner axis (cross product) is undefined.
  const cornerCount = closed ? segCount : segCount - 1
  for (let c = 0; c < cornerCount; c++) {
    const dIn = dirs[closed ? (c - 1 + segCount) % segCount : c]
    const dOut = dirs[closed ? c : c + 1]
    if (c === 0 && closed) continue // checked below with the start corner
    if (vec3Dot(dIn, dOut) < -0.9999) throw new Error('the path doubles back on itself')
  }
  if (closed && vec3Dot(dirs[segCount - 1], dirs[0]) < -0.9999) {
    throw new Error('the path doubles back on itself')
  }

  // ── Orient the profile ─────────────────────────────────────────────────────
  // Working point order: effective normal must point ALONG the sweep direction
  // (matches pushPullFace's distance > 0 case, so the same side-quad winding
  // yields outward normals). If the face normal points against the first
  // segment, traverse the profile in reverse order instead of flipping faces.
  const faceNormal = face.normal as Vec3
  const d0 = dirs[0]
  const alongSweep = vec3Dot(faceNormal, d0) >= 0
  let section: Vec3[] = alongSweep ? [...profilePointsOriginal] : [...profilePointsOriginal].reverse()
  const effNormal: Vec3 = alongSweep ? faceNormal : vec3Scale(faceNormal, -1)

  // Minimal rotation about the start vertex bringing the profile plane ⊥ d0.
  // Zero rotation when the profile is already perpendicular to the path start
  // (the typical case) — then ring 0 reuses the original vertices verbatim.
  const startPos = pathPoints[0]
  const alignAxis = vec3Cross(effNormal, d0)
  const alignSin = vec3Length(alignAxis)
  const alignCos = vec3Dot(effNormal, d0)
  const rotated = alignSin > 1e-6
  if (rotated) {
    section = rotateSection(section, startPos, vec3Scale(alignAxis, 1 / alignSin), Math.atan2(alignSin, alignCos))
  }

  // ── Generate cross-section rings (see miter math in the header comment) ───
  const rings: Vec3[][] = []
  if (closed) {
    // Ring at the start vertex is the miter between the LAST and FIRST
    // segments. `section` is ⊥ d0 (the outgoing direction), so rotate
    // BACKWARD by θ/2 to land in the bisector plane.
    const dIn = dirs[segCount - 1]
    const axis = vec3Cross(dIn, d0)
    const sin = vec3Length(axis)
    if (sin > 1e-9) {
      const theta = Math.atan2(sin, vec3Dot(dIn, d0))
      rings.push(rotateSection(section, startPos, vec3Scale(axis, 1 / sin), -theta / 2))
    } else {
      rings.push(section)
    }
  } else {
    rings.push(section) // start ring, ⊥ d0
  }

  // Interior corners: path vertices 1..segCount-1 (open paths end one vertex
  // later with a plain translated end ring; closed paths already emitted the
  // start-vertex miter above).
  for (let j = 1; j <= segCount - 1; j++) {
    // Carry the perpendicular section along segment j-1 to path vertex j…
    section = translateSection(section, vec3Sub(pathPoints[j], pathPoints[j - 1]))
    const dIn = dirs[j - 1]
    const dOut = dirs[j % segCount]
    const axis = vec3Cross(dIn, dOut)
    const sin = vec3Length(axis)
    if (sin > 1e-9) {
      const theta = Math.atan2(sin, vec3Dot(dIn, dOut))
      const unit = vec3Scale(axis, 1 / sin)
      // …emit the miter ring (θ/2), keep the full-θ rotation as working state.
      rings.push(rotateSection(section, pathPoints[j], unit, theta / 2))
      section = rotateSection(section, pathPoints[j], unit, theta)
    } else {
      rings.push(section) // collinear corner — plain translated ring
    }
  }
  if (!closed) {
    // End ring: translate along the final segment, ⊥ d_last.
    const last = pathPoints.length - 1
    section = translateSection(section, vec3Sub(pathPoints[last], pathPoints[last - 1]))
    rings.push(section)
  }

  // ── Commit geometry (weld/dedupe via getOrCreateVertex / addEdge) ─────────
  let m = model
  const newFaceIds: string[] = []
  const k = section.length // profile point count

  const ringIds: string[][] = rings.map(ring => {
    const ids: string[] = []
    for (const p of ring) {
      const [nm, vid] = getOrCreateVertex(m, p)
      m = nm
      ids.push(vid)
    }
    return ids
  })

  // Ring loop edges (deduped — ring 0 of an unrotated profile reuses the
  // original profile's edges).
  for (const ids of ringIds) {
    for (let i = 0; i < k; i++) {
      const a = ids[i]
      const b = ids[(i + 1) % k]
      if (a === b) continue
      const [nm] = addEdge(m, a, b, { layerId: face.layerId })
      m = nm
    }
  }

  // Bands of side faces between consecutive rings (wrapping for closed paths,
  // which welds the last ring to the first — no caps).
  const bandCount = closed ? rings.length : rings.length - 1
  for (let b = 0; b < bandCount; b++) {
    const A = ringIds[b]
    const B = ringIds[(b + 1) % rings.length]
    for (let i = 0; i < k; i++) {
      const i1 = (i + 1) % k
      // Longitudinal edge
      if (A[i] !== B[i]) {
        const [nm] = addEdge(m, A[i], B[i], { layerId: face.layerId })
        m = nm
      }
      // Side quad — same winding as pushPullFace with distance > 0.
      const quad = [A[i], A[i1], B[i1], B[i]]
      const cycle: string[] = []
      for (const vid of quad) {
        if (cycle[cycle.length - 1] !== vid) cycle.push(vid)
      }
      while (cycle.length > 1 && cycle[0] === cycle[cycle.length - 1]) cycle.pop()
      if (new Set(cycle).size < 3) continue // pinched corner — degenerate quad
      const [nm, fid] = addFace(m, cycle, { materialId: face.materialId, layerId: face.layerId })
      m = nm
      newFaceIds.push(fid)
    }
  }

  // ── Caps + original face ───────────────────────────────────────────────────
  const originalVerts = face.vertices
  const ring0 = ringIds[0]
  const originalSet = new Set(originalVerts)
  const ring0IsOriginal =
    ring0.length === originalVerts.length && ring0.every(id => originalSet.has(id))

  /** Remove the original profile face plus its edges that no longer border a
   * face (never touching path edges), then orphaned vertices — the same
   * cleanup pushPullFace does for volume caps. */
  const consumeOriginalFace = (): void => {
    m = removeFace(m, profileFaceId)
    const pathEdgeSet = new Set(pathEdgeIds)
    for (let i = 0; i < originalVerts.length; i++) {
      const v1 = originalVerts[i]
      const v2 = originalVerts[(i + 1) % originalVerts.length]
      if (getFacesForVertexPair(m, v1, v2).length === 0) {
        const edge = findEdge(m, v1, v2)
        if (edge && !pathEdgeSet.has(edge.id)) m = removeEdge(m, edge.id)
      }
    }
    m = removeOrphanedVertices(m)
  }

  if (closed) {
    // Closed sweep: no caps; the original profile is always consumed.
    consumeOriginalFace()
  } else {
    // End cap: last ring in working order → normal along the final direction.
    const endIds = ringIds[ringIds.length - 1]
    if (new Set(endIds).size >= 3) {
      const [nm, fid] = addFace(m, endIds, { materialId: face.materialId, layerId: face.layerId })
      m = nm
      newFaceIds.push(fid)
    }

    if (ring0IsOriginal) {
      // Profile stayed in place — mirror pushPullFace's original-face rules:
      // a face capping an existing volume becomes interior → remove it; a
      // standalone face is kept as the start cap, flipped outward if needed.
      const isVolumeCap = originalVerts.every((v1, i) => {
        const v2 = originalVerts[(i + 1) % originalVerts.length]
        return getFacesForVertexPair(model, v1, v2).some(
          f => f.id !== profileFaceId && Math.abs(vec3Dot(f.normal as Vec3, faceNormal)) < 0.999,
        )
      })
      if (isVolumeCap) {
        consumeOriginalFace()
      } else if (alongSweep) {
        // Normal pointed along the sweep — flip so the start cap faces out.
        m = reverseFace(m, profileFaceId)
      }
    } else {
      // Profile was rotated to the path start — the original face is consumed
      // and a fresh start cap is built at ring 0 (reversed → faces backward).
      consumeOriginalFace()
      const startIds = [...ring0].reverse()
      if (new Set(startIds).size >= 3) {
        const [nm, fid] = addFace(m, startIds, { materialId: face.materialId, layerId: face.layerId })
        m = nm
        newFaceIds.push(fid)
      }
    }
  }

  return { model: m, newFaceIds: newFaceIds.filter(id => m.faces[id]) }
}
