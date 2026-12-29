/**
 * EditContext — SketchUp-style edit-in-place for groups & components.
 *
 * The scene store holds an `editingPath: string[]` of instance ids. An empty
 * path means the root context; each entry descends into the definition of
 * that instance (root instance first, then nested child instances).
 *
 * The core abstraction is the FOCUS MODEL: a SceneModel whose root soup
 * (vertices/edges/faces) is the open definition's geometry transformed into
 * WORLD coordinates, and whose componentInstances are the open definition's
 * child instances with world-composed transforms. Tools keep working in world
 * space against the focus model exactly as they do against the root model;
 * `withEditContext` runs a pure model→model operation on the focus model and
 * writes the result back into the definition in LOCAL coordinates.
 *
 * With an empty path every function here is the identity/inline path, so
 * root-level behavior is bit-for-bit unchanged.
 */

import * as THREE from 'three'
import type {
  SceneModel,
  ComponentInstance,
  Vertex,
  Edge,
  Face,
  DefinitionGeometry,
  Vec3,
} from '@/types'
import { garbageCollectDefinitions, flipWinding } from './GeometryModel'
import { polygonNormal } from '@/utils/math3d'

// ─── Containers ───────────────────────────────────────────────────────────────

/** A geometry container: the root soup or a definition's local sub-model. */
export interface EditContainer {
  vertices: Record<string, Vertex>
  edges: Record<string, Edge>
  faces: Record<string, Face>
  instances: Record<string, ComponentInstance>
}

function rootContainer(model: SceneModel): EditContainer {
  return {
    vertices: model.vertices,
    edges: model.edges,
    faces: model.faces,
    instances: model.componentInstances,
  }
}

export interface ResolvedEditContext {
  container: EditContainer
  /** Accumulated local→world matrix of the whole path. Identity at root. */
  matrix: THREE.Matrix4
  /** Definition backing the open context; null at root. */
  definitionId: string | null
}

/** Walk the editing path. Returns null if any step is invalid. */
export function resolveEditContext(model: SceneModel, path: string[]): ResolvedEditContext | null {
  let container = rootContainer(model)
  const matrix = new THREE.Matrix4()
  let definitionId: string | null = null
  for (const id of path) {
    const inst = container.instances[id]
    if (!inst) return null
    const def = model.componentDefinitions[inst.definitionId]
    if (!def) return null
    matrix.multiply(new THREE.Matrix4().fromArray(inst.transform))
    definitionId = def.id
    container = {
      vertices: def.geometry.vertices,
      edges: def.geometry.edges,
      faces: def.geometry.faces,
      instances: def.geometry.instances ?? {},
    }
  }
  return { container, matrix, definitionId }
}

/** Place a local instance without transforming or copying the containing mesh. */
export function insertInstance(model: SceneModel, path: string[], instance: ComponentInstance): SceneModel {
  if (!path.length) {
    return { ...model, componentInstances: { ...model.componentInstances, [instance.id]: instance } }
  }
  const id = resolveEditContext(model, path)?.definitionId
  if (!id) throw new Error('The destination component no longer exists.')
  const def = model.componentDefinitions[id]
  const instances = { ...def.geometry.instances, [instance.id]: instance }
  return {
    ...model,
    componentDefinitions: {
      ...model.componentDefinitions,
      [id]: { ...def, geometry: { ...def.geometry, instances } },
    },
  }
}

/** Longest valid prefix of an editing path against a (possibly new) model. */
export function validateEditingPath(model: SceneModel, path: string[]): string[] {
  if (path.length === 0) return path
  let container = rootContainer(model)
  const valid: string[] = []
  for (const id of path) {
    const inst = container.instances[id]
    if (!inst) break
    const def = model.componentDefinitions[inst.definitionId]
    if (!def || inst.locked || !new THREE.Matrix4().fromArray(inst.transform).determinant()) break
    valid.push(id)
    container = {
      vertices: def.geometry.vertices,
      edges: def.geometry.edges,
      faces: def.geometry.faces,
      instances: def.geometry.instances ?? {},
    }
  }
  return valid.length === path.length ? path : valid
}

