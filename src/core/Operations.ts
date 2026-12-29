/**
 * Operations — higher-level geometry operations like push/pull, offset, move.
 */

import type { SceneModel, Edge, Face, Vec3 } from '@/types'
import { Matrix4, Vector3 } from 'three'
import { genId } from '@/utils/id'
import { assertComponentGraph, MAX_EXPANDED_INSTANCES } from './ComponentGraph'
import { EDITABLE_RECORDS } from './geometryLimits'
import { canonicalCycleKey, edgePairKey as vertexPairKey } from './SpatialIndex'
import { expandGeometrySelection, mergeGeometry } from './GeometryBatch'
import { boundariesIntersect, loopRelation, overlappingFaces, resolveLoopPositions } from './FaceGeometry'
import {
  appendGeometry,
  reverseFace,
  findEdge,
  removeOrphanedVertices,
  getVertexPos,
  moveVertices,
} from './GeometryModel'
import {
  vec3Add,
  vec3Scale,
  vec3Normalize,
  vec3Sub,
  vec3Dot,
  vec3Cross,
  polygonArea,
  polygonNormal,
  arePointsCoplanar,
} from '@/utils/math3d'
import {
  translateInstances,
  rotateInstances,
  scaleInstances,
  getInstanceWorldVertexPositions,
} from './GroupOperations'

/** Split a selection into component-instance ids and everything else. */
function splitInstanceIds(model: SceneModel, selectedIds: string[]): { instanceIds: string[]; otherIds: string[] } {
  const instanceIds: string[] = []
  const otherIds: string[] = []
  for (const id of selectedIds) {
    if (model.componentInstances[id]) instanceIds.push(id)
    else otherIds.push(id)
  }
  return { instanceIds, otherIds }
}

// ─── Push/Pull ────────────────────────────────────────────────────────────────

export interface PushPullResult {
  model: SceneModel
  /** The resulting cap face (the original face when moving a solid cap). */
  newFaceId: string
  movedVertexIds: string[]
}

const PUSH_PULL_MERGE_EPS = 1e-5

/** Remove consecutive duplicates from a rewritten face loop. */
function compactLoop(loop: string[]): string[] {
  const compact: string[] = []
  for (const id of loop) {
    if (compact[compact.length - 1] !== id) compact.push(id)
  }
  if (compact.length > 1 && compact[0] === compact[compact.length - 1]) compact.pop()
  return compact
}

function faceCycleKey(outer: string[], holes: string[][] = []): string {
  return JSON.stringify([canonicalCycleKey(outer), holes.map(canonicalCycleKey).sort()])
}

/**
 * Collapse wall rings crossed by an inward-moving solid cap.
 *
 * A subdivided wall has collinear side-edge chains from each cap vertex. Once
 * the cap passes a vertex in that chain, retaining both vertices turns the
 * crossed wall strip inside-out and overlaps the next strip. Replacing each
 * crossed vertex with the moved cap vertex removes those spent strips and
 * rewires the remaining wall to the cap, matching push/pull topology.
 */
