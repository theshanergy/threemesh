/**
 * GeometryModel — low-level CRUD operations on the SceneModel.
 * All functions are pure: they take a model and return a new model.
 * This keeps the model serializable and makes undo/redo simple.
 *
 * Error handling contract: functions silently return the model unchanged on
 * invalid input (missing IDs, degenerate geometry, etc.) rather than throwing.
 * Callers should validate inputs before calling if strict error handling is needed.
 */

import type { SceneModel, Vertex, Edge, Face, Material, Layer, Guide, Vec3 } from '@/types'
import { genId } from '@/utils/id'
import { polygonNormal, vec3Equal, isPointOnSegment } from '@/utils/math3d'
import { mapGeometry, mapRecords } from './mapGeometry'
import {
  adoptEdgeGridWithEdge,
  adoptEdgePairMap,
  adoptFaceKeyMap,
  adoptVertexEdgesIndex,
  adoptVertexGrid,
  edgePairKey,
  edgesNearPoint,
  getEdgePairMap,
  getVertexGrid,
  isSpatialIndexingEnabled,
  refreshEdgeGridVertices,
  EDGE_GRID_MAX_EPS,
} from './SpatialIndex'

// ─── Model Factory ───────────────────────────────────────────────────────────

export function createEmptyModel(): SceneModel {
  const defaultLayerId = genId()
  const defaultMaterialId = genId()
  return {
    vertices: {},
    edges: {},
    faces: {},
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
        // Neutral default-tag color so color-by-tag (P3.6) reads sensibly.
        color: '#a9b0ba',
      },
    },
    guides: {},
    sectionPlanes: {},
    annotations: {},
    scenes: [],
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
  if (!isSpatialIndexingEnabled()) {
    // Legacy full scan (debug escape hatch / verification baseline).
    for (const v of Object.values(model.vertices)) {
      if (vec3Equal([v.x, v.y, v.z], pos, eps)) return [model, v.id]
    }
    return addVertex(model, pos[0], pos[1], pos[2])
  }

  // P4.2: uniform hash grid over vertices, cached by vertices-dict identity.
  // Grid candidates are verified against THIS dict (existence + vec3Equal on
  // the record's own coordinates) and processed in insertion-sequence order,
  // so the result is identical to the legacy first-match linear scan.
  const grid = getVertexGrid(model.vertices)
  const candidates = grid.queryBox(pos[0] - eps, pos[1] - eps, pos[2] - eps, pos[0] + eps, pos[1] + eps, pos[2] + eps)
  for (const c of candidates) {
    const v = model.vertices[c.id]
    if (v && vec3Equal([v.x, v.y, v.z], pos, eps)) return [model, v.id]
  }

  // No match — create the vertex, extend the SAME grid with it and adopt the
  // derived dict, so op chains (commitLoop/commitChain/paste) never rebuild.
  const id = genId()
  const vertices = { ...model.vertices, [id]: { id, x: pos[0], y: pos[1], z: pos[2] } }
  grid.add(id, pos[0], pos[1], pos[2])
  adoptVertexGrid(model.vertices, vertices, grid)
  // A pure vertex addition cannot move any edge — keep the edge grid live.
  refreshEdgeGridVertices(model.edges, model.vertices, vertices)
  return [{ ...model, vertices }, id]
}

/**
 * Batched getOrCreateVertex (P4.2): weld/create MANY points with a single
 * vertices-dict copy instead of one O(V) spread per point. Semantically
 * identical to calling getOrCreateVertex sequentially — the same grid is
 * queried/extended in the same order, and intra-batch welds resolve against
 * the pending additions too. Used by the hot commit paths (commitLoop /
 * commitChain).
 */