/** The instances along an editing path (for breadcrumbs). */
export function getPathInstances(model: SceneModel, path: string[]): ComponentInstance[] {
  const result: ComponentInstance[] = []
  let container = rootContainer(model)
  for (const id of path) {
    const inst = container.instances[id]
    if (!inst) break
    result.push(inst)
    const def = model.componentDefinitions[inst.definitionId]
    if (!def) break
    container = {
      vertices: def.geometry.vertices,
      edges: def.geometry.edges,
      faces: def.geometry.faces,
      instances: def.geometry.instances ?? {},
    }
  }
  return result
}

/**
 * Padded, oriented world-space bounds of the innermost open edit context.
 *
 * Bounds are measured in the definition's local coordinates (including all
 * nested instance geometry) and then transformed through the complete edit
 * path. This keeps the box aligned with a rotated/scaled group, matching the
 * edit boundary users see in SketchUp instead of producing a world-axis AABB.
 * Corner order is 000, 100, 110, 010, 001, 101, 111, 011.
 */
export function getEditContextBoundaryCorners(
  model: SceneModel,
  path: string[],
  paddingRatio = 0.04,
): Vec3[] | null {
  if (path.length === 0) return null
  const resolved = resolveEditContext(model, path)
  if (!resolved?.definitionId) return null

  const bounds = new THREE.Box3()
  collectContainerBounds(
    model,
    resolved.container,
    new THREE.Matrix4(),
    bounds,
  )
  if (bounds.isEmpty()) return null

  const size = bounds.getSize(new THREE.Vector3())
  const maxDimension = Math.max(size.x, size.y, size.z)
  // A point-only context still needs a visible/clickable enclosure. For all
  // normal geometry, padding remains proportional to the group's own size.
  const padding = maxDimension > 1e-9 ? maxDimension * paddingRatio : 0.1
  bounds.min.addScalar(-padding)
  bounds.max.addScalar(padding)

  const { min, max } = bounds
  const localCorners = [
    new THREE.Vector3(min.x, min.y, min.z),
    new THREE.Vector3(max.x, min.y, min.z),
    new THREE.Vector3(max.x, max.y, min.z),
    new THREE.Vector3(min.x, max.y, min.z),
    new THREE.Vector3(min.x, min.y, max.z),
    new THREE.Vector3(max.x, min.y, max.z),
    new THREE.Vector3(max.x, max.y, max.z),
    new THREE.Vector3(min.x, max.y, max.z),
  ]
  return localCorners.map((corner) => {
    corner.applyMatrix4(resolved.matrix)
    return [corner.x, corner.y, corner.z]
  })
}

/** Add one definition container and all of its nested instances to a local box. */
function collectContainerBounds(
  model: SceneModel,
  container: EditContainer,
  matrix: THREE.Matrix4,
  bounds: THREE.Box3,
): void {
  const point = new THREE.Vector3()
  for (const vertex of Object.values(container.vertices)) {
    point.set(vertex.x, vertex.y, vertex.z).applyMatrix4(matrix)
    bounds.expandByPoint(point)
  }
  for (const instance of Object.values(container.instances)) {
    const definition = model.componentDefinitions[instance.definitionId]
    if (!definition) continue
    const childMatrix = matrix.clone().multiply(new THREE.Matrix4().fromArray(instance.transform))
    collectContainerBounds(
      model,
      {
        vertices: definition.geometry.vertices,
        edges: definition.geometry.edges,
        faces: definition.geometry.faces,
        instances: definition.geometry.instances ?? {},
      },
      childMatrix,
      bounds,
    )
  }
}

/** Find an instance anywhere in the model (root or nested in any definition). */
export function findInstanceById(model: SceneModel, instanceId: string): ComponentInstance | null {
  const root = model.componentInstances[instanceId]
  if (root) return root
  for (const def of Object.values(model.componentDefinitions)) {
    const inst = def.geometry.instances?.[instanceId]
    if (inst) return inst
  }
  return null
}

