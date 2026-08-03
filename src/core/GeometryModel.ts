/**
 * GeometryModel — low-level CRUD operations on the SceneModel.
 * All functions are pure: they take a model and return a new model.
 * This keeps the model serializable and makes undo/redo simple.
 *
 * Error handling contract: functions silently return the model unchanged on
 * invalid input (missing IDs, degenerate geometry, etc.) rather than throwing.
 * Callers should validate inputs before calling if strict error handling is needed.
 */

import type { SceneModel, Vertex, Edge, Face, Group, Material, Layer, Guide, Vec3 } from '@/types'
import { genId } from '@/utils/id'
import { polygonNormal, vec3Equal, isPointOnSegment } from '@/utils/math3d'

// ─── Model Factory ───────────────────────────────────────────────────────────

export function createEmptyModel(): SceneModel {
  const defaultLayerId = genId()
  const defaultMaterialId = genId()
  return {
    vertices: {},
    edges: {},
    faces: {},
    groups: {},
    componentDefinitions: {},
    componentInstances: {},
    materials: {
      [defaultMaterialId]: {
        id: defaultMaterialId,
        name: 'Default',
        color: '#d4d4d4',
        opacity: 1,
      },
      'color-white': { id: 'color-white', name: 'White', color: '#ffffff', opacity: 1 },
      'color-red': { id: 'color-red', name: 'Red', color: '#cc2200', opacity: 1 },
      'color-green': { id: 'color-green', name: 'Green', color: '#22aa44', opacity: 1 },
      'color-blue': { id: 'color-blue', name: 'Blue', color: '#2244cc', opacity: 1 },
      'color-yellow': { id: 'color-yellow', name: 'Yellow', color: '#ddcc00', opacity: 1 },
      'color-orange': { id: 'color-orange', name: 'Orange', color: '#ee7700', opacity: 1 },
      'color-purple': { id: 'color-purple', name: 'Purple', color: '#8822cc', opacity: 1 },
      'color-cyan': { id: 'color-cyan', name: 'Cyan', color: '#00bbcc', opacity: 1 },
      'color-brown': { id: 'color-brown', name: 'Brown', color: '#774411', opacity: 1 },
      'color-gray': { id: 'color-gray', name: 'Gray', color: '#888888', opacity: 1 },
    },
    layers: {
      [defaultLayerId]: {
        id: defaultLayerId,
        name: 'Layer0',
        visible: true,
        locked: false,
        color: '#000000',
      },
    },
    guides: {},
    activeLayerId: defaultLayerId,
  }
}

// ─── Vertex Operations ───────────────────────────────────────────────────────

export function addVertex(model: SceneModel, x: number, y: number, z: number): [SceneModel, string] {
  const id = genId()
  return [
    { ...model, vertices: { ...model.vertices, [id]: { id, x, y, z } } },
    id,
  ]
}

export function getOrCreateVertex(model: SceneModel, pos: Vec3, eps = 1e-4): [SceneModel, string] {
  // Find existing vertex at this position
  for (const v of Object.values(model.vertices)) {
    if (vec3Equal([v.x, v.y, v.z], pos, eps)) return [model, v.id]
  }
  return addVertex(model, pos[0], pos[1], pos[2])
}

export function removeVertex(model: SceneModel, id: string): SceneModel {
  const { [id]: _, ...vertices } = model.vertices
  // Also remove any edges that use this vertex
  const edges = Object.fromEntries(
    Object.entries(model.edges).filter(([, e]) => e.v1 !== id && e.v2 !== id),
  )
  // Remove faces that use this vertex
  const faces = Object.fromEntries(
    Object.entries(model.faces).filter(([, f]) => !f.vertices.includes(id)),
  )
  return { ...model, vertices, edges, faces }
}

export function moveVertex(model: SceneModel, id: string, newPos: Vec3): SceneModel {
  return {
    ...model,
    vertices: {
      ...model.vertices,
      [id]: { ...model.vertices[id], x: newPos[0], y: newPos[1], z: newPos[2] },
    },
  }
}

// ─── Edge Operations ─────────────────────────────────────────────────────────

export function addEdge(
  model: SceneModel,
  v1: string,
  v2: string,
  opts: Partial<Omit<Edge, 'id' | 'v1' | 'v2'>> = {},
): [SceneModel, string] {
  // Check for existing edge between these vertices
  for (const e of Object.values(model.edges)) {
    if ((e.v1 === v1 && e.v2 === v2) || (e.v1 === v2 && e.v2 === v1)) return [model, e.id]
  }
  const id = genId()
  const edge: Edge = {
    id,
    v1,
    v2,
    soft: opts.soft ?? false,
    smooth: opts.smooth ?? false,
    layerId: opts.layerId ?? model.activeLayerId,
    hidden: opts.hidden ?? false,
  }
  return [{ ...model, edges: { ...model.edges, [id]: edge } }, id]
}

