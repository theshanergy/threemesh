/**
 * IntersectFaces — minimal SketchUp "Intersect Faces > With Model" (P3.2).
 *
 * For every selected face F and every OTHER face G in the same context whose
 * plane crosses F, compute the plane∩plane line, clip it to BOTH polygons
 * (crossing-parity intervals in each face's plane), and commit the resulting
 * segment(s) as edges through commitChain — which welds vertices, splits
 * crossed edges and runs face detection, so the new edges SPLIT the faces
 * they cross (the standard draw-tool integration path).
 *
 * All segments are computed against the ORIGINAL model first, then committed
 * sequentially — face subdivision during commit can't invalidate the scan.
 */

import type { SceneModel, Face, Vec3 } from '@/types'
import { getFaceVertexPositions } from './GeometryModel'
import { attachIslandFace } from './FaceGeometry'
import { commitChain } from './CommitGeometry'
import {
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Length,
  vec3Scale,
  vec3Sub,
  buildPlaneAxes,
} from '@/utils/math3d'

const EPS = 1e-6
const MIN_SEGMENT = 1e-3

interface Segment {
  a: Vec3
  b: Vec3
}

type Interval = [number, number]

/**
 * Inside-intervals of the line L(t) = p0 + t·dir within a polygon that lies
 * in the same plane as the line. Crossing parity: intersect the line with
 * every polygon edge (in the polygon plane's 2D basis), sort the t values,
 * and pair them up.
 */
function lineIntervalsInPolygon(points: Vec3[], normal: Vec3, p0: Vec3, dir: Vec3): Interval[] {
  const { xAxis, yAxis } = buildPlaneAxes(normal)
  const origin = points[0]
  const to2D = (p: Vec3): [number, number] => {
    const d = vec3Sub(p, origin)
    return [vec3Dot(d, xAxis), vec3Dot(d, yAxis)]
  }

  const P = to2D(p0)
  const D: [number, number] = [vec3Dot(dir, xAxis), vec3Dot(dir, yAxis)]
  const dLen = Math.hypot(D[0], D[1])
  if (dLen < EPS) return []

  const ts: number[] = []
  for (let i = 0; i < points.length; i++) {
    const A = to2D(points[i])
    const B = to2D(points[(i + 1) % points.length])
    const E: [number, number] = [B[0] - A[0], B[1] - A[1]]
    // Solve P + t·D = A + s·E (Cramer on [D, -E][t,s]ᵀ = A - P)
    const denom = D[0] * E[1] - D[1] * E[0]
    if (Math.abs(denom) < EPS * Math.max(1, dLen)) continue
    const dx = A[0] - P[0]
    const dy = A[1] - P[1]
    const t = (dx * E[1] - dy * E[0]) / denom
    const s = (D[0] * dy - D[1] * dx) / -denom
    if (s >= -1e-9 && s <= 1 + 1e-9) ts.push(t)
  }
  ts.sort((a, b) => a - b)

  // Dedupe near-equal crossings (line through a polygon vertex hits both
  // adjacent edges). Collapsing them keeps the parity pairing sane for the
  // common cases; exotic tangencies may drop a sliver — acceptable here.
  const dedup: number[] = []
  for (const t of ts) {
    if (dedup.length === 0 || Math.abs(t - dedup[dedup.length - 1]) > 1e-7) dedup.push(t)
  }
  if (dedup.length < 2) return []

  const intervals: Interval[] = []
  for (let i = 0; i + 1 < dedup.length; i += 2) {
    intervals.push([dedup[i], dedup[i + 1]])
  }
  return intervals
}

/** Overlap of two sorted interval lists. */
function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = []
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const lo = Math.max(a0, b0)
      const hi = Math.min(a1, b1)
      if (hi > lo) out.push([lo, hi])
    }
  }
  return out
}

/** Intersection segments between two faces (empty when parallel/disjoint). */
function faceFaceSegments(model: SceneModel, f: Face, g: Face): Segment[] {
  let fPts: Vec3[], gPts: Vec3[]
  try {
    fPts = getFaceVertexPositions(model, f)
    gPts = getFaceVertexPositions(model, g)
  } catch {
    return []
  }
  if (fPts.length < 3 || gPts.length < 3) return []

  const nF = f.normal as Vec3
  const nG = g.normal as Vec3
  const dir = vec3Cross(nF, nG)
  const dirLen = vec3Length(dir)
  if (dirLen < 1e-4) return [] // parallel or coplanar — nothing to cut

  // Point on both planes: p0 = (dF·(nG×u) + dG·(u×nF)) / |u|²
  const dF = vec3Dot(nF, fPts[0])
  const dG = vec3Dot(nG, gPts[0])
  const u = dir
  const uu = vec3Dot(u, u)
  const p0 = vec3Scale(vec3Add(vec3Scale(vec3Cross(nG, u), dF), vec3Scale(vec3Cross(u, nF), dG)), 1 / uu)

  const inF = lineIntervalsInPolygon(fPts, nF, p0, dir)
  if (inF.length === 0) return []
  const inG = lineIntervalsInPolygon(gPts, nG, p0, dir)
  if (inG.length === 0) return []

  const segs: Segment[] = []
  for (const [t0, t1] of intersectIntervals(inF, inG)) {
    if ((t1 - t0) * dirLen < MIN_SEGMENT) continue
    segs.push({ a: vec3Add(p0, vec3Scale(dir, t0)), b: vec3Add(p0, vec3Scale(dir, t1)) })
  }
  return segs
}

export interface IntersectFacesResult {
  model: SceneModel
  /** Number of intersection segments committed as edges. */
  segmentCount: number
}

/**
 * Intersect the given faces with every other face in the model (focus model
 * when inside an edit context), committing the intersection segments as
 * edges that split the crossed faces.
 */
export function intersectFacesWithModel(model: SceneModel, faceIds: string[]): IntersectFacesResult {
  const selected = faceIds.map(id => model.faces[id]).filter((f): f is Face => !!f)
  if (selected.length === 0) return { model, segmentCount: 0 }
  const selectedSet = new Set(faceIds)

  // Scan phase (against the unmodified model).
  const segments: Segment[] = []
  for (const f of selected) {
    for (const g of Object.values(model.faces)) {
      if (g.id === f.id) continue
      // Avoid double-processing selected↔selected pairs.
      if (selectedSet.has(g.id) && g.id < f.id) continue
      segments.push(...faceFaceSegments(model, f, g))
    }
  }

  // Commit phase — each segment goes through the shared draw-commit path.
  let m = model
  let count = 0
  for (const seg of segments) {
    const r = commitChain(m, [seg.a, seg.b])
    if (r.changed) {
      m = r.model
      count++
    }
  }

  // Coplanar imprint (P0.4 hole support): a selected face that is a coplanar
  // ISLAND strictly inside another face has no plane∩plane line with it —
  // run the same island subdivision instead, so the host gains a hole (what
  // Intersect Faces is expected to produce for the coplanar-overlap case,
  // e.g. models saved before island detection existed). No-op when the host
  // already carries the loop.
  for (const f of selected) {
    if (!m.faces[f.id]) continue
    const r = attachIslandFace(m, f.id)
    if (r.hostId) {
      m = r.model
      count++
    }
  }

  if (count === 0) return { model, segmentCount: 0 }
  return { model: m, segmentCount: count }
}