/** Count instances of a definition across the root and all definitions. */
export function countDefinitionInstances(model: SceneModel, definitionId: string): number {
  let count = 0
  for (const inst of Object.values(model.componentInstances)) {
    if (inst.definitionId === definitionId) count++
  }
  for (const def of Object.values(model.componentDefinitions)) {
    for (const inst of Object.values(def.geometry.instances ?? {})) {
      if (inst.definitionId === definitionId) count++
    }
  }
  return count
}

// ─── Focus Model ──────────────────────────────────────────────────────────────

/**
 * Build the focus model for a path: the open definition's geometry in world
 * coordinates plus its child instances with world-composed transforms.
 * Everything OUTSIDE the open context is excluded, so picking/inference
 * against the focus model is automatically restricted to the context.
 * Returns the model unchanged for the root path.
 *
 * P4.2: memoized on (model identity, path) — getFocusModel is a pure function
 * of both, and tools call it on every mousemove. Without the memo each call
 * rebuilt fresh vertex/face dicts inside edit contexts, which both cost
 * O(V+F) per event and broke every identity-keyed downstream cache
 * (InferenceEngine snap cache, SpatialIndex grids).
 */
let focusMemo: { model: SceneModel; pathKey: string; focus: SceneModel } | null = null
const identity = new THREE.Matrix4()

export function clearFocusMemory(): void {
  focusMemo = null
}

export function getFocusModel(model: SceneModel, path: string[]): SceneModel {
  if (path.length === 0) return model
  const pathKey = path.join('\u0000')
  if (focusMemo && focusMemo.model === model && focusMemo.pathKey === pathKey) {
    return focusMemo.focus
  }
  const focus = buildFocusModel(model, path)
  focusMemo = { model, pathKey, focus }
  return focus
}

function buildFocusModel(model: SceneModel, path: string[]): SceneModel {
  const resolved = resolveEditContext(model, path)
  if (!resolved || !resolved.definitionId) return model
  const { container, matrix } = resolved
  // Most imported components are placed at the origin. Their immutable
  // dictionaries are already in world space and can share all indices.
  if (matrix.equals(identity)) {
    const { vertices, edges, faces, instances } = container
    return { ...model, vertices, edges, faces, componentInstances: instances }
  }
  const mirrored = matrix.determinant() < 0
  const v = new THREE.Vector3()
  const vertices: Record<string, Vertex> = {}
  for (const vert of Object.values(container.vertices)) {
    v.set(vert.x, vert.y, vert.z).applyMatrix4(matrix)
    vertices[vert.id] = { ...vert, x: v.x, y: v.y, z: v.z }
  }

  const faces: Record<string, Face> = {}
  for (const original of Object.values(container.faces)) {
    const f = mirrored ? flipWinding(original) : original
    const pts: Vec3[] = []
    let ok = true
    for (const vid of f.vertices) {
      const wv = vertices[vid]
      if (!wv) { ok = false; break }
      pts.push([wv.x, wv.y, wv.z])
    }
    if (ok && pts.length >= 3) {
      const n = polygonNormal(pts)
      faces[f.id] = { ...f, normal: [n[0], n[1], n[2]] }
    } else {
      faces[f.id] = f
    }
  }

  const componentInstances: Record<string, ComponentInstance> = {}
  for (const inst of Object.values(container.instances)) {
    const t = matrix.clone().multiply(new THREE.Matrix4().fromArray(inst.transform))
    componentInstances[inst.id] = { ...inst, transform: t.toArray() }
  }

  return {
    ...model,
    vertices,
    edges: { ...container.edges },
    faces,
    componentInstances,
  }
}

// ─── Context-Aware Edits ──────────────────────────────────────────────────────