export function getOrCreateVerticesBatch(
  model: SceneModel,
  points: Vec3[],
  eps = 1e-4,
  distinctPerCopy = 0,
): [SceneModel, string[]] {
  if (!isSpatialIndexingEnabled() && !distinctPerCopy) {
    let m = model
    const out: string[] = []
    for (const p of points) {
      const [nm, id] = getOrCreateVertex(m, p, eps)
      m = nm
      out.push(id)
    }
    return [m, out]
  }
  const grid = getVertexGrid(model.vertices)
  const added: Record<string, Vertex> = {}
  let addedCount = 0
  const out: string[] = []
  // Mesh transfers must never collapse two distinct source vertices even
  // when the input is smaller than the default drawing tolerance. Reuse
  // coincident targets once per placement, including across array copies.
  const used = distinctPerCopy ? new Set<string>() : null
  for (const p of points) {
    if (used && out.length % distinctPerCopy === 0) used.clear()
    const candidates = grid.queryBox(p[0] - eps, p[1] - eps, p[2] - eps, p[0] + eps, p[1] + eps, p[2] + eps)
    let found: string | null = null
    for (const c of candidates) {
      if (used?.has(c.id)) continue
      const v = model.vertices[c.id] ?? added[c.id]
      if (v && vec3Equal([v.x, v.y, v.z], p, eps)) {
        found = v.id
        break
      }
    }
    if (found) {
      used?.add(found)
      out.push(found)
      continue
    }
    const id = genId()
    added[id] = { id, x: p[0], y: p[1], z: p[2] }
    addedCount++
    grid.add(id, p[0], p[1], p[2])
    used?.add(id)
    out.push(id)
  }
  if (addedCount === 0) return [model, out]
  const vertices = { ...model.vertices, ...added }
  adoptVertexGrid(model.vertices, vertices, grid)
  refreshEdgeGridVertices(model.edges, model.vertices, vertices)
  return [{ ...model, vertices }, out]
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
  // Hole loops referencing the removed vertex heal back to solid (P0.4).
  return pruneBrokenHoleLoops({ ...model, vertices, edges, faces })
}

export function moveVertex(model: SceneModel, id: string, newPos: Vec3): SceneModel {
  return moveVertices(model, new Map([[id, newPos]]))
}

// ─── Edge Operations ─────────────────────────────────────────────────────────

type EdgeOptions = Partial<Omit<Edge, 'id' | 'v1' | 'v2'>>

function edgeRecord(model: SceneModel, v1: string, v2: string, opts: EdgeOptions): Edge {
  return {
    id: genId(), v1, v2,
    soft: opts.soft ?? false,
    smooth: opts.smooth ?? false,
    layerId: opts.layerId ?? model.activeLayerId,
    hidden: opts.hidden ?? false,
    ...(opts.curve ? { curve: true } : {}),
  }
}

export function addEdge(
  model: SceneModel,
  v1: string,
  v2: string,
  opts: EdgeOptions = {},
): [SceneModel, string] {
  // Check for existing edge between these vertices. P4.2: O(1) via the
  // identity-cached pair map.
  const existing = findEdge(model, v1, v2)
  if (existing) return [model, existing.id]

  const edge = edgeRecord(model, v1, v2, opts)
  const id = edge.id
  const edges = { ...model.edges, [id]: edge }
  if (isSpatialIndexingEnabled()) {
    // Transfer the pair map to keep edge lookup constant time.
    const map = getEdgePairMap(model.edges)
    map.set(edgePairKey(v1, v2), id)
    adoptEdgePairMap(model.edges, edges, map)
    // Keep the cached edge box grid + vertex adjacency live too.
    adoptEdgeGridWithEdge(model.edges, edges, edge, model.vertices)
    adoptVertexEdgesIndex(model.edges, edges, edge)
  }
  return [{ ...model, edges }, id]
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
  // Hole loops referencing the removed edge heal back to solid (P0.4).
  return removeOrphanedVertices(pruneBrokenHoleLoops({ ...model, edges, faces }))
}