function collapseCrossedCapRings(
  original: SceneModel,
  moved: SceneModel,
  capFaceId: string,
  capVertexIds: string[],
  normal: Vec3,
  distance: number,
): SceneModel {
  if (distance >= -PUSH_PULL_MERGE_EPS) return moved

  const adjacency = new Map<string, string[]>()
  for (const edge of Object.values(original.edges)) {
    const a = adjacency.get(edge.v1) ?? []
    a.push(edge.v2)
    adjacency.set(edge.v1, a)
    const b = adjacency.get(edge.v2) ?? []
    b.push(edge.v1)
    adjacency.set(edge.v2, b)
  }

  const replacements = new Map<string, string>()
  for (const capId of capVertexIds) {
    const start = original.vertices[capId]
    if (!start) continue
    const startPos: Vec3 = [start.x, start.y, start.z]
    const visited = new Set([capId])
    const stack = [...(adjacency.get(capId) ?? [])]

    while (stack.length > 0) {
      const candidateId = stack.pop()!
      if (visited.has(candidateId)) continue
      visited.add(candidateId)
      const candidate = original.vertices[candidateId]
      if (!candidate) continue

      const delta = vec3Sub([candidate.x, candidate.y, candidate.z], startPos)
      const along = vec3Dot(delta, normal)
      const perpendicular = vec3Sub(delta, vec3Scale(normal, along))
      const perpendicularSq = vec3Dot(perpendicular, perpendicular)
      if (along >= -PUSH_PULL_MERGE_EPS || perpendicularSq > PUSH_PULL_MERGE_EPS ** 2) continue

      // Continue down the collinear side-edge chain even when this particular
      // ring has not yet been crossed; a larger typed push may cross later ones.
      for (const next of adjacency.get(candidateId) ?? []) stack.push(next)
      if (along >= distance - PUSH_PULL_MERGE_EPS) replacements.set(candidateId, capId)
    }
  }

  if (replacements.size === 0) return moved
  const replace = (id: string): string => replacements.get(id) ?? id

  const vertices = Object.fromEntries(
    Object.entries(moved.vertices).filter(([id]) => !replacements.has(id)),
  )

  // Rewrite only edges touched by the collapsed vertices. Unrelated duplicate
  // geometry must remain outside the scope of this operation.
  const affectedEdges = Object.values(moved.edges).filter(
    edge => replacements.has(edge.v1) || replacements.has(edge.v2),
  )
  const affectedEdgeIds = new Set(affectedEdges.map(edge => edge.id))
  const edges: SceneModel['edges'] = Object.fromEntries(
    Object.entries(moved.edges).filter(([id]) => !affectedEdgeIds.has(id)),
  )
  const edgeByPair = new Map<string, string>()
  for (const edge of Object.values(edges)) {
    const key = vertexPairKey(edge.v1, edge.v2)
    if (!edgeByPair.has(key)) edgeByPair.set(key, edge.id)
  }
  for (const edge of affectedEdges) {
    const v1 = replace(edge.v1)
    const v2 = replace(edge.v2)
    if (v1 === v2) continue
    const key = vertexPairKey(v1, v2)
    const existingId = edgeByPair.get(key)
    if (existingId) {
      const existing = edges[existingId]
      edges[existingId] = {
        ...existing,
        soft: existing.soft && edge.soft,
        smooth: existing.smooth || edge.smooth,
        hidden: existing.hidden && edge.hidden,
        ...((existing.curve || edge.curve) ? { curve: true } : {}),
      }
      continue
    }
    edges[edge.id] = { ...edge, v1, v2 }
    edgeByPair.set(key, edge.id)
  }

  const affectedFaceIds = new Set(
    Object.values(moved.faces)
      .filter(face =>
        face.vertices.some(id => replacements.has(id)) ||
        (face.holes ?? []).some(loop => loop.some(id => replacements.has(id))),
      )
      .map(face => face.id),
  )

  const rewriteFace = (id: string): SceneModel['faces'][string] | null => {
    const face = moved.faces[id]
    if (!face) return null
    const outer = compactLoop(face.vertices.map(replace))
    if (new Set(outer).size < 3) return null
    const points = outer.map(vertexId => {
      const vertex = vertices[vertexId]
      return [vertex.x, vertex.y, vertex.z] as Vec3
    })
    if (polygonArea(points) < PUSH_PULL_MERGE_EPS ** 2) return null
    const nextNormal = polygonNormal(points)
    const holes = (face.holes ?? [])
      .map(loop => compactLoop(loop.map(replace)))
      .filter(loop => new Set(loop).size >= 3)
    const rewritten = {
      ...face,
      vertices: outer,
      normal: [nextNormal[0], nextNormal[1], nextNormal[2]],
    } as SceneModel['faces'][string]
    if (holes.length > 0) rewritten.holes = holes
    else delete rewritten.holes
    return rewritten
  }

  // Preserve unrelated faces exactly. Only rewritten faces participate in
  // collision deduplication, with the active cap processed first so it wins
  // when it lands on an existing face.
  const faces: SceneModel['faces'] = {}
  const seenFaces = new Set<string>()
  const cap = rewriteFace(capFaceId)
  if (cap) {
    faces[capFaceId] = cap
    seenFaces.add(faceCycleKey(cap.vertices, cap.holes))
  }
  for (const face of Object.values(moved.faces)) {
    if (face.id === capFaceId || affectedFaceIds.has(face.id)) continue
    faces[face.id] = face
  }
  for (const id of affectedFaceIds) {
    if (id === capFaceId) continue
    const rewritten = rewriteFace(id)
    if (!rewritten) continue
    const key = faceCycleKey(rewritten.vertices, rewritten.holes)
    if (seenFaces.has(key)) continue
    faces[id] = rewritten
    seenFaces.add(key)
  }

  return removeOrphanedVertices({ ...moved, vertices, edges, faces })
}