export function removeEdge(model: SceneModel, id: string): SceneModel {
  const { [id]: _, ...edges } = model.edges
  // Also remove faces that reference this edge
  const removedEdge = model.edges[id]
  if (!removedEdge) return { ...model, edges }
  const faces = Object.fromEntries(
    Object.entries(model.faces).filter(([, f]) => {
      const verts = f.vertices
      for (let i = 0; i < verts.length; i++) {
        const a = verts[i]
        const b = verts[(i + 1) % verts.length]
        if (
          (a === removedEdge.v1 && b === removedEdge.v2) ||
          (a === removedEdge.v2 && b === removedEdge.v1)
        ) return false
      }
      return true
    }),
  )
  return removeOrphanedVertices({ ...model, edges, faces })
}

export function findEdge(model: SceneModel, v1: string, v2: string): Edge | undefined {
  return Object.values(model.edges).find(
    e => (e.v1 === v1 && e.v2 === v2) || (e.v1 === v2 && e.v2 === v1),
  )
}

// ─── Face Operations ─────────────────────────────────────────────────────────

export function addFace(
  model: SceneModel,
  vertexIds: string[],
  opts: Partial<Omit<Face, 'id' | 'vertices' | 'normal'>> = {},
): [SceneModel, string] {
  if (vertexIds.length < 3) throw new Error('Face requires at least 3 vertices')

  // Compute normal
  const points = vertexIds.map(id => {
    const v = model.vertices[id]
    return [v.x, v.y, v.z] as Vec3
  })
  const normal = polygonNormal(points)

  const id = genId()
  const face: Face = {
    id,
    vertices: vertexIds,
    normal: [normal[0], normal[1], normal[2]],
    materialId: opts.materialId ?? null,
    layerId: opts.layerId ?? model.activeLayerId,
    hidden: opts.hidden ?? false,
    reversed: opts.reversed ?? false,
  }
  return [{ ...model, faces: { ...model.faces, [id]: face } }, id]
}

export function removeFace(model: SceneModel, id: string): SceneModel {
  const { [id]: _, ...faces } = model.faces
  return { ...model, faces }
}

export function setFaceMaterial(model: SceneModel, faceId: string, materialId: string | null): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model
  return { ...model, faces: { ...model.faces, [faceId]: { ...face, materialId } } }
}

export function updateFaceNormal(model: SceneModel, faceId: string): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model
  const points = face.vertices.map(id => {
    const v = model.vertices[id]
    return [v.x, v.y, v.z] as Vec3
  })
  const normal = polygonNormal(points)
  return {
    ...model,
    faces: {
      ...model.faces,
      [faceId]: { ...face, normal: [normal[0], normal[1], normal[2]] },
    },
  }
}

/**
 * Reverse a face's winding order (and thus its normal).
 * Reversing vertex order negates the normal, so we flip it directly.
 */
export function reverseFace(model: SceneModel, faceId: string): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model
  const [nx, ny, nz] = face.normal
  return {
    ...model,
    faces: {
      ...model.faces,
      [faceId]: {
        ...face,
        vertices: [...face.vertices].reverse(),
        normal: [-nx, -ny, -nz],
        reversed: !face.reversed,
      },
    },
  }
}

// ─── Material Operations ──────────────────────────────────────────────────────

export function addMaterial(model: SceneModel, mat: Omit<Material, 'id'>): [SceneModel, string] {
  const id = genId()
  const material: Material = { ...mat, id }
  return [{ ...model, materials: { ...model.materials, [id]: material } }, id]
}

export function updateMaterial(model: SceneModel, id: string, updates: Partial<Material>): SceneModel {
  const mat = model.materials[id]
  if (!mat) return model
  return { ...model, materials: { ...model.materials, [id]: { ...mat, ...updates } } }
}

export function removeMaterial(model: SceneModel, id: string): SceneModel {
  const { [id]: _, ...materials } = model.materials
  // Reset faces that used this material
  const faces = Object.fromEntries(
    Object.entries(model.faces).map(([fid, f]) => [
      fid,
      f.materialId === id ? { ...f, materialId: null } : f,
    ]),
  )
  return { ...model, materials, faces }
}

// ─── Layer Operations ─────────────────────────────────────────────────────────

export function addLayer(model: SceneModel, name: string): [SceneModel, string] {
  const id = genId()
  const layer: Layer = { id, name, visible: true, locked: false, color: '#000000' }
  return [{ ...model, layers: { ...model.layers, [id]: layer } }, id]
}

export function updateLayer(model: SceneModel, id: string, updates: Partial<Layer>): SceneModel {
  const layer = model.layers[id]
  if (!layer) return model
  return { ...model, layers: { ...model.layers, [id]: { ...layer, ...updates } } }
}