export function findEdge(model: Pick<SceneModel, 'edges'>, v1: string, v2: string): Edge | undefined {
  if (isSpatialIndexingEnabled()) {
    // Check the record as native ids may themselves contain separators.
    const map = getEdgePairMap(model.edges)
    const id = map.get(edgePairKey(v1, v2))
    if (id === undefined) return undefined
    const e = model.edges[id]
    if (e && ((e.v1 === v1 && e.v2 === v2) || (e.v1 === v2 && e.v2 === v1))) return e
  }
  return Object.values(model.edges).find(
    e => (e.v1 === v1 && e.v2 === v2) || (e.v1 === v2 && e.v2 === v1),
  )
}

// ─── Face Operations ─────────────────────────────────────────────────────────

type FaceOptions = Partial<Omit<Face, 'id' | 'vertices' | 'normal'>>

function faceRecord(
  model: SceneModel,
  vertexIds: string[],
  opts: FaceOptions,
  addedVertices?: Record<string, Vertex>,
): Face {
  if (vertexIds.length < 3) throw new Error('Face requires at least 3 vertices')

  // Compute normal
  const points = vertexIds.map(id => {
    const v = addedVertices?.[id] ?? model.vertices[id]
    return [v.x, v.y, v.z] as Vec3
  })
  const normal = polygonNormal(points)

  return {
    id: genId(),
    vertices: [...vertexIds],
    normal,
    materialId: opts.materialId ?? null,
    layerId: opts.layerId ?? model.activeLayerId,
    hidden: opts.hidden ?? false,
    reversed: opts.reversed ?? false,
    ...(opts.uvs && vertexIds.length === 3 ? { uvs: [...opts.uvs] } : {}),
    // Hole loops (P0.4 island support) — copied defensively; empty = solid.
    ...(opts.holes && opts.holes.length > 0 ? { holes: opts.holes.map(l => [...l]) } : {}),
  }
}

export function addFace(
  model: SceneModel,
  vertexIds: string[],
  opts: FaceOptions = {},
): [SceneModel, string] {
  const face = faceRecord(model, vertexIds, opts)
  const id = face.id
  const faces = { ...model.faces, [id]: face }
  // P4.2: keep a cached cycle-key map live across the addition.
  if (isSpatialIndexingEnabled()) adoptFaceKeyMap(model.faces, faces, face)
  return [{ ...model, faces }, id]
}

export function removeFace(model: SceneModel, id: string): SceneModel {
  const { [id]: _, ...faces } = model.faces
  return { ...model, faces }
}

export function setFaceMaterial(model: SceneModel, faceId: string, materialId: string | null): SceneModel {
  return setFacesMaterial(model, [faceId], materialId)
}

/** A material edit is independent of the coordinate frame. Update the stored
 * root or definition directly, sharing every untouched face, vertex and edge. */