function sameTransform(a: number[], b: number[]): boolean {
  if (a === b) return true
  for (let i = 0; i < 16; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Run a pure model operation against the open context and return the updated
 * FULL model plus the operation's extra result. At root this is a direct
 * passthrough. In a context the operation receives the focus model (world
 * coordinates) and its result is written back into the open definition in
 * local coordinates; new definitions the operation created (Make Group inside
 * a context) are merged, and unreachable definitions are garbage-collected.
 */
export function withEditContextR<T>(
  model: SceneModel,
  path: string[],
  fn: (m: SceneModel) => [SceneModel, T],
): [SceneModel, T] {
  if (path.length === 0) return fn(model)
  const resolved = resolveEditContext(model, path)
  if (!resolved || !resolved.definitionId) return fn(model)

  const focus = getFocusModel(model, path)
  const [edited, out] = fn(focus)
  if (edited === focus) return [model, out]

  const { container, matrix } = resolved
  const mirrored = matrix.determinant() < 0
  const inv = matrix.clone().invert()
  const v = new THREE.Vector3()

  // Vertices: world → local. Untouched vertices reuse the original local
  // object to avoid floating-point round-trip drift.
  const vertices: Record<string, Vertex> = {}
  for (const vert of Object.values(edited.vertices)) {
    const focusVert = focus.vertices[vert.id]
    const origVert = container.vertices[vert.id]
    if (
      focusVert && origVert &&
      focusVert.x === vert.x && focusVert.y === vert.y && focusVert.z === vert.z
    ) {
      vertices[vert.id] = origVert
    } else {
      v.set(vert.x, vert.y, vert.z).applyMatrix4(inv)
      vertices[vert.id] = { ...vert, x: v.x, y: v.y, z: v.z }
    }
  }

  // Faces: recompute normals from local positions; untouched faces whose
  // vertices are all untouched reuse the original object.
  const faces: Record<string, Face> = {}
  for (const editedFace of Object.values(edited.faces)) {
    const f = mirrored ? flipWinding(editedFace) : editedFace
    const origFace = container.faces[f.id]
    if (
      origFace &&
      focus.faces[f.id] === editedFace &&
      f.vertices.every(vid => vertices[vid] === container.vertices[vid])
    ) {
      faces[f.id] = origFace
      continue
    }
    const pts: Vec3[] = []
    let ok = true
    for (const vid of f.vertices) {
      const lv = vertices[vid]
      if (!lv) { ok = false; break }
      pts.push([lv.x, lv.y, lv.z])
    }
    if (ok && pts.length >= 3) {
      const n = polygonNormal(pts)
      faces[f.id] = { ...f, normal: [n[0], n[1], n[2]] }
    } else {
      faces[f.id] = f
    }
  }

  // Child instances: world transform → local transform. Untouched transforms
  // reuse the original local transform array.
  const instances: Record<string, ComponentInstance> = {}
  for (const inst of Object.values(edited.componentInstances)) {
    const focusInst = focus.componentInstances[inst.id]
    const origInst = container.instances[inst.id]
    if (focusInst && origInst && sameTransform(focusInst.transform, inst.transform)) {
      instances[inst.id] = { ...inst, transform: origInst.transform }
    } else {
      const t = inv.clone().multiply(new THREE.Matrix4().fromArray(inst.transform))
      instances[inst.id] = { ...inst, transform: t.toArray() }
    }
  }

  const geometry: DefinitionGeometry = { vertices, edges: edited.edges, faces, instances }

  // Definitions: start from the full model's set, layer on anything the
  // operation added/updated, then install the open definition's new geometry.
  // Deletions inside the focus model are ignored here — reachability GC below
  // is the single authority on which definitions survive.
  const componentDefinitions = { ...model.componentDefinitions, ...edited.componentDefinitions }
  const openDef = componentDefinitions[resolved.definitionId]
  componentDefinitions[resolved.definitionId] = { ...openDef, geometry }

  const result: SceneModel = {
    ...model,
    componentDefinitions,
    materials: edited.materials,
    layers: edited.layers,
    guides: edited.guides,
    activeLayerId: edited.activeLayerId,
  }
  return [garbageCollectDefinitions(result), out]
}

/** Convenience wrapper for operations with no extra result. */
export function withEditContext(
  model: SceneModel,
  path: string[],
  fn: (m: SceneModel) => SceneModel,
): SceneModel {
  const [result] = withEditContextR(model, path, m => [fn(m), undefined])
  return result
}