/** A cap may move or be consumed by a sweep only when walls support its
 * entire perimeter, including cutouts, without coplanar neighbors. */
export function isVolumeCap(model: SceneModel, face: Face): boolean {
  const { id: faceId, normal } = face
  const boundaryLoops = [face.vertices, ...(face.holes ?? [])]
  const boundaryVertices = new Set(boundaryLoops.flat())
  const boundaryEdges = new Set<string>()
  for (const loop of boundaryLoops) {
    for (let i = 0; i < loop.length; i++) {
      boundaryEdges.add(vertexPairKey(loop[i], loop[(i + 1) % loop.length]))
    }
  }

  for (const other of Object.values(model.faces)) {
    if (other.id === faceId) continue
    const alignment = Math.abs(vec3Dot(other.normal as Vec3, normal))
    const otherLoops = [other.vertices, ...(other.holes ?? [])]
    if (alignment >= 0.999) {
      if (otherLoops.some(loop => loop.some(id => boundaryVertices.has(id)))) return false
      continue
    }
    for (const loop of otherLoops) {
      for (let i = 0; i < loop.length; i++) {
        boundaryEdges.delete(vertexPairKey(loop[i], loop[(i + 1) % loop.length]))
      }
    }
  }
  return boundaryEdges.size === 0
}

/**
 * Push/pull a face by distance d along its normal.
 * Extrudes a flat face, or moves an existing solid cap in either direction.
 */
export function pushPullFace(
  model: SceneModel,
  faceId: string,
  distance: number,
): PushPullResult {
  const face = model.faces[faceId]
  if (!face) throw new Error(`Face ${faceId} not found`)
  if (distance === 0 || !Number.isFinite(distance)) {
    return { model, newFaceId: faceId, movedVertexIds: [] }
  }

  const normal = face.normal as Vec3
  const offset = vec3Scale(normal, distance)
  const boundaryLoops = [face.vertices, ...(face.holes ?? [])]

  if (isVolumeCap(model, face)) {
    const vertexIds = new Set(boundaryLoops.flat())
    const moves = new Map<string, Vec3>()
    for (const vertexId of vertexIds) {
      const vertex = model.vertices[vertexId]
      if (!vertex) continue
      moves.set(vertexId, vec3Add([vertex.x, vertex.y, vertex.z], offset))
    }
    const moved = moveVertices(model, moves)
    return {
      model: collapseCrossedCapRings(
        model,
        moved,
        faceId,
        [...vertexIds],
        normal,
        distance,
      ),
      newFaceId: faceId,
      movedVertexIds: [...moves.keys()],
    }
  }

  // A standalone face becomes the far cap. Its winding must face away from
  // a positive extrusion. Build all the new rings in one immutable append.
  const base = distance > 0 ? reverseFace(model, faceId) : model
  const topLoops: string[][] = []
  const isCurve = (e: Edge | undefined): boolean => !!e && (e.soft || e.smooth || !!e.curve)
  const { layerId, materialId, hidden } = face
  let newFaceId = ''
  const result = appendGeometry(base, add => {
    for (const [index, loop] of boundaryLoops.entries()) {
      const hole = index !== 0
      if (hole && (loop.length < 3 || loop.some(id => !model.vertices[id]))) continue
      // Hole winding is arbitrary. Align all rings with the outer loop, then
      // reverse the wall winding at holes to face into each cavity.
      const reverse = hole && vec3Dot(polygonNormal(loop.map(id => getVertexPos(model, id))), normal) < 0
      const ring = reverse ? [...loop].reverse() : loop
      const n = ring.length
      const top = ring.map(id => add.vertex(vec3Add(getVertexPos(model, id), offset)))
      topLoops.push(top)
      const sources = ring.map((id, i) => findEdge(model, id, ring[(i + 1) % n]))
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n
        add.edge(top[i], top[j], { ...sources[i], layerId })
        // Smooth verticals only between two curved boundary segments.
        const smooth = isCurve(sources[(i + n - 1) % n]) && isCurve(sources[i])
        add.edge(ring[i], top[i], { layerId, soft: smooth, smooth })
        const wall = (distance > 0) !== hole
          ? [ring[i], ring[j], top[j], top[i]]
          : [ring[i], top[i], top[j], ring[j]]
        add.face(wall, { layerId, materialId, hidden })
      }
    }
    const [outer, ...holes] = topLoops
    newFaceId = add.face(distance > 0 ? outer : [...outer].reverse(), { ...face, holes })
  })
  return { model: result, newFaceId, movedVertexIds: topLoops.flat() }
}