export function removeLayer(model: SceneModel, id: string): SceneModel {
  if (Object.keys(model.layers).length <= 1) return model // must have at least one layer
  const { [id]: _, ...layers } = model.layers
  const newActiveLayerId =
    model.activeLayerId === id ? Object.keys(layers)[0] : model.activeLayerId
  return { ...model, layers, activeLayerId: newActiveLayerId }
}

// ─── Guide Operations ─────────────────────────────────────────────────────────

export function addGuide(model: SceneModel, guide: Omit<Guide, 'id'>): [SceneModel, string] {
  const id = genId()
  const g = { ...guide, id } as Guide
  return [{ ...model, guides: { ...model.guides, [id]: g } }, id]
}

export function removeGuide(model: SceneModel, id: string): SceneModel {
  const { [id]: _, ...guides } = model.guides
  return { ...model, guides }
}

export function clearGuides(model: SceneModel): SceneModel {
  return { ...model, guides: {} }
}

// ─── Batch Operations ─────────────────────────────────────────────────────────

export function removeEntities(model: SceneModel, ids: string[]): SceneModel {
  let m = model
  const idSet = new Set(ids)
  const vertices = Object.fromEntries(Object.entries(m.vertices).filter(([id]) => !idSet.has(id)))
  const edges = Object.fromEntries(
    Object.entries(m.edges).filter(([id, e]) => !idSet.has(id) && !idSet.has(e.v1) && !idSet.has(e.v2)),
  )
  const removedEdgeIds = new Set(
    Object.keys(m.edges).filter(id => {
      const e = m.edges[id]
      return idSet.has(id) || idSet.has(e.v1) || idSet.has(e.v2)
    }),
  )
  const faces = Object.fromEntries(
    Object.entries(m.faces).filter(([id, f]) => {
      if (idSet.has(id)) return false
      if (f.vertices.some(vid => idSet.has(vid))) return false
      // Check if face uses a removed edge
      for (let i = 0; i < f.vertices.length; i++) {
        const a = f.vertices[i]
        const b = f.vertices[(i + 1) % f.vertices.length]
        const edge = findEdge(m, a, b)
        if (edge && removedEdgeIds.has(edge.id)) return false
      }
      return true
    }),
  )
  return removeOrphanedVertices({ ...m, vertices, edges, faces })
}

export function moveVertices(model: SceneModel, moves: Map<string, Vec3>): SceneModel {
  const vertices = { ...model.vertices }
  for (const [id, pos] of moves) {
    if (vertices[id]) {
      vertices[id] = { ...vertices[id], x: pos[0], y: pos[1], z: pos[2] }
    }
  }
  // Recompute normals for affected faces
  const affectedFaceIds = new Set<string>()
  for (const [id] of moves) {
    for (const face of Object.values(model.faces)) {
      if (face.vertices.includes(id)) affectedFaceIds.add(face.id)
    }
  }
  let newModel = { ...model, vertices }
  for (const faceId of affectedFaceIds) {
    newModel = updateFaceNormal(newModel, faceId)
  }
  return newModel
}

// ─── Orphan Cleanup ───────────────────────────────────────────────────────────

/** Remove vertices that are not referenced by any edge or face. */
export function removeOrphanedVertices(model: SceneModel): SceneModel {
  const referencedVertexIds = new Set<string>()
  for (const edge of Object.values(model.edges)) {
    referencedVertexIds.add(edge.v1)
    referencedVertexIds.add(edge.v2)
  }
  for (const face of Object.values(model.faces)) {
    for (const vid of face.vertices) {
      referencedVertexIds.add(vid)
    }
  }
  const vertices = Object.fromEntries(
    Object.entries(model.vertices).filter(([id]) => referencedVertexIds.has(id)),
  )
  return { ...model, vertices }
}

// ─── Edge Split ───────────────────────────────────────────────────────────────

/**
 * Insert midVertexId between the two endpoints of an existing edge.
 * Removes the original edge, adds two new half-edges, and inserts
 * the mid-vertex into every face that contained the original edge.
 * The mid-vertex must already exist in model.vertices.
 */
