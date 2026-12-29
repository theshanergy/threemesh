/**
 * Operations — higher-level geometry operations like push/pull, offset, move.
 */

import type { SceneModel, Edge, Vec3 } from '@/types'
import {
  addVertex,
  addEdge,
  addFace,
  removeFace,
  reverseFace,
  findEdge,
  removeOrphanedVertices,
  getOrCreateVertex,
  getVertexPos,
  getFaceVertexPositions,
  moveVertices,
  mapFaceHoles,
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
  pointInPlanarPolygon,
} from '@/utils/math3d'
import {
  translateInstances,
  rotateInstances,
  scaleInstances,
  getInstanceWorldVertexPositions,
  duplicateInstance,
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

/** Orientation/rotation-independent key used only to discard coincident faces. */
function cycleKey(loop: string[]): string {
  if (loop.length === 0) return ''
  const variants: string[] = []
  for (const source of [loop, [...loop].reverse()]) {
    for (let i = 0; i < source.length; i++) {
      variants.push([...source.slice(i), ...source.slice(0, i)].join('\u0000'))
    }
  }
  variants.sort()
  return variants[0]
}

function vertexPairKey(v1: string, v2: string): string {
  return v1 < v2 ? `${v1}|${v2}` : `${v2}|${v1}`
}

function faceCycleKey(outer: string[], holes: string[][] = []): string {
  return `${cycleKey(outer)}::${holes.map(cycleKey).sort().join('::')}`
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
      stack.push(...(adjacency.get(candidateId) ?? []))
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

  const normal = face.normal as Vec3
  const offset = vec3Scale(normal, distance)
  const originalVerts = face.vertices

  // Determine this against the ORIGINAL model in one adjacency pass. A face
  // is a movable solid cap when every boundary edge meets a non-coplanar wall
  // and no boundary vertex is shared with another coplanar face. Shared
  // coplanar vertices must stay fixed or the neighboring region deforms.
  const boundaryLoops = [originalVerts, ...(face.holes ?? [])]
  const boundaryVertexIds = boundaryLoops.flat()
  const boundaryVertices = new Set(boundaryVertexIds)
  const boundaryEdges = new Set<string>()
  for (const loop of boundaryLoops) {
    for (let i = 0; i < loop.length; i++) {
      boundaryEdges.add(vertexPairKey(loop[i], loop[(i + 1) % loop.length]))
    }
  }

  let hasCoplanarNeighbor = false
  const supportedBoundaryEdges = new Set<string>()
  for (const other of Object.values(model.faces)) {
    if (other.id === faceId) continue
    const alignment = Math.abs(vec3Dot(other.normal as Vec3, normal))
    const otherLoops = [other.vertices, ...(other.holes ?? [])]
    if (alignment >= 0.999) {
      if (otherLoops.some(loop => loop.some(id => boundaryVertices.has(id)))) {
        hasCoplanarNeighbor = true
      }
      continue
    }
    for (const loop of otherLoops) {
      for (let i = 0; i < loop.length; i++) {
        const key = vertexPairKey(loop[i], loop[(i + 1) % loop.length])
        if (boundaryEdges.has(key)) supportedBoundaryEdges.add(key)
      }
    }
  }
  const isVolumeCap = !hasCoplanarNeighbor &&
    [...boundaryEdges].every(key => supportedBoundaryEdges.has(key))

  if (isVolumeCap) {
    const vertexIds = new Set(boundaryVertexIds)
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

  let m = model
  const points = getFaceVertexPositions(model, face)
  const newVertexIds: string[] = []
  const n = originalVerts.length

  // P2.11 (SketchUp parity): extruding a curve keeps the surface smooth.
  // Boundary edge i of the source face (originalVerts[i] → [i+1]) passes its
  // soft/smooth/curve flags to the corresponding new top edge, and the
  // VERTICAL side edge at vertex i becomes soft+smooth when BOTH boundary
  // edges meeting at that vertex are curve-like (drawn curve segment, soft
  // or smooth) — so cylinder walls smooth while corners where an arc meets
  // a straight edge stay hard.
  const srcEdges: (Edge | undefined)[] = originalVerts.map((v1, i) =>
    findEdge(model, v1, originalVerts[(i + 1) % n]),
  )
  const isCurve = (e: Edge | undefined): boolean => !!e && (e.soft || e.smooth || !!e.curve)
  const verticalSmooth = (i: number): boolean =>
    isCurve(srcEdges[(i - 1 + n) % n]) && isCurve(srcEdges[i])

  // Create new vertices offset from original
  for (const pos of points) {
    const newPos = vec3Add(pos, offset)
    const [newModel, newId] = addVertex(m, newPos[0], newPos[1], newPos[2])
    m = newModel
    newVertexIds.push(newId)
  }

  // Create edges for new top face (inherit source boundary edge flags)
  for (let i = 0; i < newVertexIds.length; i++) {
    const a = newVertexIds[i]
    const b = newVertexIds[(i + 1) % newVertexIds.length]
    const [newModel] = addEdge(m, a, b, {
      layerId: face.layerId,
      soft: srcEdges[i]?.soft ?? false,
      smooth: srcEdges[i]?.smooth ?? false,
      curve: srcEdges[i]?.curve ?? false,
    })
    m = newModel
  }

  // Create side faces for each edge of original face
  for (let i = 0; i < originalVerts.length; i++) {
    const v1 = originalVerts[i]
    const v2 = originalVerts[(i + 1) % originalVerts.length]
    const v3 = newVertexIds[(i + 1) % newVertexIds.length]
    const v4 = newVertexIds[i]

    // Create side edges (soft+smooth along smooth curve walls — see above)
    const s1 = verticalSmooth(i)
    const s2 = verticalSmooth((i + 1) % n)
    const [m1] = addEdge(m, v1, v4, { layerId: face.layerId, soft: s1, smooth: s1 })
    m = m1
    const [m2] = addEdge(m, v2, v3, { layerId: face.layerId, soft: s2, smooth: s2 })
    m = m2

    // Reverse side winding when pulling so normals always point outward.
    const sideVerts = distance > 0 ? [v1, v2, v3, v4] : [v1, v4, v3, v2]
    const [m3] = addFace(m, sideVerts, { materialId: face.materialId, layerId: face.layerId })
    m = m3
  }

  // P0.4 hole support: extrude every hole ring too (doughnut walls) and
  // carry the holes onto the new top cap. Hole loop winding is arbitrary in
  // the data model, so each ring is first normalized to the OUTER loop's
  // winding (loop normal parallel to the face normal); hole walls then wind
  // OPPOSITE the outer walls so their normals face into the cavity (outward
  // from the solid material).
  const holeLoops = (face.holes ?? []).filter(
    loop => loop.length >= 3 && loop.every(v => !!model.vertices[v]),
  )
  const topHoleLoops: string[][] = []
  for (const rawLoop of holeLoops) {
    const rawPts = rawLoop.map(v => getVertexPos(model, v))
    const sameWinding = vec3Dot(polygonNormal(rawPts), normal) > 0
    const ring = sameWinding ? rawLoop : [...rawLoop].reverse()
    const hn = ring.length

    const srcHoleEdges: (Edge | undefined)[] = ring.map((v1, i) =>
      findEdge(model, v1, ring[(i + 1) % hn]),
    )
    const holeVerticalSmooth = (i: number): boolean =>
      isCurve(srcHoleEdges[(i - 1 + hn) % hn]) && isCurve(srcHoleEdges[i])

    // Offset ring vertices
    const topIds: string[] = []
    for (const vid of ring) {
      const p = vec3Add(getVertexPos(m, vid), offset)
      const [nm, nid] = addVertex(m, p[0], p[1], p[2])
      m = nm
      topIds.push(nid)
    }

    // Top hole-ring edges (inherit source ring edge flags)
    for (let i = 0; i < hn; i++) {
      const [nm] = addEdge(m, topIds[i], topIds[(i + 1) % hn], {
        layerId: face.layerId,
        soft: srcHoleEdges[i]?.soft ?? false,
        smooth: srcHoleEdges[i]?.smooth ?? false,
        curve: srcHoleEdges[i]?.curve ?? false,
      })
      m = nm
    }

    // Hole wall faces + vertical edges (smooth along curve rings)
    for (let i = 0; i < hn; i++) {
      const v1 = ring[i]
      const v2 = ring[(i + 1) % hn]
      const v3 = topIds[(i + 1) % hn]
      const v4 = topIds[i]
      const s1 = holeVerticalSmooth(i)
      const s2 = holeVerticalSmooth((i + 1) % hn)
      const [m1] = addEdge(m, v1, v4, { layerId: face.layerId, soft: s1, smooth: s1 })
      m = m1
      const [m2] = addEdge(m, v2, v3, { layerId: face.layerId, soft: s2, smooth: s2 })
      m = m2
      const sideVerts = distance > 0 ? [v1, v4, v3, v2] : [v1, v2, v3, v4]
      const [m3] = addFace(m, sideVerts, { materialId: face.materialId, layerId: face.layerId })
      m = m3
    }

    topHoleLoops.push(topIds)
  }

  // Create new top face (reversed winding relative to original), carrying
  // the extruded hole rings (P0.4).
  const [m4, newFaceId] = addFace(
    m,
    distance > 0 ? [...newVertexIds] : [...newVertexIds].reverse(),
    { materialId: face.materialId, layerId: face.layerId, holes: topHoleLoops },
  )
  m = m4

  // A standalone face becomes the far cap of the new solid. Keep it, but when
  // pulling (distance > 0) flip it so its normal points outward, away from the
  // extrusion. Existing solid caps returned through the move branch above.
  if (distance > 0) {
    // Pulling: the original face now bounds the solid from behind — flip its
    // winding so the normal points outward (opposite the pull direction).
    // Pushing (distance < 0) leaves it as the near cap, already outward.
    m = reverseFace(m, faceId)
  }

  return { model: m, newFaceId, movedVertexIds: [...newVertexIds, ...topHoleLoops.flat()] }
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
  /** Ids of the copies: new faces, edges, standalone vertices and instances. */
  newIds: string[]
}

/**
 * Duplicate the selected entities with fresh ids, placing the copies at
 * positions produced by `xformPoint`. SketchUp copy semantics: a face brings
 * its bounding edges and vertices; an edge brings its endpoints. Copied
 * vertices weld with any existing vertex at the destination position
 * (getOrCreateVertex) and copied edges dedupe against existing edges — the
 * normal commit path. Component instances are duplicated and handed to
 * `xformInstances` for their transform.
 */
function copySelectionTransformed(
  model: SceneModel,
  selectedIds: string[],
  xformPoint: (p: Vec3) => Vec3,
  xformInstances: (m: SceneModel, newInstanceIds: string[]) => SceneModel,
): CopySelectionResult {
  const { instanceIds, otherIds } = splitInstanceIds(model, selectedIds)

  // Expand the soup selection: faces bring edges + vertices, edges bring vertices.
  const faceIds = new Set<string>()
  const edgeIds = new Set<string>()
  const vertexIds = new Set<string>()
  const bareVertexIds = new Set<string>()
  for (const id of otherIds) {
    if (model.faces[id]) faceIds.add(id)
    else if (model.edges[id]) edgeIds.add(id)
    else if (model.vertices[id]) {
      vertexIds.add(id)
      bareVertexIds.add(id)
    }
  }
  for (const fid of faceIds) {
    const face = model.faces[fid]
    // Outer boundary AND hole rings (P0.4) — a copied holed face brings its
    // hole boundary geometry so the copy keeps the hole.
    for (const loop of [face.vertices, ...(face.holes ?? [])]) {
      for (let i = 0; i < loop.length; i++) {
        vertexIds.add(loop[i])
        const e = findEdge(model, loop[i], loop[(i + 1) % loop.length])
        if (e) edgeIds.add(e.id)
      }
    }
  }
  for (const eid of edgeIds) {
    const e = model.edges[eid]
    if (!e) continue
    vertexIds.add(e.v1)
    vertexIds.add(e.v2)
  }

  let m = model
  const newIds: string[] = []

  const vidMap = new Map<string, string>()
  for (const vid of vertexIds) {
    const v = m.vertices[vid]
    if (!v) continue
    const [nm, nid] = getOrCreateVertex(m, xformPoint([v.x, v.y, v.z]))
    m = nm
    vidMap.set(vid, nid)
    if (bareVertexIds.has(vid)) newIds.push(nid)
  }
  for (const eid of edgeIds) {
    const e = model.edges[eid]
    if (!e) continue
    const v1 = vidMap.get(e.v1)
    const v2 = vidMap.get(e.v2)
    if (!v1 || !v2 || v1 === v2) continue
    const [nm, nid] = addEdge(m, v1, v2, {
      soft: e.soft,
      smooth: e.smooth,
      curve: e.curve,
      layerId: e.layerId,
      hidden: e.hidden,
    })
    m = nm
    newIds.push(nid)
  }
  for (const fid of faceIds) {
    const f = model.faces[fid]
    if (!f) continue
    const mapped = f.vertices.map(v => vidMap.get(v))
    if (mapped.some(v => !v) || new Set(mapped).size < 3) continue
    const [nm, nid] = addFace(m, mapped as string[], {
      materialId: f.materialId,
      layerId: f.layerId,
      hidden: f.hidden,
      reversed: f.reversed,
      // Hole loops follow when their island geometry is part of the copy
      // (P0.4); loops with uncopied vertices are dropped (copy heals solid).
      holes: mapFaceHoles(f, vidMap),
    })
    m = nm
    newIds.push(nid)
  }

  // Instances: duplicate in place, then transform the duplicates.
  const newInstanceIds: string[] = []
  for (const iid of instanceIds) {
    const r = duplicateInstance(m, iid)
    if (!r) continue
    m = r.model
    newInstanceIds.push(r.instanceId)
  }
  m = xformInstances(m, newInstanceIds)
  newIds.push(...newInstanceIds)

  return { model: m, newIds }
}

/** Copy the selection and move the copies by delta (Ctrl+Move). */
export function copyMoveSelection(model: SceneModel, selectedIds: string[], delta: Vec3): CopySelectionResult {
  return copySelectionTransformed(
    model,
    selectedIds,
    p => vec3Add(p, delta),
    (m, ids) => translateInstances(m, ids, delta),
  )
}

/** Copy the selection and rotate the copies (Ctrl+Rotate). */
export function copyRotateSelection(
  model: SceneModel,
  selectedIds: string[],
  center: Vec3,
  axis: Vec3,
  angle: number,
): CopySelectionResult {
  const n = vec3Normalize(axis)
  return copySelectionTransformed(
    model,
    selectedIds,
    p => rotatePoint(p, center, n, angle),
    (m, ids) => rotateInstances(m, ids, center, axis, angle),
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
 * Full offset: removes the original face, creates ring quads and a new inner face.
 */
export function offsetFaceComplete(
  model: SceneModel,
  faceId: string,
  distance: number,
): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model

  const verts = face.vertices
  const points = getFaceVertexPositions(model, face) as Vec3[]
  const normal = face.normal as Vec3
  const n = verts.length

  const offsetPoints: Vec3[] = []
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n]
    const curr = points[i]
    const next = points[(i + 1) % n]

    const d1 = vec3Normalize(vec3Sub(curr, prev))
    const d2 = vec3Normalize(vec3Sub(next, curr))
    const perp1 = vec3Normalize(vec3Cross(d1, normal))
    const perp2 = vec3Normalize(vec3Cross(d2, normal))
    const bisector = vec3Normalize(vec3Add(perp1, perp2))
    const dotP = vec3Dot(bisector, perp1)
    const scaleFactor = Math.abs(dotP) < 0.01 ? distance : distance / dotP
    offsetPoints.push(vec3Add(curr, vec3Scale(bisector, scaleFactor)))
  }

  let m = model
  const innerIds: string[] = []
  for (const pos of offsetPoints) {
    const [nm, id] = addVertex(m, pos[0], pos[1], pos[2])
    m = nm
    innerIds.push(id)
  }

  // Inner loop edges
  for (let i = 0; i < n; i++) {
    const [nm] = addEdge(m, innerIds[i], innerIds[(i + 1) % n], { layerId: face.layerId })
    m = nm
  }

  // Spoke edges
  for (let i = 0; i < n; i++) {
    const [nm] = addEdge(m, verts[i], innerIds[i], { layerId: face.layerId })
    m = nm
  }

  // Ring faces
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    const [nm] = addFace(m, [verts[i], verts[j], innerIds[j], innerIds[i]], {
      materialId: face.materialId,
      layerId: face.layerId,
    })
    m = nm
  }

  // Inner face. P0.4 hole support: hole loops carry over when they remain
  // strictly inside the offset boundary; loops that would touch or cross it
  // are dropped (annotated limitation — matches "offset ignores holes" at
  // aggressive inward offsets rather than producing corrupt geometry).
  let innerHoles: string[][] | undefined
  if (face.holes && face.holes.length > 0) {
    const kept = face.holes.filter(loop =>
      loop.length >= 3 &&
      loop.every(vid => {
        const v = m.vertices[vid]
        return !!v && pointInPlanarPolygon([v.x, v.y, v.z], offsetPoints, normal)
      }),
    )
    innerHoles = kept.length > 0 ? kept : undefined
  }
  const [nm2] = addFace(m, [...innerIds], { materialId: face.materialId, layerId: face.layerId, holes: innerHoles })
  m = nm2

  // Remove original face
  m = removeFace(m, faceId)

  return m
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