// ─── Selection Vertex Gathering ────────────────────────────────────────────────────

/** Collect all vertex IDs referenced by the given selection (vertices, edges, faces). */
export function collectVertexIds(model: SceneModel, selectedIds: string[]): Set<string> {
  const vertexIds = new Set<string>()
  for (const id of selectedIds) {
    if (model.vertices[id]) {
      vertexIds.add(id)
    } else if (model.edges[id]) {
      vertexIds.add(model.edges[id].v1)
      vertexIds.add(model.edges[id].v2)
    } else if (model.faces[id]) {
      const face = model.faces[id]
      for (const vid of face.vertices) vertexIds.add(vid)
      for (const hole of face.holes ?? []) for (const vid of hole) vertexIds.add(vid)
    }
  }
  return vertexIds
}

// ─── Section Plane Transform Helper ──────────────────────────────────────────

/**
 * Apply origin (and optionally normal) transforms to any SELECTED section
 * planes. No-op for models/selections without section planes; used by
 * moveSelection/rotateSelection so the Move/Rotate tools transform section
 * planes with zero tool-side special-casing.
 */
function transformSelectedSectionPlanes(
  model: SceneModel,
  selectedIds: string[],
  xformOrigin: (origin: Vec3) => Vec3,
  xformNormal?: (normal: Vec3) => Vec3,
): SceneModel {
  const planes = model.sectionPlanes ?? {}
  const ids = selectedIds.filter(id => planes[id])
  if (ids.length === 0) return model
  const sectionPlanes = { ...planes }
  for (const id of ids) {
    const sp = sectionPlanes[id]
    const origin = xformOrigin(sp.origin)
    const normal = xformNormal ? vec3Normalize(xformNormal(sp.normal)) : sp.normal
    sectionPlanes[id] = { ...sp, origin, normal }
  }
  return { ...model, sectionPlanes }
}

// ─── Annotation Transform Helper (P2.6) ──────────────────────────────────────

/**
 * Translate any SELECTED annotations by `delta`. A dimension moves its
 * OFFSET only (the measured
 * endpoints a/b stay pinned — Move repositions the dimension line); a text
 * annotation moves its ANCHOR (the label follows since screenOffset is
 * unchanged; SketchUp's label-only drag is deferred). Rotate/Scale ignore
 * annotations this pass.
 */
function translateSelectedAnnotations(model: SceneModel, selectedIds: string[], delta: Vec3): SceneModel {
  const annotations = model.annotations ?? {}
  const ids = selectedIds.filter(id => annotations[id])
  if (ids.length === 0) return model
  const next = { ...annotations }
  for (const id of ids) {
    const ann = next[id]
    if (ann.kind === 'dimension') {
      next[id] = { ...ann, offset: vec3Add(ann.offset, delta) }
    } else {
      next[id] = { ...ann, anchor: vec3Add(ann.anchor, delta) }
    }
  }
  return { ...model, annotations: next }
}

// ─── Move ─────────────────────────────────────────────────────────────────────

/**
 * Move selected entities (vertices, edges, faces) by a delta vector.
 */
export function moveSelection(
  model: SceneModel,
  selectedIds: string[],
  delta: Vec3,
): SceneModel {
  // Selected component instances move as whole entities (transform only).
  const { instanceIds, otherIds } = splitInstanceIds(model, selectedIds)
  let m = translateInstances(model, instanceIds, delta)

  // Selected section planes translate their origin (key motion: along the
  // plane normal, but any translation is valid — the plane is infinite).
  m = transformSelectedSectionPlanes(m, selectedIds, (origin) => vec3Add(origin, delta))

  // Selected annotations: dimension moves its offset, text moves its anchor.
  m = translateSelectedAnnotations(m, selectedIds, delta)

  const vertexIds = collectVertexIds(m, otherIds)
  const moves = new Map<string, Vec3>()
  for (const vid of vertexIds) {
    const pos = getVertexPos(m, vid)
    moves.set(vid, vec3Add(pos, delta))
  }

  return moveVertices(m, moves)
}

// ─── Rotate ───────────────────────────────────────────────────────────────────

/**
 * Rotate selected entities around an axis by angle (radians).
 */
