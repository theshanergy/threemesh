/**
 * Connectivity — vertex-sharing flood traversal, shared by the Select tool's
 * triple-click and the context menu's Select > All Connected (P3.2).
 *
 * Faces participate through EVERY vertex they reference: the outer loop AND
 * any inner hole rings (Face.holes). A hole ring is shared between the host
 * face and the island face drawn inside it, so host face, island face and the
 * ring edges form ONE connected cluster (SketchUp behavior).
 */

import type { Edge, Face, SceneModel } from '@/types'
import { isEntitySelectable, isHiddenGeometryPickable } from './InferenceEngine'
import { buildEdgeFaceMap, edgeKey } from './SoftenEdges'

/** All vertex ids a face references: outer loop plus hole rings. */
function faceAllVertexIds(face: Face): string[] {
  return face.holes && face.holes.length > 0 ? [...face.vertices, ...face.holes.flat()] : face.vertices
}

/**
 * Flood-fill all faces+edges connected (via shared vertices) to the seeds.
 * Seeds may be face, edge or vertex ids. The result contains face and edge
 * ids only (matching the selection model) and excludes entities that are
 * hidden, on invisible layers, or on locked tags (P3.4 guards).
 */
export function allConnectedIds(model: SceneModel, seedIds: string[]): string[] {
  const vertexEdges = new Map<string, string[]>()
  for (const e of Object.values(model.edges)) {
    ;(vertexEdges.get(e.v1) ?? vertexEdges.set(e.v1, []).get(e.v1)!).push(e.id)
    ;(vertexEdges.get(e.v2) ?? vertexEdges.set(e.v2, []).get(e.v2)!).push(e.id)
  }
  const vertexFaces = new Map<string, string[]>()
  for (const f of Object.values(model.faces)) {
    for (const v of faceAllVertexIds(f)) {
      ;(vertexFaces.get(v) ?? vertexFaces.set(v, []).get(v)!).push(f.id)
    }
  }

  const seenVerts = new Set<string>()
  const faces = new Set<string>()
  const edges = new Set<string>()
  const queue: string[] = []
  const pushVert = (v: string) => {
    if (!seenVerts.has(v)) {
      seenVerts.add(v)
      queue.push(v)
    }
  }

  for (const id of seedIds) {
    if (model.faces[id]) {
      faces.add(id)
      faceAllVertexIds(model.faces[id]).forEach(pushVert)
    } else if (model.edges[id]) {
      edges.add(id)
      pushVert(model.edges[id].v1)
      pushVert(model.edges[id].v2)
    } else if (model.vertices[id]) {
      pushVert(id)
    }
  }

  while (queue.length > 0) {
    const v = queue.pop()!
    for (const eid of vertexEdges.get(v) ?? []) {
      if (!edges.has(eid)) {
        edges.add(eid)
        pushVert(model.edges[eid].v1)
        pushVert(model.edges[eid].v2)
      }
    }
    for (const fid of vertexFaces.get(v) ?? []) {
      if (!faces.has(fid)) {
        faces.add(fid)
        faceAllVertexIds(model.faces[fid]).forEach(pushVert)
      }
    }
  }

  return [...faces, ...edges].filter(id => isEntitySelectable(model, id))
}

// ─── Surfaces (soft-edge-welded face sets) ──────────────────────────────────
//
// SketchUp treats faces joined by SOFT edges as one *surface*: clicking any
// member selects the whole set. Only `edge.soft === true` welds — curve,
// hidden and plain edges BOUND a surface, they never merge across it.

/** Per-(faces, edges) dict-identity memo — floods are per-click, but panels
 *  re-render often, so cache the results until the geometry dicts change. */
let surfaceCache: {
  faces: Record<string, Face>
  edges: Record<string, Edge>
  edgeFaces: Map<string, string[]>
  softByKey: Map<string, boolean>
  layers: SceneModel['layers']
  hidden: boolean
  byFace: Map<string, string[]>
} | null = null

/** All boundary segments of a face: outer loop plus hole rings. */
function* faceBoundaryKeys(face: Face): Generator<string> {
  const loops = face.holes && face.holes.length > 0 ? [face.vertices, ...face.holes] : [face.vertices]
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      yield edgeKey(loop[i], loop[(i + 1) % loop.length])
    }
  }
}

/**
 * All faces of the surface containing `faceId` — flood face → soft edge →
 * face. Returns `[faceId]` when the face has no soft boundary edges (a plain
 * face is its own surface). Members that are hidden, on invisible layers or
 * on locked tags are excluded and not flooded through (P3.4 guards).
 */
export function surfaceFaceIds(model: SceneModel, faceId: string): string[] {
  const seed = model.faces[faceId]
  if (!seed || !isEntitySelectable(model, faceId)) return []

  if (!surfaceCache || surfaceCache.faces !== model.faces || surfaceCache.edges !== model.edges) {
    const softByKey = new Map<string, boolean>()
    for (const e of Object.values(model.edges)) {
      if (e.soft) softByKey.set(edgeKey(e.v1, e.v2), true)
    }
    surfaceCache = {
      faces: model.faces,
      edges: model.edges,
      edgeFaces: buildEdgeFaceMap(model),
      softByKey,
      layers: model.layers,
      hidden: isHiddenGeometryPickable(),
      byFace: new Map(),
    }
  }
  // Visibility changes invalidate the flood results but not adjacency.
  if (surfaceCache.layers !== model.layers || surfaceCache.hidden !== isHiddenGeometryPickable()) {
    surfaceCache.layers = model.layers
    surfaceCache.hidden = isHiddenGeometryPickable()
    surfaceCache.byFace.clear()
  }
  const cached = surfaceCache.byFace.get(faceId)
  if (cached) return cached

  const { edgeFaces, softByKey, byFace } = surfaceCache
  const members = new Set<string>([faceId])
  const queue = [faceId]
  while (queue.length > 0) {
    const face = model.faces[queue.pop()!]
    if (!face) continue
    for (const key of faceBoundaryKeys(face)) {
      if (!softByKey.get(key)) continue // weld iff the boundary edge is soft
      for (const nid of edgeFaces.get(key) ?? []) {
        if (members.has(nid)) continue
        if (!isEntitySelectable(model, nid)) continue
        members.add(nid)
        queue.push(nid)
      }
    }
  }

  const result = [...members]
  for (const id of result) byFace.set(id, result)
  return result
}

/**
 * The bounding edges of a surface: every non-soft edge bordering a member
 * face (soft edges are interior welds; curve/plain/hidden boundary edges are
 * the perimeter). Used by double-click select (surface + bounding edges).
 */
export function surfaceBoundaryEdgeIds(model: SceneModel, surfaceFaces: string[]): string[] {
  const memberKeys = new Set<string>()
  for (const fid of surfaceFaces) {
    const face = model.faces[fid]
    if (!face) continue
    for (const key of faceBoundaryKeys(face)) memberKeys.add(key)
  }
  const ids: string[] = []
  for (const e of Object.values(model.edges)) {
    if (e.soft) continue
    if (memberKeys.has(edgeKey(e.v1, e.v2)) && isEntitySelectable(model, e.id)) ids.push(e.id)
  }
  return ids
}