export function splitEdgeAtVertex(
  model: SceneModel,
  edgeId: string,
  midVertexId: string,
): SceneModel {
  const edge = model.edges[edgeId]
  if (!edge) return model
  const { v1, v2 } = edge

  // Guard: if the mid-vertex is already an endpoint, nothing to split
  if (midVertexId === v1 || midVertexId === v2) return model

  // Remove original edge
  const { [edgeId]: _removed, ...edges } = model.edges
  let m: SceneModel = { ...model, edges }

  // Add two replacement half-edges (inherit soft/smooth/layer)
  const [m1] = addEdge(m, v1, midVertexId, { soft: edge.soft, smooth: edge.smooth, layerId: edge.layerId })
  m = m1
  const [m2] = addEdge(m, midVertexId, v2, { soft: edge.soft, smooth: edge.smooth, layerId: edge.layerId })
  m = m2

  // Update faces: wherever consecutive vertices (v1,v2) or (v2,v1) appear,
  // insert midVertexId between them.  Build a fresh vertex list by scanning
  // the entire loop so we never miss an occurrence.
  const faces: Record<string, (typeof model.faces)[string]> = {}
  for (const face of Object.values(m.faces)) {
    const verts = face.vertices
    const newVerts: string[] = []
    let changed = false

    for (let i = 0; i < verts.length; i++) {
      const a = verts[i]
      const b = verts[(i + 1) % verts.length]
      newVerts.push(a)
      if ((a === v1 && b === v2) || (a === v2 && b === v1)) {
        newVerts.push(midVertexId)
        changed = true
      }
    }

    faces[face.id] = changed ? { ...face, vertices: newVerts } : face
  }

  return { ...m, faces }
}

/**
 * Find every edge in the model that geometrically contains `vertexId`
 * (i.e. the vertex position lies on the segment) and split them.
 * This is the safe, inference-agnostic way to ensure the topology stays
 * consistent after placing a new vertex.
 */
export function splitAllEdgesAtVertex(
  model: SceneModel,
  vertexId: string,
  eps = 1e-4,
): SceneModel {
  const v = model.vertices[vertexId]
  if (!v) return model
  const p: Vec3 = [v.x, v.y, v.z]

  let m = model
  // Snapshot edge ids — splitting mutates the edge set
  const edgeIds = Object.keys(m.edges)
  for (const eid of edgeIds) {
    const edge = m.edges[eid]
    if (!edge) continue
    // Skip edges that already use this vertex as an endpoint
    if (edge.v1 === vertexId || edge.v2 === vertexId) continue

    const a = m.vertices[edge.v1]
    const b = m.vertices[edge.v2]
    if (!a || !b) continue

    const ap: Vec3 = [a.x, a.y, a.z]
    const bp: Vec3 = [b.x, b.y, b.z]

    if (isPointOnSegmentVec3(p, ap, bp, eps)) {
      m = splitEdgeAtVertex(m, eid, vertexId)
    }
  }
  return m
}

/** Check whether point p lies on the segment a→b (within tolerance). */
function isPointOnSegmentVec3(p: Vec3, a: Vec3, b: Vec3, eps = 1e-4): boolean {
  const ab: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  const ap: Vec3 = [p[0] - a[0], p[1] - a[1], p[2] - a[2]]
  const lenSq = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2]
  if (lenSq < eps * eps) {
    return Math.sqrt(ap[0] * ap[0] + ap[1] * ap[1] + ap[2] * ap[2]) < eps
  }
  const t = (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / lenSq
  if (t < -eps || t > 1 + eps) return false
  const proj: Vec3 = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t]
  const dx = p[0] - proj[0], dy = p[1] - proj[1], dz = p[2] - proj[2]
  return Math.sqrt(dx * dx + dy * dy + dz * dz) < eps
}

// ─── Model Query Helpers ──────────────────────────────────────────────────────

export function getVertexPos(model: SceneModel, id: string): Vec3 {
  const v = model.vertices[id]
  if (!v) throw new Error(`Vertex ${id} not found`)
  return [v.x, v.y, v.z]
}

export function getEdgesForVertex(model: SceneModel, vertexId: string): Edge[] {
  return Object.values(model.edges).filter(e => e.v1 === vertexId || e.v2 === vertexId)
}

export function getFacesForEdge(model: SceneModel, edgeId: string): Face[] {
  const edge = model.edges[edgeId]
  if (!edge) return []
  return getFacesForVertexPair(model, edge.v1, edge.v2)
}

export function getFacesForVertexPair(model: SceneModel, v1: string, v2: string): Face[] {
  return Object.values(model.faces).filter(f => {
    const verts = f.vertices
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i]
      const b = verts[(i + 1) % verts.length]
      if ((a === v1 && b === v2) || (a === v2 && b === v1)) return true
    }
    return false
  })
}

export function getFacesForVertex(model: SceneModel, vertexId: string): Face[] {
  return Object.values(model.faces).filter(f => f.vertices.includes(vertexId))
}

export function getConnectedVertices(model: SceneModel, vertexId: string): string[] {
  const edges = getEdgesForVertex(model, vertexId)
  return edges.map(e => (e.v1 === vertexId ? e.v2 : e.v1))
}

export function getFaceVertexPositions(model: SceneModel, face: Face): Vec3[] {
  return face.vertices.map(id => getVertexPos(model, id))
}

export function cloneModel(model: SceneModel): SceneModel {
  return structuredClone(model)
}