export function rotateSelection(
  model: SceneModel,
  selectedIds: string[],
  center: Vec3,
  axis: Vec3,
  angle: number,
): SceneModel {
  const { instanceIds, otherIds } = splitInstanceIds(model, selectedIds)
  let m = rotateInstances(model, instanceIds, center, axis, angle)

  // Selected section planes rotate origin AND normal about the axis.
  const nAxis = vec3Normalize(axis)
  m = transformSelectedSectionPlanes(
    m,
    selectedIds,
    (origin) => rotatePoint(origin, center, nAxis, angle),
    (normal) => rotatePoint(normal, [0, 0, 0], nAxis, angle),
  )

  const vertexIds = collectVertexIds(m, otherIds)
  const normalizedAxis = vec3Normalize(axis)
  const moves = new Map<string, Vec3>()

  for (const vid of vertexIds) {
    const pos = getVertexPos(m, vid)
    const rotated = rotatePoint(pos, center, normalizedAxis, angle)
    moves.set(vid, rotated)
  }

  return moveVertices(m, moves)
}

export function rotatePoint(point: Vec3, center: Vec3, axis: Vec3, angle: number): Vec3 {
  const p = vec3Sub(point, center)
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const [ax, ay, az] = axis
  // Rodrigues' rotation formula
  const rotated: Vec3 = [
    p[0] * (cos + ax * ax * (1 - cos)) + p[1] * (ax * ay * (1 - cos) - az * sin) + p[2] * (ax * az * (1 - cos) + ay * sin),
    p[0] * (ay * ax * (1 - cos) + az * sin) + p[1] * (cos + ay * ay * (1 - cos)) + p[2] * (ay * az * (1 - cos) - ax * sin),
    p[0] * (az * ax * (1 - cos) - ay * sin) + p[1] * (az * ay * (1 - cos) + ax * sin) + p[2] * (cos + az * az * (1 - cos)),
  ]
  return vec3Add(rotated, center)
}

// ─── Copy (Ctrl-modified Move / Rotate) ──────────────────────────────────────

export interface CopySelectionResult {
  model: SceneModel
  /** Selected copies, including any shared boundary ids, once each. */
  newIds: string[]
  error?: string
}

interface CopyArray {
  kind: 'repeat' | 'divide'
  n: number
}

/** Expand the original selection once. All copies share one immutable write
 * and weld against both the original model and earlier array placements. */
function copySelectionTransformed(
  model: SceneModel,
  selectedIds: string[],
  array: CopyArray | undefined,
  pointAt: (factor: number) => ((p: Vec3) => Vec3) | null,
  matrixAt: (factor: number) => Matrix4,
): CopySelectionResult {
  const n = array?.n ?? 1
  const { faceIds, edgeIds, vertexIds, explicitVertices, instanceIds } = expandGeometrySelection(model, selectedIds)
  const records = faceIds.size + edgeIds.size + vertexIds.size + instanceIds.size
  if (!records) return { model, newIds: [] }
  const limit = Math.floor(EDITABLE_RECORDS / records)
  if (!limit) return { model, newIds: [], error: `Select at most ${EDITABLE_RECORDS.toLocaleString()} records to copy.` }
  if (!Number.isSafeInteger(n) || n < 1 || n > limit) {
    return { model, newIds: [], error: `Choose a whole count from 1 to ${limit.toLocaleString()} for this selection.` }
  }

  const instances = [...instanceIds].map(id => model.componentInstances[id])
  if (instances.length) {
    const current = assertComponentGraph(model.componentDefinitions, model.componentInstances)
    const selected = Object.fromEntries(instances.map(i => [i.id, i]))
    const added = assertComponentGraph(model.componentDefinitions, selected)
    if (current + n * added > MAX_EXPANDED_INSTANCES) {
      return { model, newIds: [], error: `This copy would exceed ${MAX_EXPANDED_INSTANCES.toLocaleString()} component placements.` }
    }
  }

  const transforms: ((p: Vec3) => Vec3)[] = []
  const instanceCopies: string[] = []
  const componentInstances = instances.length ? { ...model.componentInstances } : model.componentInstances
  const scratch = new Matrix4()
  for (let k = 1; k <= n; k++) {
    const factor = array?.kind === 'divide' ? k / n : k
    const transform = pointAt(factor)
    // A full revolution closes a radial pattern. Further turns retrace it.
    if (!transform) break
    if (vertexIds.size) transforms.push(transform)
    if (!instances.length) continue
    const world = matrixAt(factor)
    for (const instance of instances) {
      const id = genId()
      const transform = scratch.fromArray(instance.transform).premultiply(world).toArray()
      if (!transform.every(Number.isFinite)) return { model, newIds: [], error: 'Copy coordinates are too large.' }
      componentInstances[id] = { ...instance, id, transform }
      instanceCopies.push(id)
    }
  }

  const merged = mergeGeometry(model, {
    vertices: [...vertexIds].map(id => model.vertices[id]).filter(Boolean),
    edges: [...edgeIds].map(id => model.edges[id]),
    faces: [...faceIds].map(id => model.faces[id]),
  }, transforms, id => explicitVertices.has(id))
  const result = instanceCopies.length ? { ...merged.model, componentInstances } : merged.model
  if (result === model) return { model, newIds: [] }
  const ids = transforms.length > 1 ? [...new Set(merged.newIds)] : merged.newIds
  return { model: result, newIds: instanceCopies.length ? ids.concat(instanceCopies) : ids }
}

