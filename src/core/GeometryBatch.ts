/** Shared selection and transfer rules for copies, groups and the clipboard. */
import type { Edge, Face, SceneModel, Vec3, Vertex } from '@/types'
import { appendGeometry, findEdge, getOrCreateVerticesBatch, mapFaceHoles } from './GeometryModel'

/** Faces bring their outer and inner boundaries. Edges bring their endpoints. */
export function expandGeometrySelection(model: SceneModel, ids: string[]) {
  const faceIds = new Set<string>()
  const edgeIds = new Set<string>()
  const vertexIds = new Set<string>()
  const instanceIds = new Set<string>()
  for (const id of ids) {
    if (model.faces[id]) faceIds.add(id)
    else if (model.edges[id]) edgeIds.add(id)
    else if (model.vertices[id]) vertexIds.add(id)
    else if (model.componentInstances[id]) instanceIds.add(id)
  }
  const explicitVertices = new Set(vertexIds)
  for (const id of faceIds) {
    const face = model.faces[id]
    for (const loop of [face.vertices, ...(face.holes ?? [])]) {
      for (let i = 0; i < loop.length; i++) {
        vertexIds.add(loop[i])
        const edge = findEdge(model, loop[i], loop[(i + 1) % loop.length])
        if (edge) edgeIds.add(edge.id)
      }
    }
  }
  for (const id of edgeIds) {
    vertexIds.add(model.edges[id].v1)
    vertexIds.add(model.edges[id].v2)
  }
  return { faceIds, edgeIds, vertexIds, explicitVertices, instanceIds }
}

interface GeometrySource {
  vertices: Vertex[]
  edges: Edge[]
  faces: Face[]
}

/**
 * Transfer geometry in one immutable operation. All vertices, including
 * shared hole boundaries, are welded before edge and face ids are assigned.
 */
export function mergeGeometry(
  model: SceneModel,
  source: GeometrySource,
  transform: ((p: Vec3) => Vec3) | readonly ((p: Vec3) => Vec3)[],
  selectVertex?: (id: string) => boolean,
): { model: SceneModel; newIds: string[] } {
  const transforms = typeof transform === 'function' ? [transform] : transform
  const stride = source.vertices.length
  if (!stride || !transforms.length) return { model, newIds: [] }
  const points: Vec3[] = []
  for (const apply of transforms) {
    for (const v of source.vertices) points.push(apply([v.x, v.y, v.z]))
  }
  // Prefer exact reuse on transfer; drawing's 1e-4 inch tolerance can erase
  // small features in an existing part. All array copies use one writer.
  const [welded, ids] = getOrCreateVerticesBatch(model, points, 1e-8, stride)
  const vidMap = new Map<string, string>()
  const newIds: string[] = []
  const result = appendGeometry(welded, add => {
    for (let start = 0; start < ids.length; start += stride) {
      for (let i = 0; i < stride; i++) {
        const v = source.vertices[i]
        const id = ids[start + i]
        vidMap.set(v.id, id)
        if (selectVertex?.(v.id)) newIds.push(id)
      }
      for (const e of source.edges) {
        const a = vidMap.get(e.v1), b = vidMap.get(e.v2)
        if (a && b && a !== b) newIds.push(add.edge(a, b, e))
      }
      for (const f of source.faces) {
        const mapped = f.vertices.map(id => vidMap.get(id))
        if (mapped.some(id => !id) || new Set(mapped).size < 3) continue
        newIds.push(add.face(mapped as string[], { ...f, holes: mapFaceHoles(f, vidMap) }))
      }
    }
  })
  return { model: result, newIds }
}
