/**
 * GroupOperations — SketchUp-faithful Groups & Components.
 *
 * Data model (see types/index.ts):
 * - A ComponentDefinition owns its OWN vertex/edge/face dictionaries
 *   (definition-local sub-model). Geometry is captured in world coordinates
 *   at creation time, so a fresh instance carries an identity transform and
 *   the model stays visually unchanged.
 * - A ComponentInstance references a definition plus a column-major 4x4
 *   world transform.
 * - A Group is a definition flagged `isGroup` with a single instance —
 *   exactly how SketchUp implements groups internally.
 *
 * All functions are pure: they take a model and return a new model.
 */

import * as THREE from 'three'
import type {
  SceneModel,
  ComponentDefinition,
  ComponentInstance,
  Vertex,
  Edge,
  Face,
  Vec3,
  Mat4,
} from '@/types'
import { genId } from '@/utils/id'
import {
  findEdge,
  getFacesForVertexPair,
  getOrCreateVertex,
  addEdge,
  addFace,
  removeOrphanedVertices,
  garbageCollectDefinitions,
  mapFaceHoles,
} from './GeometryModel'

// ─── Mat4 Helpers ─────────────────────────────────────────────────────────────

export const IDENTITY_MAT4: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

/** Returns a fast world-space point transformer for an instance transform. */
export function makePointTransformer(transform: Mat4): (p: Vec3) => Vec3 {
  const m = new THREE.Matrix4().fromArray(transform)
  const v = new THREE.Vector3()
  return (p: Vec3) => {
    v.set(p[0], p[1], p[2]).applyMatrix4(m)
    return [v.x, v.y, v.z]
  }
}

/** Extract the translation component of a transform. */
export function transformTranslation(transform: Mat4): Vec3 {
  return [transform[12], transform[13], transform[14]]
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function getInstanceDefinition(
  model: SceneModel,
  instance: ComponentInstance,
): ComponentDefinition | undefined {
  return model.componentDefinitions[instance.definitionId]
}

/** Display name: instance name, falling back to its definition's name. */
export function instanceDisplayName(model: SceneModel, instance: ComponentInstance): string {
  if (instance.name) return instance.name
  return getInstanceDefinition(model, instance)?.name ?? 'Instance'
}

/**
 * World-space positions of every vertex of an instance, recursing into
 * nested child instances with composed transforms.
 */
export function getInstanceWorldVertexPositions(model: SceneModel, instanceId: string): Vec3[] {
  const instance = model.componentInstances[instanceId]
  if (!instance) return []
  const positions: Vec3[] = []
  collectWorldVertexPositions(model, instance, new THREE.Matrix4(), positions, 0)
  return positions
}

function collectWorldVertexPositions(
  model: SceneModel,
  instance: ComponentInstance,
  parentMatrix: THREE.Matrix4,
  out: Vec3[],
  depth: number,
): void {
  if (depth > 32) return
  const def = getInstanceDefinition(model, instance)
  if (!def) return
  const matrix = parentMatrix.clone().multiply(new THREE.Matrix4().fromArray(instance.transform))
  const v = new THREE.Vector3()
  for (const vert of Object.values(def.geometry.vertices)) {
    v.set(vert.x, vert.y, vert.z).applyMatrix4(matrix)
    out.push([v.x, v.y, v.z])
  }
  for (const child of Object.values(def.geometry.instances ?? {})) {
    collectWorldVertexPositions(model, child, matrix, out, depth + 1)
  }
}

/** World-space axis-aligned bounding box of an instance. */
export function getInstanceBounds(
  model: SceneModel,
  instanceId: string,
): { min: Vec3; max: Vec3 } | null {
  const positions = getInstanceWorldVertexPositions(model, instanceId)
  if (positions.length === 0) return null
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const p of positions) {
    for (let i = 0; i < 3; i++) {
      if (p[i] < min[i]) min[i] = p[i]
      if (p[i] > max[i]) max[i] = p[i]
    }
  }
  return { min, max }
}

