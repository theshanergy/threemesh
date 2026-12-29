/**
 * IntersectFaces — Intersect Faces With Model.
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
import { attachIslandFace, getFaceHoleLoops, overlappingFaces, resolveLoopPositions } from './FaceGeometry'
import { commitChain } from './CommitGeometry'
import {
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Length,
  vec3Scale,
  vec3Sub,
} from '@/utils/math3d'

const EPS = 1e-6
const MIN_SEGMENT = 1e-4 // vertex welding tolerance

interface Segment {
  a: Vec3
  b: Vec3
}

type Interval = [number, number]

/**
 * In the face plane, measure signed distance across the cut and position
 * along it. All loops participate in one crossing parity, independent of
 * hole winding. A half-open sign test counts a through-vertex once and a
 * tangency zero or twice. Collinear boundary spans can imprint another face.
 */
function lineIntervalsInFace(
  model: SceneModel, face: Face, outer: Vec3[], origin: Vec3, direction: Vec3,
): Interval[] {
  const side = vec3Cross(face.normal, direction)
  const crossings: number[] = []
  const spans: Interval[] = []
  const distance = (p: Vec3) => {
    const d = vec3Dot(p, side)
    return Math.abs(d) < EPS ? 0 : d
  }
  const holes = getFaceHoleLoops(model, face).points
  for (const loop of [outer, ...holes]) {
    let prev = vec3Sub(loop[loop.length - 1], origin)
    let before = distance(prev)
    for (const point of loop) {
      const next = vec3Sub(point, origin)
      const after = distance(next)
      if ((before > 0) !== (after > 0)) {
        const along = vec3Dot(prev, direction)
        crossings.push(along + (vec3Dot(next, direction) - along) * (before / (before - after)))
      } else if (before === 0 && after === 0) {
        const a = vec3Dot(prev, direction), b = vec3Dot(next, direction)
        spans.push([Math.min(a, b), Math.max(a, b)])
      }
      prev = next
      before = after
    }
  }
  const collinear = spans.length > 0
  crossings.sort((a, b) => a - b)
  for (let i = 1; i < crossings.length; i += 2) {
    if (crossings[i] > crossings[i - 1]) spans.push([crossings[i - 1], crossings[i]])
  }
  if (!collinear) return spans

  const merged: Interval[] = []
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1]
    if (last && last[1] > span[0]) last[1] = Math.max(last[1], span[1])
    else merged.push(span)
  }
  return merged
}

/** Intersect sorted spans with a linear merge. */
function faceFaceSegments(model: SceneModel, f: Face, fPts: Vec3[], g: Face): Segment[] {
  const cross = vec3Cross(f.normal, g.normal)
  const length = vec3Length(cross)
  if (length < 1e-10) return []
  const gPts = resolveLoopPositions(model, g.vertices)
  if (!gPts || gPts.length < 3) return []
  const direction = vec3Scale(cross, 1 / length)

  // Start at a nearby vertex on f, and travel across f to g. This avoids
  // intersecting planes relative to a potentially remote world origin.
  const step = vec3Cross(direction, f.normal)
  const offset = vec3Dot(g.normal, vec3Sub(gPts[0], fPts[0])) / length
  const origin = vec3Add(fPts[0], vec3Scale(step, offset))
  const a = lineIntervalsInFace(model, f, fPts, origin, direction)
  if (!a.length) return []
  const b = lineIntervalsInFace(model, g, gPts, origin, direction)
  const segments: Segment[] = []
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const start = Math.max(a[i][0], b[j][0])
    const end = Math.min(a[i][1], b[j][1])
    if (end - start >= MIN_SEGMENT) {
      segments.push({
        a: vec3Add(origin, vec3Scale(direction, start)),
        b: vec3Add(origin, vec3Scale(direction, end)),
      })
    }
    if (a[i][1] < b[j][1]) i++
    else j++
  }
  return segments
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
  const selectedSet = new Set(faceIds)
  const selected = [...selectedSet].map(id => model.faces[id]).filter((f): f is Face => !!f)
  if (selected.length === 0) return { model, segmentCount: 0 }

  // Scan phase (against the unmodified model).
  const segments: Segment[] = []
  for (const f of selected) {
    const points = resolveLoopPositions(model, f.vertices)
    if (!points || points.length < 3) continue
    for (const g of overlappingFaces(model, points)) {
      if (g.id === f.id) continue
      // Avoid double-processing selected↔selected pairs.
      if (selectedSet.has(g.id) && g.id < f.id) continue
      for (const segment of faceFaceSegments(model, f, points, g)) segments.push(segment)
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