/** Copy the selection and move the copies by delta (Ctrl+Move). */
export function copyMoveSelection(
  model: SceneModel, selectedIds: string[], delta: Vec3, array?: CopyArray,
): CopySelectionResult {
  const max = array?.kind === 'repeat' ? array.n : 1
  if (!delta.every(v => Number.isFinite(v * max)) || !delta.some(Boolean)) return { model, newIds: [] }
  return copySelectionTransformed(
    model, selectedIds, array,
    factor => {
      const offset = vec3Scale(delta, factor)
      return p => vec3Add(p, offset)
    },
    factor => new Matrix4().makeTranslation(...vec3Scale(delta, factor)),
  )
}

/** Copy the selection and rotate the copies (Ctrl+Rotate). */
export function copyRotateSelection(
  model: SceneModel,
  selectedIds: string[],
  center: Vec3,
  axis: Vec3,
  angle: number,
  array?: CopyArray,
): CopySelectionResult {
  const n = vec3Normalize(axis)
  const max = array?.kind === 'repeat' ? array.n : 1
  if (!Number.isFinite(angle * max) || !center.every(Number.isFinite) || !n.every(Number.isFinite) || !n.some(Boolean)) {
    return { model, newIds: [] }
  }
  return copySelectionTransformed(
    model, selectedIds, array,
    factor => {
      const radians = angle * factor
      if (Math.abs(Math.sin(radians / 2)) < 1e-12) return null
      return p => rotatePoint(p, center, n, radians)
    },
    factor => new Matrix4().makeTranslation(...center)
      .multiply(new Matrix4().makeRotationAxis(new Vector3(...n), angle * factor))
      .multiply(new Matrix4().makeTranslation(-center[0], -center[1], -center[2])),
  )
}

// ─── Scale ────────────────────────────────────────────────────────────────────

/**
 * Scale selected entities from a center point.
 */
export function scaleSelection(
  model: SceneModel,
  selectedIds: string[],
  center: Vec3,
  scaleX: number,
  scaleY: number,
  scaleZ: number,
): SceneModel {
  const { instanceIds, otherIds } = splitInstanceIds(model, selectedIds)
  let m = scaleInstances(model, instanceIds, center, scaleX, scaleY, scaleZ)

  const vertexIds = collectVertexIds(m, otherIds)

  const moves = new Map<string, Vec3>()
  for (const vid of vertexIds) {
    const pos = getVertexPos(m, vid)
    const scaled: Vec3 = [
      center[0] + (pos[0] - center[0]) * scaleX,
      center[1] + (pos[1] - center[1]) * scaleY,
      center[2] + (pos[2] - center[2]) * scaleZ,
    ]
    moves.set(vid, scaled)
  }

  return moveVertices(m, moves)
}

// ─── Offset Face ──────────────────────────────────────────────────────────────

/**
 * Expanding an island takes area from its host. Its parent hole must grow
 * with it, without crossing another cutout or painting over adjacent faces.
 * A face already inside the original perimeter is unaffected by the rim.
 */