// ─── Selection Expansion ──────────────────────────────────────────────────────

/**
 * Expand a selection for grouping following SketchUp semantics: faces bring
 * their bounding edges and vertices; edges bring their vertices.
 */
function expandGroupSelection(model: SceneModel, selectedIds: string[]) {
  const faceIds = new Set<string>()
  const edgeIds = new Set<string>()
  const vertexIds = new Set<string>()
  const instanceIds = new Set<string>()

  for (const id of selectedIds) {
    if (model.faces[id]) faceIds.add(id)
    else if (model.edges[id]) edgeIds.add(id)
    else if (model.vertices[id]) vertexIds.add(id)
    else if (model.componentInstances[id]) instanceIds.add(id)
  }

  for (const fid of faceIds) {
    const face = model.faces[fid]
    // Outer boundary AND hole rings (P0.4) — a grouped holed face brings its
    // hole boundary geometry so the group keeps the hole.
    for (const loop of [face.vertices, ...(face.holes ?? [])]) {
      for (let i = 0; i < loop.length; i++) {
        vertexIds.add(loop[i])
        const edge = findEdge(model, loop[i], loop[(i + 1) % loop.length])
        if (edge) edgeIds.add(edge.id)
      }
    }
  }
  for (const eid of edgeIds) {
    const edge = model.edges[eid]
    vertexIds.add(edge.v1)
    vertexIds.add(edge.v2)
  }

  return { faceIds, edgeIds, vertexIds, instanceIds }
}

// ─── Make Group / Make Component ─────────────────────────────────────────────

export interface MakeGroupResult {
  model: SceneModel
  instanceId: string
  definitionId: string
}

/**
 * Move the selected faces/edges (plus their vertices) out of the root soup
 * into a new ComponentDefinition and create a single instance with an
 * identity transform, so the geometry stays visually in place.
 *
 * Root cleanup rules: selected faces are always removed; their edges are
 * removed only when no remaining (unselected) root face still uses them;
 * vertices are orphan-collected.
 */