export function setFacesMaterial<T extends Pick<SceneModel, 'faces'>>(
  geometry: T, faceIds: Iterable<string>, materialId: string | null,
): T {
  let faces = geometry.faces
  for (const id of faceIds) {
    const face = faces[id]
    if (!face || face.id !== id || face.materialId === materialId) continue
    if (faces === geometry.faces) faces = { ...faces }
    faces[id] = { ...face, materialId }
  }
  return faces === geometry.faces ? geometry : { ...geometry, faces }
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

/** Reorder corner attributes together when a reflected coordinate frame
 * is baked into geometry. The caller supplies the resulting normal. */
export function flipWinding(face: Face): Face {
  return {
    ...face,
    vertices: [...face.vertices].reverse(),
    ...(face.uvs ? { uvs: [...face.uvs.slice(4), ...face.uvs.slice(2, 4), ...face.uvs.slice(0, 2)] } : {}),
  }
}

/**
 * Reverse a face's winding order (and thus its normal).
 * Reversing vertex order negates the normal, so we flip it directly.
 */
export function reverseFace(model: SceneModel, faceId: string): SceneModel {
  return reverseFaces(model, [faceId])
}

/** A connected surface may contain thousands of selected triangles. */
export function reverseFaces(model: SceneModel, ids: string[]): SceneModel {
  let faces = model.faces
  for (const id of ids) {
    const face = model.faces[id]
    if (!face || faces[id] !== face) continue
    if (faces === model.faces) faces = { ...faces }
    const [nx, ny, nz] = face.normal
    faces[id] = {
      ...flipWinding(face),
      normal: [-nx, -ny, -nz],
      reversed: !face.reversed,
    }
  }
  return faces === model.faces ? model : { ...model, faces }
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
  if (!model.materials[id]) return model
  const { [id]: _, ...materials } = model.materials
  const updated = mapGeometry(model, geometry => {
    const faces = mapRecords(geometry.faces, face => face.materialId === id ? { ...face, materialId: null } : face)
    return faces === geometry.faces ? geometry : { ...geometry, faces }
  })
  return { ...updated, materials }
}

// ─── Layer Operations ─────────────────────────────────────────────────────────

/** SketchUp-like tag color palette — new tags cycle through it so the
 *  color-by-tag style (P3.6) shows distinguishable colors out of the box. */
const LAYER_COLOR_PALETTE = [
  '#d0453e', '#3e78d0', '#3ed05e', '#d0a03e', '#8e3ed0',
  '#3ec4d0', '#d03e98', '#7ed03e', '#d0673e', '#3e46d0',
]

export function addLayer(model: SceneModel, name: string): [SceneModel, string] {
  const id = genId()
  const color = LAYER_COLOR_PALETTE[Object.keys(model.layers).length % LAYER_COLOR_PALETTE.length]
  const layer: Layer = { id, name, visible: true, locked: false, color }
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

/**
 * Guide lines are conceptually infinite; they are rendered/picked as segments
 * clamped to ±GUIDE_EXTENT world units around their origin.
 */
export const GUIDE_EXTENT = 1000

/** Omit that distributes over union members (Omit<Guide,'id'> would collapse
 *  the GuidePoint | GuideLine union to its common properties). */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

export function addGuide(model: SceneModel, guide: DistributiveOmit<Guide, 'id'>): [SceneModel, string] {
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

interface GeometryWriter {
  vertex(position: Vec3): string
  edge(v1: string, v2: string, options?: EdgeOptions): string
  face(vertices: string[], options?: FaceOptions): string
}

/**
 * Append a known set of geometry without spreading the whole dictionary per
 * entity. Edges deduplicate against the source and earlier additions. Vertex
 * creation is explicit: callers requiring welds use getOrCreateVerticesBatch
 * first. Nothing is published if the operation throws.
 */
export function appendGeometry(model: SceneModel, build: (add: GeometryWriter) => void): SceneModel {
  const vertices: Record<string, Vertex> = {}
  const edges: Record<string, Edge> = {}
  const faces: Record<string, Face> = {}
  const byPair = new Map<string, string>()
  build({
    vertex([x, y, z]) {
      const id = genId()
      vertices[id] = { id, x, y, z }
      return id
    },
    edge(v1, v2, options = {}) {
      const key = edgePairKey(v1, v2)
      const match = byPair.get(key) ?? (!vertices[v1] && !vertices[v2] ? findEdge(model, v1, v2)?.id : undefined)
      if (match) return match
      const edge = edgeRecord(model, v1, v2, options)
      edges[edge.id] = edge
      byPair.set(key, edge.id)
      return edge.id
    },
    face(ids, options = {}) {
      const face = faceRecord(model, ids, options, vertices)
      faces[face.id] = face
      return face.id
    },
  })
  const hasVertices = Object.keys(vertices).length > 0
  const hasFaces = Object.keys(faces).length > 0
  if (!hasVertices && !byPair.size && !hasFaces) return model
  return {
    ...model,
    vertices: hasVertices ? { ...model.vertices, ...vertices } : model.vertices,
    edges: byPair.size ? { ...model.edges, ...edges } : model.edges,
    faces: hasFaces ? { ...model.faces, ...faces } : model.faces,
  }
}

export function removeEntities(model: SceneModel, ids: string[]): SceneModel {
  // Component instances are removed first (their definitions are
  // garbage-collected when the last instance dies).
  let m = removeInstances(model, ids.filter(id => model.componentInstances[id]))
  const idSet = new Set(ids)
  // Guides (tape-measure guide lines/points) are erasable entities too.
  if (Object.keys(m.guides).some(id => idSet.has(id))) {
    m = {
      ...m,
      guides: Object.fromEntries(Object.entries(m.guides).filter(([id]) => !idSet.has(id))),
    }
  }
  // Section planes are deletable entities (root-only; `?? {}` tolerates
  // pre-P2.5 models without the dict).
  if (Object.keys(m.sectionPlanes ?? {}).some(id => idSet.has(id))) {
    m = {
      ...m,
      sectionPlanes: Object.fromEntries(
        Object.entries(m.sectionPlanes).filter(([id]) => !idSet.has(id)),
      ),
    }
  }
  // Annotations (dimensions / leader text) are erasable entities (root-only;
  // `?? {}` tolerates pre-P2.6 models without the dict).
  if (Object.keys(m.annotations ?? {}).some(id => idSet.has(id))) {
    m = {
      ...m,
      annotations: Object.fromEntries(
        Object.entries(m.annotations).filter(([id]) => !idSet.has(id)),
      ),
    }
  }
  return removeMeshEntities(m, idSet)
}

type MeshRecords = Pick<SceneModel, 'vertices' | 'edges' | 'faces'>

/** Delete local mesh records with identical topology rules in root and nested contexts. */
export function removeMeshEntities<T extends MeshRecords>(model: T, ids: ReadonlySet<string>): T {
  const vertices = mapRecords(model.vertices, v => ids.has(v.id) ? null : v)
  const edges = mapRecords(model.edges, edge =>
    ids.has(edge.id) || ids.has(edge.v1) || ids.has(edge.v2) ? null : edge,
  )
  // First edge per vertex pair wins, matching findEdge's duplicate semantics.
  // Reuse the source index for the entire deletion, including every face.
  const edgeIdByPair = edges !== model.edges ? getEdgePairMap(model.edges) : null
  const faces = mapRecords(model.faces, face => {
    if (ids.has(face.id) || face.vertices.some(vid => ids.has(vid))) return null
    if (!edgeIdByPair) return face
    for (let i = 0; i < face.vertices.length; i++) {
      const a = face.vertices[i]
      const b = face.vertices[(i + 1) % face.vertices.length]
      const edgeId = edgeIdByPair.get(edgePairKey(a, b))
      if (edgeId && !edges[edgeId]) return null
    }
    return face
  })
  // Heal broken cutouts before releasing vertices that only their rings used.
  return removeOrphanedVertices(pruneBrokenHoleLoops({ ...model, vertices, edges, faces }))
}

/**
 * Drop hole loops whose ring is no longer intact — a hole boundary edge or
 * vertex was removed, so the host face heals back to solid (SketchUp parity:
 * deleting the island's boundary edge removes both the island face and the
 * hole). The island FACE itself dies through the normal face-uses-removed-
 * edge filters; this covers the hole record on the host. (P0.4)
 */
export function pruneBrokenHoleLoops<T extends MeshRecords>(model: T): T {
  let faces: Record<string, Face> | null = null
  for (const face of Object.values(model.faces)) {
    const holes = face.holes
    if (!holes || holes.length === 0) continue
    const kept = holes.filter(loop => {
      if (loop.length < 3) return false
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]
        const b = loop[(i + 1) % loop.length]
        if (!model.vertices[a]) return false
        if (!findEdge(model, a, b)) return false
      }
      return true
    })
    if (kept.length === holes.length) continue
    if (!faces) faces = { ...model.faces }
    const { holes: _dropped, ...rest } = face
    faces[face.id] = kept.length > 0 ? { ...rest, holes: kept } : (rest as Face)
  }
  return faces ? { ...model, faces } : model
}

/**
 * Map a face's hole loops through a vertex-id map (copy/paste/group paths).
 * Loops with any unmapped vertex are dropped — the hole's boundary geometry
 * wasn't part of the transfer, so the copy heals solid. (P0.4)
 */
export function mapFaceHoles(face: Face, vidMap: Map<string, string>): string[][] | undefined {
  if (!face.holes || face.holes.length === 0) return undefined
  const out: string[][] = []
  for (const loop of face.holes) {
    const mapped: string[] = []
    let ok = true
    for (const vid of loop) {
      const nid = vidMap.get(vid)
      if (!nid) {
        ok = false
        break
      }
      mapped.push(nid)
    }
    if (ok && new Set(mapped).size >= 3) out.push(mapped)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Remove component instances by id. Definitions that become unreachable are
 * garbage-collected. Non-instance ids are ignored.
 */
export function removeInstances(model: SceneModel, ids: string[]): SceneModel {
  const idSet = new Set(ids.filter(id => model.componentInstances[id]))
  if (idSet.size === 0) return model
  const componentInstances = Object.fromEntries(
    Object.entries(model.componentInstances).filter(([id]) => !idSet.has(id)),
  )
  return garbageCollectDefinitions({ ...model, componentInstances })
}

/**
 * Remove component definitions that are no longer reachable from any root
 * instance (walking through nested child instances). A definition referenced
 * only by another unreachable definition is collected too.
 */
export function garbageCollectDefinitions(model: SceneModel): SceneModel {
  const reachable = new Set<string>()
  const queue = Object.values(model.componentInstances).map(inst => inst.definitionId)
  while (queue.length > 0) {
    const defId = queue.pop()!
    if (reachable.has(defId)) continue
    reachable.add(defId)
    const def = model.componentDefinitions[defId]
    if (!def) continue
    for (const child of Object.values(def.geometry.instances ?? {})) {
      queue.push(child.definitionId)
    }
  }
  const allIds = Object.keys(model.componentDefinitions)
  if (allIds.every(id => reachable.has(id))) return model
  const componentDefinitions = Object.fromEntries(
    Object.entries(model.componentDefinitions).filter(([id]) => reachable.has(id)),
  )
  return { ...model, componentDefinitions }
}

export function moveVertices(model: SceneModel, moves: Map<string, Vec3>): SceneModel {
  let vertices = model.vertices
  for (const [id, [x, y, z]] of moves) {
    const v = model.vertices[id]
    if (!v || (v.x === x && v.y === y && v.z === z)) continue
    if (vertices === model.vertices) vertices = { ...vertices }
    vertices[id] = { ...v, x, y, z }
  }
  if (vertices === model.vertices) return model

  // Drag previews may move every vertex. Visit each face once and copy each
  // dictionary at most once. Hole rings affect triangulation through the
  // vertex records, but only the outer loop determines the face normal.
  let faces = model.faces
  const moved = (id: string) => vertices[id] !== model.vertices[id]
  for (const face of Object.values(model.faces)) {
    if (!face.vertices.some(moved)) continue
    const normal = polygonNormal(getFaceVertexPositions({ vertices }, face))
    if (normal.every((value, axis) => value === face.normal[axis])) continue
    if (faces === model.faces) faces = { ...faces }
    faces[face.id] = { ...face, normal }
  }
  return { ...model, vertices, faces }
}

// ─── Orphan Cleanup ───────────────────────────────────────────────────────────

/** Remove vertices that are not referenced by any edge or face. */
export function removeOrphanedVertices<T extends MeshRecords>(model: T): T {
  const referencedVertexIds = new Set<string>()
  for (const edge of Object.values(model.edges)) {
    referencedVertexIds.add(edge.v1)
    referencedVertexIds.add(edge.v2)
  }
  for (const face of Object.values(model.faces)) {
    for (const vid of face.vertices) {
      referencedVertexIds.add(vid)
    }
    // Hole loop vertices count as referenced too (P0.4) — a live hole must
    // never lose its ring vertices to orphan cleanup.
    for (const loop of face.holes ?? []) {
      for (const vid of loop) referencedVertexIds.add(vid)
    }
  }
  const vertices = mapRecords(model.vertices, v => referencedVertexIds.has(v.id) ? v : null)
  return vertices === model.vertices ? model : { ...model, vertices }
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

  // Add two replacement half-edges (inherit soft/smooth/curve/layer)
  const [m1] = addEdge(m, v1, midVertexId, edge)
  m = m1
  const [m2] = addEdge(m, midVertexId, v2, edge)
  m = m2

  // Update faces: wherever consecutive vertices (v1,v2) or (v2,v1) appear,
  // insert midVertexId between them.  Build a fresh vertex list by scanning
  // the entire loop so we never miss an occurrence. Hole loops (P0.4) get
  // the same treatment so hole rings stay edge-consistent after splits.
  const insertMid = (loop: string[]): string[] | null => {
    const out: string[] = []
    let changed = false
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]
      const b = loop[(i + 1) % loop.length]
      out.push(a)
      if ((a === v1 && b === v2) || (a === v2 && b === v1)) {
        out.push(midVertexId)
        changed = true
      }
    }
    return changed ? out : null
  }

  const faces: Record<string, (typeof model.faces)[string]> = {}
  for (const face of Object.values(m.faces)) {
    const newVerts = insertMid(face.vertices)
    let newHoles: string[][] | null = null
    if (face.holes && face.holes.length > 0) {
      let holesChanged = false
      const mapped = face.holes.map(loop => {
        const split = insertMid(loop)
        if (split) holesChanged = true
        return split ?? loop
      })
      if (holesChanged) newHoles = mapped
    }

    faces[face.id] =
      newVerts || newHoles
        ? {
            ...face,
            vertices: newVerts ?? face.vertices,
            ...(newVerts && face.uvs ? { uvs: undefined } : {}),
            ...(newHoles ? { holes: newHoles } : {}),
          }
        : face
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
  // Snapshot edge candidates — splitting mutates the edge set. P4.2: the edge
  // bounding-box grid narrows candidates to edges near the vertex; candidates
  // come back in edge-dict insertion order, so processing matches the legacy
  // full scan exactly. Grid registration padding only covers eps up to
  // EDGE_GRID_MAX_EPS — larger tolerances fall back to the full scan.
  const edgeIds =
    isSpatialIndexingEnabled() && eps <= EDGE_GRID_MAX_EPS
      ? edgesNearPoint(m, p, eps)
      : Object.keys(m.edges)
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

    if (isPointOnSegment(p, ap, bp, eps)) {
      m = splitEdgeAtVertex(m, eid, vertexId)
    }
  }
  return m
}

// ─── Model Query Helpers ──────────────────────────────────────────────────────

/** Any container exposing a vertex dict — the root SceneModel or a
 *  ComponentDefinition's definition-local geometry. */
export interface VertexSource {
  vertices: Record<string, Vertex>
}

export function getVertexPos(model: VertexSource, id: string): Vec3 {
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
  const hasEdge = (verts: string[]) => {
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i]
      const b = verts[(i + 1) % verts.length]
      if ((a === v1 && b === v2) || (a === v2 && b === v1)) return true
    }
    return false
  }
  return Object.values(model.faces).filter(f => hasEdge(f.vertices) || f.holes?.some(hasEdge))
}

export function getFacesForVertex(model: SceneModel, vertexId: string): Face[] {
  return Object.values(model.faces).filter(f =>
    f.vertices.includes(vertexId) || f.holes?.some(loop => loop.includes(vertexId)),
  )
}

export function getConnectedVertices(model: SceneModel, vertexId: string): string[] {
  const edges = getEdgesForVertex(model, vertexId)
  return edges.map(e => (e.v1 === vertexId ? e.v2 : e.v1))
}

export function getFaceVertexPositions(model: VertexSource, face: Face): Vec3[] {
  return face.vertices.map(id => getVertexPos(model, id))
}

export function cloneModel(model: SceneModel): SceneModel {
  return structuredClone(model)
}