function outsetHost(
  model: SceneModel, face: Face, source: Vec3[], offset: Vec3[], normal: Vec3,
): { face: Face; index: number } | null | false {
  let host: { face: Face; index: number } | null = null
  let key: string | undefined
  for (const other of overlappingFaces(model, offset)) {
    if (other.id === face.id || Math.abs(vec3Dot(normal, other.normal)) < 0.999999) continue
    const points = resolveLoopPositions(model, other.vertices)
    if (!points || !points.every(p => Math.abs(vec3Dot(normal, vec3Sub(p, source[0]))) < 1e-4)) continue
    const relation = loopRelation(offset, points, normal)
    if (relation === 'disjoint') continue
    if (relation === 'contact') return false
    if (relation === 'contains') {
      if (loopRelation(points, source, normal) !== 'inside') return false
      continue
    }

    // A more distant ancestor can contain both contours in a larger hole.
    let clear = false
    for (const [index, loop] of (other.holes ?? []).entries()) {
      key ??= canonicalCycleKey(face.vertices)
      if (canonicalCycleKey(loop) === key) {
        if (host || model.layers[other.layerId]?.locked) return false
        host = { face: other, index }
        clear = true
        continue
      }
      const hole = resolveLoopPositions(model, loop)
      if (!hole) return false
      const holeRelation = loopRelation(offset, hole, normal)
      if (holeRelation === 'inside') clear = true
      else if (holeRelation !== 'disjoint') return false
    }
    if (!clear) return false
  }
  return host
}

/**
 * Offset the outside perimeter, positive outward. Each side of the new
 * contour is one editable face. A collapsing, self-intersecting or touching
 * contour would require polygon clipping, so leave the original intact.
 */
export function offsetFaceComplete(model: SceneModel, faceId: string, distance: number): SceneModel {
  const face = model.faces[faceId]
  if (!face || !Number.isFinite(distance) || distance === 0) return model
  const points = resolveLoopPositions(model, face.vertices)
  if (!points || points.length < 3 || !arePointsCoplanar(points)) return model

  const n = points.length
  const normal = polygonNormal(points)
  const directions = points.map((p, i) => vec3Normalize(vec3Sub(points[(i + 1) % n], p)))
  const outward = directions.map(d => vec3Cross(d, normal))
  const offset: Vec3[] = []
  for (let i = 0; i < n; i++) {
    const previous = outward[(i + n - 1) % n]
    const bisector = vec3Add(previous, outward[i])
    const denominator = vec3Dot(bisector, previous)
    if (denominator <= 1e-10) return model
    const point = vec3Add(points[i], vec3Scale(bisector, distance / denominator))
    if (!point.every(Number.isFinite)) return model
    offset.push(point)
  }

  // Even a simple contour can have turned inside out past a local collapse.
  for (let i = 0; i < n; i++) {
    const edge = vec3Sub(offset[(i + 1) % n], offset[i])
    if (vec3Dot(edge, directions[i]) <= 1e-8) return model
  }
  const inset = distance < 0
  if (boundariesIntersect(offset, normal) ||
      loopRelation(offset, points, normal) !== (inset ? 'inside' : 'contains')) return model

  const coreHoles: string[][] = []
  const rimHoles: string[][] = []
  if (inset) {
    for (const loop of face.holes ?? []) {
      const hole = resolveLoopPositions(model, loop)
      if (!hole) return model
      const relation = loopRelation(hole, offset, normal)
      if (relation === 'inside') coreHoles.push(loop)
      else if (relation === 'disjoint') rimHoles.push(loop)
      else return model
    }
  }
  const host = inset ? null : outsetHost(model, face, points, offset, normal)
  if (host === false) return model

  let ids: string[] = []
  const result = appendGeometry(model, add => {
    ids = offset.map(p => add.vertex(p))
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      const edge = findEdge(model, face.vertices[i], face.vertices[j])
      add.edge(ids[i], ids[j], edge ?? { layerId: face.layerId })
    }
    add.face(ids, { ...face, holes: inset ? coreHoles : [face.vertices] })
  })
  // appendGeometry allocated a new faces dictionary for the added face.
  if (inset) result.faces[faceId] = { ...face, holes: [...rimHoles, ids] }
  else if (host) {
    const holes = host.face.holes!.map((loop, i) => i === host.index ? ids : loop)
    result.faces[host.face.id] = { ...host.face, holes }
  }
  return result
}

// ─── Selection Bounds ─────────────────────────────────────────────────────────

export interface BoundingBox {
  min: Vec3
  max: Vec3
  center: Vec3
  size: Vec3
}