export function makeGroup(
  model: SceneModel,
  selectedIds: string[],
  opts: { name?: string; isGroup?: boolean } = {},
): MakeGroupResult | null {
  const { faceIds, edgeIds, vertexIds, instanceIds } = expandGroupSelection(model, selectedIds)
  if (faceIds.size === 0 && edgeIds.size === 0 && instanceIds.size === 0) return null

  // Copy geometry into the definition with fresh ids (definition-local storage).
  const vidMap = new Map<string, string>()
  const vertices: Record<string, Vertex> = {}
  for (const vid of vertexIds) {
    const v = model.vertices[vid]
    if (!v) continue
    const nid = genId()
    vidMap.set(vid, nid)
    vertices[nid] = { ...v, id: nid }
  }
  const edges: Record<string, Edge> = {}
  for (const eid of edgeIds) {
    const e = model.edges[eid]
    if (!e) continue
    const v1 = vidMap.get(e.v1)
    const v2 = vidMap.get(e.v2)
    if (!v1 || !v2) continue
    const nid = genId()
    edges[nid] = { ...e, id: nid, v1, v2 }
  }
  const faces: Record<string, Face> = {}
  for (const fid of faceIds) {
    const f = model.faces[fid]
    if (!f) continue
    const mapped = f.vertices.map(vid => vidMap.get(vid))
    if (mapped.some(v => !v)) continue
    const nid = genId()
    // Hole loops remap through the same vertex map (P0.4); loops whose
    // geometry didn't transfer are dropped rather than kept with stale ids.
    const { holes: _oldHoles, ...rest } = f
    const holes = mapFaceHoles(f, vidMap)
    faces[nid] = {
      ...rest,
      id: nid,
      vertices: mapped as string[],
      normal: [f.normal[0], f.normal[1], f.normal[2]],
      ...(holes ? { holes } : {}),
    }
  }

  // Selected instances nest into the new definition. The new instance carries
  // an identity transform, so the definition frame equals the current context
  // frame and child transforms move over unchanged.
  const childInstances: Record<string, ComponentInstance> = {}
  for (const iid of instanceIds) {
    const inst = model.componentInstances[iid]
    if (inst) childInstances[iid] = inst
  }

  const isGroup = opts.isGroup ?? true
  const definitionId = genId()
  const definition: ComponentDefinition = {
    id: definitionId,
    name: opts.name ?? (isGroup ? 'Group' : 'Component'),
    description: '',
    isGroup,
    geometry: { vertices, edges, faces, instances: childInstances },
  }

  const instanceId = genId()
  const instance: ComponentInstance = {
    id: instanceId,
    definitionId,
    name: '',
    transform: [...IDENTITY_MAT4],
    layerId: model.activeLayerId,
    hidden: false,
    locked: false,
  }

  // Remove the moved geometry from the root context.
  const rootFaces = Object.fromEntries(
    Object.entries(model.faces).filter(([id]) => !faceIds.has(id)),
  )
  const afterFaces: SceneModel = { ...model, faces: rootFaces }
  const rootEdges = Object.fromEntries(
    Object.entries(model.edges).filter(([id, e]) => {
      if (!edgeIds.has(id)) return true
      // Keep an edge that still bounds a remaining (unselected) root face.
      return getFacesForVertexPair(afterFaces, e.v1, e.v2).length > 0
    }),
  )

  // Selected instances leave the current context (they now live inside the
  // new definition); the new wrapper instance is added alongside.
  const remainingInstances = Object.fromEntries(
    Object.entries(model.componentInstances).filter(([id]) => !instanceIds.has(id)),
  )

  const newModel = removeOrphanedVertices({
    ...model,
    faces: rootFaces,
    edges: rootEdges,
    componentDefinitions: { ...model.componentDefinitions, [definitionId]: definition },
    componentInstances: { ...remainingInstances, [instanceId]: instance },
  })

  return { model: newModel, instanceId, definitionId }
}

/** Same as makeGroup but named and reusable (a real component). */
export function makeComponent(
  model: SceneModel,
  selectedIds: string[],
  name: string,
): MakeGroupResult | null {
  return makeGroup(model, selectedIds, { name, isGroup: false })
}

// ─── Explode ──────────────────────────────────────────────────────────────────

export interface ExplodeResult {
  model: SceneModel
  /** Ids of the edges/faces recreated in the parent (root) context. */
  newIds: string[]
}

/**
 * Explode an instance: transform its definition geometry by the instance
 * transform back into the parent context. Vertices weld with coincident
 * context vertices; nested child instances are re-parented into the context
 * with composed transforms; unreachable definitions are garbage-collected.
 */
export function explodeInstance(model: SceneModel, instanceId: string): ExplodeResult | null {
  const instance = model.componentInstances[instanceId]
  if (!instance) return null
  const def = getInstanceDefinition(model, instance)
  if (!def) return null

  const xform = makePointTransformer(instance.transform)

  // Remove the instance WITHOUT garbage-collecting definitions yet — nested
  // child instances re-parented below may still reference them.
  const { [instanceId]: _removed, ...remainingInstances } = model.componentInstances
  let m: SceneModel = { ...model, componentInstances: remainingInstances }

  const newIds: string[] = []
  const vidMap = new Map<string, string>()
  for (const v of Object.values(def.geometry.vertices)) {
    const [m2, vid] = getOrCreateVertex(m, xform([v.x, v.y, v.z]))
    m = m2
    vidMap.set(v.id, vid)
  }
  for (const e of Object.values(def.geometry.edges)) {
    const v1 = vidMap.get(e.v1)
    const v2 = vidMap.get(e.v2)
    if (!v1 || !v2 || v1 === v2) continue
    const [m2, eid] = addEdge(m, v1, v2, {
      soft: e.soft,
      smooth: e.smooth,
      curve: e.curve,
      layerId: e.layerId,
      hidden: e.hidden,
    })
    m = m2
    newIds.push(eid)
  }
  for (const f of Object.values(def.geometry.faces)) {
    const mapped = f.vertices.map(vid => vidMap.get(vid))
    if (mapped.some(v => !v) || new Set(mapped).size < 3) continue
    const [m2, fid] = addFace(m, mapped as string[], {
      materialId: f.materialId,
      layerId: f.layerId,
      hidden: f.hidden,
      reversed: f.reversed,
      holes: mapFaceHoles(f, vidMap), // P0.4 — holes survive explode
    })
    m = m2
    newIds.push(fid)
  }

  // Re-parent nested child instances into the current context with composed
  // transforms (parentT * childLocalT).
  const parentMatrix = new THREE.Matrix4().fromArray(instance.transform)
  const reparented: Record<string, ComponentInstance> = { ...m.componentInstances }
  for (const child of Object.values(def.geometry.instances ?? {})) {
    const t = parentMatrix.clone().multiply(new THREE.Matrix4().fromArray(child.transform))
    reparented[child.id] = { ...child, transform: t.toArray() }
    newIds.push(child.id)
  }
  m = { ...m, componentInstances: reparented }

  return { model: garbageCollectDefinitions(m), newIds }
}

// ─── Duplicate ────────────────────────────────────────────────────────────────

export interface DuplicateResult {
  model: SceneModel
  instanceId: string
}

/** Duplicate an instance in the current context (same definition, same transform). */
export function duplicateInstance(model: SceneModel, instanceId: string): DuplicateResult | null {
  const instance = model.componentInstances[instanceId]
  if (!instance) return null
  const newId = genId()
  const copy: ComponentInstance = { ...instance, id: newId, transform: [...instance.transform] }
  return {
    model: { ...model, componentInstances: { ...model.componentInstances, [newId]: copy } },
    instanceId: newId,
  }
}

// ─── Instance Transforms ──────────────────────────────────────────────────────

/** Pre-multiply an instance's transform by a world-space matrix. */
function applyWorldMatrixToInstances(
  model: SceneModel,
  instanceIds: string[],
  world: THREE.Matrix4,
): SceneModel {
  let changed = false
  const componentInstances = { ...model.componentInstances }
  for (const id of instanceIds) {
    const inst = componentInstances[id]
    if (!inst) continue
    const t = new THREE.Matrix4().fromArray(inst.transform).premultiply(world)
    componentInstances[id] = { ...inst, transform: t.toArray() }
    changed = true
  }
  return changed ? { ...model, componentInstances } : model
}

export function translateInstances(model: SceneModel, instanceIds: string[], delta: Vec3): SceneModel {
  if (instanceIds.length === 0) return model
  return applyWorldMatrixToInstances(
    model,
    instanceIds,
    new THREE.Matrix4().makeTranslation(delta[0], delta[1], delta[2]),
  )
}

export function rotateInstances(
  model: SceneModel,
  instanceIds: string[],
  center: Vec3,
  axis: Vec3,
  angle: number,
): SceneModel {
  if (instanceIds.length === 0) return model
  const world = new THREE.Matrix4()
    .makeTranslation(center[0], center[1], center[2])
    .multiply(new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(...axis).normalize(), angle))
    .multiply(new THREE.Matrix4().makeTranslation(-center[0], -center[1], -center[2]))
  return applyWorldMatrixToInstances(model, instanceIds, world)
}

export function scaleInstances(
  model: SceneModel,
  instanceIds: string[],
  center: Vec3,
  sx: number,
  sy: number,
  sz: number,
): SceneModel {
  if (instanceIds.length === 0) return model
  const world = new THREE.Matrix4()
    .makeTranslation(center[0], center[1], center[2])
    .multiply(new THREE.Matrix4().makeScale(sx, sy, sz))
    .multiply(new THREE.Matrix4().makeTranslation(-center[0], -center[1], -center[2]))
  return applyWorldMatrixToInstances(model, instanceIds, world)
}