export function getSelectionBounds(model: SceneModel, selectedIds: string[]): BoundingBox | null {
  const { instanceIds, otherIds } = splitInstanceIds(model, selectedIds)
  const vertexIds = collectVertexIds(model, otherIds)
  if (vertexIds.size === 0 && instanceIds.length === 0) return null

  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

  for (const vid of vertexIds) {
    const v = model.vertices[vid]
    if (!v) continue
    minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x)
    minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y)
    minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z)
  }

  for (const iid of instanceIds) {
    for (const p of getInstanceWorldVertexPositions(model, iid)) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0])
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1])
      minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2])
    }
  }

  if (!Number.isFinite(minX)) return null

  const min: Vec3 = [minX, minY, minZ]
  const max: Vec3 = [maxX, maxY, maxZ]
  const center: Vec3 = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
  const size: Vec3 = [maxX - minX, maxY - minY, maxZ - minZ]

  return { min, max, center, size }
}

export function getModelBounds(model: SceneModel): BoundingBox | null {
  const allIds = [...Object.keys(model.vertices), ...Object.keys(model.componentInstances)]
  if (allIds.length === 0) return null
  return getSelectionBounds(model, allIds)
}

// ─── Model Rescale (Tape Measure) ─────────────────────────────────────────────

/**
 * Uniformly scale the ENTIRE model about the world origin by `factor`:
 * root soup vertices, every component definition's local geometry, every
 * instance transform's translation (root and nested — rotation/scale parts of
 * the matrices are untouched, which is exact for a uniform scale about the
 * origin), and guide positions. Face normals are unchanged by a positive
 * uniform scale. Used by the tape-measure "measure two points, type a new
 * length" rescale. `factor` must be finite and > 0.
 */
export function scaleEntireModel(model: SceneModel, factor: number): SceneModel {
  if (!Number.isFinite(factor) || factor <= 0) return model

  const scaleVertexDict = <V extends { x: number; y: number; z: number }>(dict: Record<string, V>): Record<string, V> =>
    Object.fromEntries(
      Object.entries(dict).map(([id, v]) => [id, { ...v, x: v.x * factor, y: v.y * factor, z: v.z * factor }]),
    )

  const scaleInstanceDict = <I extends { transform: number[] }>(dict: Record<string, I>): Record<string, I> =>
    Object.fromEntries(
      Object.entries(dict).map(([id, inst]) => {
        const t = inst.transform.slice()
        t[12] *= factor
        t[13] *= factor
        t[14] *= factor
        return [id, { ...inst, transform: t }]
      }),
    )

  const componentDefinitions = Object.fromEntries(
    Object.entries(model.componentDefinitions).map(([id, def]) => [
      id,
      {
        ...def,
        geometry: {
          ...def.geometry,
          vertices: scaleVertexDict(def.geometry.vertices),
          ...(def.geometry.instances ? { instances: scaleInstanceDict(def.geometry.instances) } : {}),
        },
      },
    ]),
  )

  const guides = Object.fromEntries(
    Object.entries(model.guides).map(([id, g]) => {
      if (g.type === 'point') {
        return [id, {
          ...g,
          x: g.x * factor,
          y: g.y * factor,
          z: g.z * factor,
          ...(g.anchor ? { anchor: [g.anchor[0] * factor, g.anchor[1] * factor, g.anchor[2] * factor] as Vec3 } : {}),
        }]
      }
      return [id, {
        ...g,
        origin: [g.origin[0] * factor, g.origin[1] * factor, g.origin[2] * factor] as Vec3,
      }]
    }),
  )

  // Section plane origins scale about the world origin too (normals unchanged).
  const sectionPlanes = Object.fromEntries(
    Object.entries(model.sectionPlanes ?? {}).map(([id, sp]) => [
      id,
      { ...sp, origin: [sp.origin[0] * factor, sp.origin[1] * factor, sp.origin[2] * factor] as Vec3 },
    ]),
  )

  // Annotation points scale about the world origin too.
  const scaleVec = (v: Vec3): Vec3 => [v[0] * factor, v[1] * factor, v[2] * factor]
  const annotations = Object.fromEntries(
    Object.entries(model.annotations ?? {}).map(([id, ann]) => [
      id,
      ann.kind === 'dimension'
        ? { ...ann, a: scaleVec(ann.a), b: scaleVec(ann.b), offset: scaleVec(ann.offset) }
        : { ...ann, anchor: scaleVec(ann.anchor) },
    ]),
  )

  return {
    ...model,
    vertices: scaleVertexDict(model.vertices),
    componentDefinitions,
    componentInstances: scaleInstanceDict(model.componentInstances),
    guides,
    sectionPlanes,
    annotations,
    // Custom drawing axes: the origin rides the rescale, directions unchanged.
    ...(model.axes ? { axes: { ...model.axes, origin: scaleVec(model.axes.origin) } } : {}),
  }
}
