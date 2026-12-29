import { create } from 'zustand'
import { subscribeWithSelector, persist } from 'zustand/middleware'
import type { SceneModel, Selection, HistoryEntry, Vec3, Layer, Material, ModelUnits, SceneRecord, Edge } from '@/types'
import { normalizeUnits, setCurrentUnits } from '@/utils/units'
import {
  createEmptyModel,
  addVertex,
  addEdge,
  addFace,
  removeFace,
  removeEdge,
  removeVertex,
  removeEntities,
  moveVertices,
  setFaceMaterial,
  addMaterial,
  updateMaterial,
  removeMaterial,
  addLayer,
  updateLayer,
  removeLayer,
  getOrCreateVertex,
  splitAllEdgesAtVertex,
  reverseFace,
} from '@/core/GeometryModel'
import { runFaceDetection } from '@/core/FaceDetection'
import { clearInferenceMemory } from '@/core/InferenceEngine'
import { updateEdges, softenEdgesByAngle } from '@/core/SoftenEdges'
import { moveSelection, rotateSelection, scaleSelection, pushPullFace } from '@/core/Operations'
import { makeGroup, makeComponent, explodeInstance, duplicateInstance } from '@/core/GroupOperations'
import { applySectionActiveState } from '@/core/SectionPlanes'
import { withEditContext, withEditContextR, getFocusModel, validateEditingPath } from '@/core/EditContext'
import { useUIStore } from '@/store/uiStore'
import { sceneStorage, type ScenePersistedState } from '@/store/persistStorage'

const MAX_HISTORY = 100

// Geometry operations return immutable roots and share unchanged dictionaries.
// Keep those roots in history so a one-vertex edit doesn't also copy every
// component, texture and scene. Selection ids belong to one edit context.
interface SceneHistoryEntry extends HistoryEntry {
  editingPath: string[]
}

const createInitialHistoryEntry = (model: SceneModel): SceneHistoryEntry => ({
  description: 'Initial',
  model,
  selection: { ids: [], mode: 'entity' },
  editingPath: [],
})

function historyEntry(state: SceneState, description: string): SceneHistoryEntry {
  return { description, model: state.model, selection: state.selection, editingPath: state.editingPath }
}

function restoreHistoryEntry(state: SceneState, historyIndex: number) {
  const { model, selection, editingPath: recordedPath } = state.history[historyIndex]
  const editingPath = validateEditingPath(model, state.editingPath)
  // Preserve the current context when possible. Never restore ids recorded
  // inside a different component, or on a path removed by this undo.
  const sameContext = editingPath === state.editingPath &&
    editingPath.length === recordedPath.length && editingPath.every((id, i) => id === recordedPath[i])
  return {
    model,
    selection: sameContext ? selection : { ...selection, ids: [] },
    historyIndex,
    historyRevision: state.historyRevision + 1,
    editingPath,
    modelVersion: state.modelVersion + 1,
  }
}

// ─── Store Shape ─────────────────────────────────────────────────────────────

export interface SceneState {
  model: SceneModel
  selection: Selection
  history: SceneHistoryEntry[]
  historyIndex: number
  /** Identifies a re-applicable edit. Unlike the undo cursor this never wraps
   * at the history cap or repeats when a new edit replaces an undone one. */
  historyRevision: number

  // Version counter — increment whenever model changes so subscribers re-render
  modelVersion: number

  /**
   * Edit-in-place context stack: instance ids from the root down to the open
   * definition. Empty = editing the root model. All geometry actions below
   * target the OPEN context (root soup when empty, else the opened
   * definition's local geometry — world↔local mapping handled internally).
   * Context changes are NOT history entries.
   */
  editingPath: string[]

  // Actions — Edit context
  /** Open an instance of the current context for editing (push). */
  openEditContext(instanceId: string): void
  /** Close the innermost context (pop). Selects the closed instance. */
  closeEditContext(): void
  /** Jump directly to a context level (breadcrumb / outliner). */
  setEditingPathAction(path: string[]): void

  // Actions — Model
  addVertexAction(x: number, y: number, z: number): string
  addEdgeAction(v1: string, v2: string, opts?: { layerId?: string }): string
  addFaceAction(vertexIds: string[], opts?: { materialId?: string | null; layerId?: string }): string
  addEdgeWithVertices(
    p1: Vec3,
    p2: Vec3,
    opts?: { detectFaces?: boolean; layerId?: string },
  ): { v1: string; v2: string; edgeId: string; model: SceneModel }
  removeFaceAction(id: string): void
  removeEdgeAction(id: string): void
  removeVertexAction(id: string): void
  removeEntitiesAction(ids: string[]): void
  moveVerticesAction(moves: Map<string, Vec3>): void
  pushPullFaceAction(faceId: string, distance: number): string
  moveSelectionAction(delta: Vec3): void
  rotateSelectionAction(center: Vec3, axis: Vec3, angle: number): void
  scaleSelectionAction(center: Vec3, sx: number, sy: number, sz: number): void
  setFaceMaterialAction(faceId: string, materialId: string | null): void
  reverseFacesAction(faceIds: string[]): void
  /**
   * Set the model's display/parse units (P3.7). A model mutation (persists,
   * saves into the file, undoable) — callers push history.
   */
  setModelUnitsAction(units: ModelUnits): void
  /**
   * Batch-update edge soft/smooth/hidden flags (P2.11). No history entry —
   * callers push one. No-op (no modelVersion bump) when nothing changes.
   */
  updateEdgesAction(updates: Record<string, Partial<Pick<Edge, 'soft' | 'smooth' | 'hidden'>>>): void
  /**
   * Soften Edges by dihedral angle (P2.11): edges in scope with exactly two
   * adjacent faces get soft+smooth when their dihedral ≤ threshold, cleared
   * otherwise. `edgeIds` null = every edge in the open context. Returns true
   * when at least one edge changed (callers push history on commit).
   */
  softenEdgesByAngleAction(edgeIds: string[] | null, thresholdRad: number, softenCoplanar: boolean): boolean

  // Actions — Groups & Components (callers push history on success)
  /** Group the current selection; selects the new instance. Returns its id. */
  makeGroupAction(): string | null
  /** Make a named component from the current selection; selects the new instance. */
  makeComponentAction(name: string): string | null
  /** Explode every selected instance back into the current context. */
  explodeSelectedAction(): boolean
  /** Duplicate an instance in the current context; selects the copy. */
  duplicateInstanceAction(instanceId: string): string | null
  /** Rename an instance (root or nested anywhere). */
  renameInstanceAction(instanceId: string, name: string): void
  /** Rename a component definition. */
  renameDefinitionAction(definitionId: string, name: string): void

  // Actions — Materials
  addMaterialAction(mat: Omit<Material, 'id'>): string
  updateMaterialAction(id: string, updates: Partial<Material>): void
  removeMaterialAction(id: string): void

  // Actions — Scenes (scenes are model data — every mutation is undoable,
  // EXCEPT applySceneLayerVisibility which is a view change on activation)
  /** Append a saved scene. Pushes history ('Add Scene'). */
  addSceneAction(record: SceneRecord): void
  /** Merge updates into a scene. Pushes history with the given description. */
  updateSceneAction(id: string, updates: Partial<Omit<SceneRecord, 'id'>>, description?: string): void
  /** Delete a scene. Pushes history ('Delete Scene'). */
  removeSceneAction(id: string): void
  /** Rename a scene. Pushes history ('Rename Scene'). No-op if unchanged. */
  renameSceneAction(id: string, name: string): void
  /** Move a scene to a new index in the tab order. Pushes history. */
  reorderSceneAction(id: string, newIndex: number): void
  /**
   * Batch-apply a scene's layer visibility snapshot in ONE model update.
   * Deliberately NOT a history entry — scene activation is a view change.
   */
  applySceneLayerVisibility(visibility: Record<string, boolean>): void
  /**
   * Apply a scene's section state: make `activePlaneId` the single active
   * section plane (null = no cut). Like layer visibility on activation,
   * deliberately NOT a history entry.
   */
  applySceneSectionState(activePlaneId: string | null): void

  // Actions — Layers
  addLayerAction(name: string): string
  updateLayerAction(id: string, updates: Partial<Layer>): void
  removeLayerAction(id: string): void
  setActiveLayer(id: string): void

  // Actions — Selection
  setSelection(ids: string[]): void
  addToSelection(ids: string[]): void
  removeFromSelection(ids: string[]): void
  clearSelection(): void

  // Actions — History
  pushToHistory(description: string): void
  /**
   * Replace the current top history entry with a snapshot of the current
   * model/selection (VCB re-apply of a just-committed operation). The
   * history index does not move. No-op at index 0 (the initial seed).
   */
  replaceTopHistoryEntry(description: string): void
  undo(): void
  redo(): void

  // Actions — Model
  loadModel(model: SceneModel): void
  applyModel(model: SceneModel): void
  resetModel(): void
}

// ─── Store Implementation ─────────────────────────────────────────────────────

export const useSceneStore = create<SceneState>()(
  persist(
    subscribeWithSelector((set, get) => {
    const initialModel = createEmptyModel()
    return {
    model: initialModel,
    selection: { ids: [], mode: 'entity' },
    history: [createInitialHistoryEntry(initialModel)],
    historyIndex: 0,
    historyRevision: 0,
    modelVersion: 0,
    editingPath: [],

    // ── Edit Context Actions ──
    // Context changes are NOT history entries (SketchUp behavior).

    openEditContext(instanceId) {
      const state = get()
      const focus = getFocusModel(state.model, state.editingPath)
      const instance = focus.componentInstances[instanceId]
      if (!instance || instance.locked) return
      set({
        editingPath: [...state.editingPath, instanceId],
        historyRevision: state.historyRevision + 1,
        selection: { ...state.selection, ids: [] },
      })
    },

    closeEditContext() {
      const state = get()
      if (state.editingPath.length === 0) return
      const popped = state.editingPath[state.editingPath.length - 1]
      set({
        editingPath: state.editingPath.slice(0, -1),
        historyRevision: state.historyRevision + 1,
        selection: { ...state.selection, ids: [popped] },
      })
    },

    setEditingPathAction(path) {
      const state = get()
      set({
        editingPath: validateEditingPath(state.model, path),
        historyRevision: state.historyRevision + 1,
        selection: { ...state.selection, ids: [] },
      })
    },

    // ── Model Actions ──
    // All geometry actions route through the open edit context: with an empty
    // editingPath they operate on the root soup exactly as before; inside a
    // context they operate on the opened definition's local geometry (input
    // world coordinates are mapped into the definition frame automatically).

    addVertexAction(x, y, z) {
      const state = get()
      const [newModel, id] = withEditContextR(state.model, state.editingPath, m => addVertex(m, x, y, z))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    addEdgeAction(v1, v2, opts) {
      const state = get()
      const [newModel, id] = withEditContextR(state.model, state.editingPath, m => addEdge(m, v1, v2, opts))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    addFaceAction(vertexIds, opts) {
      const state = get()
      const [newModel, id] = withEditContextR(state.model, state.editingPath, m => addFace(m, vertexIds, opts))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    addEdgeWithVertices(p1, p2, opts = {}) {
      const state = get()
      const [newModel, result] = withEditContextR(state.model, state.editingPath, model => {
        let m = model

        const [m1, v1id] = getOrCreateVertex(m, p1)
        m = m1
        const [m2, v2id] = getOrCreateVertex(m, p2)
        m = m2

        // Split any existing edges that geometrically contain the new vertices
        m = splitAllEdgesAtVertex(m, v1id)
        m = splitAllEdgesAtVertex(m, v2id)

        const [m3, edgeId] = addEdge(m, v1id, v2id, { layerId: opts.layerId })
        m = m3

        if (opts.detectFaces !== false) {
          m = runFaceDetection(m, v1id, v2id)
        }

        return [m, { v1: v1id, v2: v2id, edgeId, model: m }]
      })

      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return result
    },

    removeFaceAction(id) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => removeFace(m, id))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    removeEdgeAction(id) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => removeEdge(m, id))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    removeVertexAction(id) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => removeVertex(m, id))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    removeEntitiesAction(ids) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => removeEntities(m, ids))
      set({
        model: newModel,
        selection: { ...state.selection, ids: state.selection.ids.filter(id => !ids.includes(id)) },
        editingPath: validateEditingPath(newModel, state.editingPath),
        modelVersion: state.modelVersion + 1,
      })
    },

    moveVerticesAction(moves) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => moveVertices(m, moves))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    pushPullFaceAction(faceId, distance) {
      const state = get()
      const [newModel, newFaceId] = withEditContextR(state.model, state.editingPath, m => {
        const result = pushPullFace(m, faceId, distance)
        return [result.model, result.newFaceId]
      })
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return newFaceId
    },

    moveSelectionAction(delta) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m =>
        moveSelection(m, state.selection.ids, delta))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    rotateSelectionAction(center, axis, angle) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m =>
        rotateSelection(m, state.selection.ids, center, axis, angle))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    scaleSelectionAction(center, sx, sy, sz) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m =>
        scaleSelection(m, state.selection.ids, center, sx, sy, sz))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    setFaceMaterialAction(faceId, materialId) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m =>
        setFaceMaterial(m, faceId, materialId))
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    reverseFacesAction(faceIds) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => {
        let model = m
        for (const id of faceIds) {
          model = reverseFace(model, id)
        }
        return model
      })
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    setModelUnitsAction(units) {
      const state = get()
      const next = normalizeUnits(units)
      const cur = state.model.units
      if (cur && cur.system === next.system && cur.lengthUnit === next.lengthUnit && cur.precision === next.precision) return
      // modelVersion bump re-renders panels/StatusBar; the units registry
      // subscription below re-points the formatters.
      set({ model: { ...state.model, units: next }, modelVersion: state.modelVersion + 1 })
    },

    updateEdgesAction(updates) {
      const state = get()
      const newModel = withEditContext(state.model, state.editingPath, m => updateEdges(m, updates))
      if (newModel === state.model) return
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    softenEdgesByAngleAction(edgeIds, thresholdRad, softenCoplanar) {
      const state = get()
      let changed = 0
      const newModel = withEditContext(state.model, state.editingPath, m => {
        const [nm, c] = softenEdgesByAngle(m, edgeIds, thresholdRad, softenCoplanar)
        changed = c
        return nm
      })
      if (changed === 0 || newModel === state.model) return false
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return true
    },

    // ── Group / Component Actions ──

    makeGroupAction() {
      const state = get()
      const [newModel, instanceId] = withEditContextR<string | null>(
        state.model, state.editingPath, m => {
          const result = makeGroup(m, state.selection.ids)
          return result ? [result.model, result.instanceId] : [m, null]
        })
      if (!instanceId) return null
      set({
        model: newModel,
        selection: { ...state.selection, ids: [instanceId] },
        modelVersion: state.modelVersion + 1,
      })
      return instanceId
    },

    makeComponentAction(name) {
      const state = get()
      const [newModel, instanceId] = withEditContextR<string | null>(
        state.model, state.editingPath, m => {
          const result = makeComponent(m, state.selection.ids, name)
          return result ? [result.model, result.instanceId] : [m, null]
        })
      if (!instanceId) return null
      set({
        model: newModel,
        selection: { ...state.selection, ids: [instanceId] },
        modelVersion: state.modelVersion + 1,
      })
      return instanceId
    },

    explodeSelectedAction() {
      const state = get()
      const [newModel, newIds] = withEditContextR<string[] | null>(
        state.model, state.editingPath, m => {
          const instanceIds = state.selection.ids.filter(id => m.componentInstances[id])
          if (instanceIds.length === 0) return [m, null]
          let model = m
          const ids: string[] = []
          for (const iid of instanceIds) {
            const result = explodeInstance(model, iid)
            if (result) {
              model = result.model
              ids.push(...result.newIds)
            }
          }
          return [model, ids]
        })
      if (!newIds) return false
      set({
        model: newModel,
        selection: { ...state.selection, ids: newIds },
        modelVersion: state.modelVersion + 1,
      })
      return true
    },

    duplicateInstanceAction(instanceId) {
      const state = get()
      const [newModel, newId] = withEditContextR<string | null>(
        state.model, state.editingPath, m => {
          const result = duplicateInstance(m, instanceId)
          return result ? [result.model, result.instanceId] : [m, null]
        })
      if (!newId) return null
      set({
        model: newModel,
        selection: { ...state.selection, ids: [newId] },
        modelVersion: state.modelVersion + 1,
      })
      return newId
    },

    renameInstanceAction(instanceId, name) {
      const state = get()
      const model = state.model
      if (model.componentInstances[instanceId]) {
        const inst = model.componentInstances[instanceId]
        set({
          model: {
            ...model,
            componentInstances: {
              ...model.componentInstances,
              [instanceId]: { ...inst, name },
            },
          },
          modelVersion: state.modelVersion + 1,
        })
        return
      }
      // Nested: find the definition containing the instance.
      for (const def of Object.values(model.componentDefinitions)) {
        const inst = def.geometry.instances?.[instanceId]
        if (!inst) continue
        set({
          model: {
            ...model,
            componentDefinitions: {
              ...model.componentDefinitions,
              [def.id]: {
                ...def,
                geometry: {
                  ...def.geometry,
                  instances: { ...def.geometry.instances, [instanceId]: { ...inst, name } },
                },
              },
            },
          },
          modelVersion: state.modelVersion + 1,
        })
        return
      }
    },

    renameDefinitionAction(definitionId, name) {
      const state = get()
      const def = state.model.componentDefinitions[definitionId]
      if (!def) return
      set({
        model: {
          ...state.model,
          componentDefinitions: {
            ...state.model.componentDefinitions,
            [definitionId]: { ...def, name },
          },
        },
        modelVersion: state.modelVersion + 1,
      })
    },

    // ── Material Actions ──

    addMaterialAction(mat) {
      const state = get()
      const [newModel, id] = addMaterial(state.model, mat)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    updateMaterialAction(id, updates) {
      const state = get()
      set({ model: updateMaterial(state.model, id, updates), modelVersion: state.modelVersion + 1 })
    },

    removeMaterialAction(id) {
      const state = get()
      set({ model: removeMaterial(state.model, id), modelVersion: state.modelVersion + 1 })
    },

    // ── Scene Actions ──
    // Scenes live in the model (persist + undo). All mutations below push
    // history themselves — SketchUp parity: scene management is undoable.

    addSceneAction(record) {
      const state = get()
      set({
        model: { ...state.model, scenes: [...state.model.scenes, record] },
        modelVersion: state.modelVersion + 1,
      })
      get().pushToHistory('Add Scene')
    },

    updateSceneAction(id, updates, description = 'Update Scene') {
      const state = get()
      const idx = state.model.scenes.findIndex(s => s.id === id)
      if (idx < 0) return
      const scenes = state.model.scenes.slice()
      scenes[idx] = { ...scenes[idx], ...updates, id }
      set({
        model: { ...state.model, scenes },
        modelVersion: state.modelVersion + 1,
      })
      get().pushToHistory(description)
    },

    removeSceneAction(id) {
      const state = get()
      const scenes = state.model.scenes.filter(s => s.id !== id)
      if (scenes.length === state.model.scenes.length) return
      set({
        model: { ...state.model, scenes },
        modelVersion: state.modelVersion + 1,
      })
      get().pushToHistory('Delete Scene')
    },

    renameSceneAction(id, name) {
      const trimmed = name.trim()
      if (!trimmed) return
      const scene = get().model.scenes.find(s => s.id === id)
      if (!scene || scene.name === trimmed) return
      get().updateSceneAction(id, { name: trimmed }, 'Rename Scene')
    },

    reorderSceneAction(id, newIndex) {
      const state = get()
      const idx = state.model.scenes.findIndex(s => s.id === id)
      if (idx < 0) return
      const clamped = Math.max(0, Math.min(state.model.scenes.length - 1, newIndex))
      if (clamped === idx) return
      const scenes = state.model.scenes.slice()
      const [moved] = scenes.splice(idx, 1)
      scenes.splice(clamped, 0, moved)
      set({
        model: { ...state.model, scenes },
        modelVersion: state.modelVersion + 1,
      })
      get().pushToHistory('Reorder Scenes')
    },

    applySceneLayerVisibility(visibility) {
      const state = get()
      let changed = false
      const layers: Record<string, Layer> = { ...state.model.layers }
      for (const [layerId, visible] of Object.entries(visibility)) {
        const layer = layers[layerId]
        if (layer && layer.visible !== visible) {
          layers[layerId] = { ...layer, visible }
          changed = true
        }
      }
      if (!changed) return
      // One batched update, one modelVersion bump (triggers the render sync),
      // NO history entry — activation is a view change, not an edit.
      set({ model: { ...state.model, layers }, modelVersion: state.modelVersion + 1 })
    },

    applySceneSectionState(activePlaneId) {
      const state = get()
      const newModel = applySectionActiveState(state.model, activePlaneId)
      if (newModel === state.model) return
      // No history entry — scene activation is a view change (same contract
      // as applySceneLayerVisibility above).
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    // ── Layer Actions ──

    addLayerAction(name) {
      const state = get()
      const [newModel, id] = addLayer(state.model, name)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    updateLayerAction(id, updates) {
      const state = get()
      set({ model: updateLayer(state.model, id, updates), modelVersion: state.modelVersion + 1 })
    },

    removeLayerAction(id) {
      const state = get()
      set({ model: removeLayer(state.model, id), modelVersion: state.modelVersion + 1 })
    },

    setActiveLayer(id) {
      // Intentionally does NOT bump modelVersion — active layer is draw-target
      // metadata only; no geometry or visual state changes.
      const state = get()
      set({ model: { ...state.model, activeLayerId: id } })
    },

    // ── Selection Actions ──

    setSelection(ids) {
      set(state => ({ selection: { ...state.selection, ids: ids.slice() } }))
    },

    addToSelection(ids) {
      set(state => ({
        selection: {
          ...state.selection,
          ids: [...new Set([...state.selection.ids, ...ids])],
        },
      }))
    },

    removeFromSelection(ids) {
      const idSet = new Set(ids)
      set(state => ({
        selection: {
          ...state.selection,
          ids: state.selection.ids.filter(id => !idSet.has(id)),
        },
      }))
    },

    clearSelection() {
      set(state => ({ selection: { ...state.selection, ids: [] } }))
    },

    // ── History Actions ──

    // Call AFTER mutating the model: snapshots the new (post-operation) state,
    // so history[historyIndex] always mirrors the current model.
    pushToHistory(description) {
      const state = get()
      const newHistory = state.history.slice(0, state.historyIndex + 1)
      newHistory.push(historyEntry(state, description))

      if (newHistory.length > MAX_HISTORY) newHistory.shift()

      set({ history: newHistory, historyIndex: newHistory.length - 1, historyRevision: state.historyRevision + 1 })
      // Every model-mutating commit lands here — single choke point for
      // unsaved-changes tracking.
      useUIStore.getState().markUnsaved()
    },

    replaceTopHistoryEntry(description) {
      const state = get()
      if (state.historyIndex <= 0) return
      const newHistory = state.history.slice(0, state.historyIndex + 1)
      newHistory[state.historyIndex] = historyEntry(state, description)
      set({ history: newHistory })
      useUIStore.getState().markUnsaved()
    },

    undo() {
      const state = get()
      if (state.historyIndex <= 0) return

      set(restoreHistoryEntry(state, state.historyIndex - 1))
      useUIStore.getState().markUnsaved()
    },

    redo() {
      const state = get()
      if (state.historyIndex >= state.history.length - 1) return

      set(restoreHistoryEntry(state, state.historyIndex + 1))
      useUIStore.getState().markUnsaved()
    },

    loadModel(model) {
      // Hover-encouraged inference anchors reference the OLD model's
      // geometry — a From-Point snap against a replaced model would infer
      // from phantom positions.
      clearInferenceMemory()
      set({
        model,
        selection: { ids: [], mode: 'entity' },
        history: [createInitialHistoryEntry(model)],
        historyIndex: 0,
        historyRevision: get().historyRevision + 1,
        editingPath: [],
        modelVersion: get().modelVersion + 1,
      })
    },

    applyModel(model) {
      const state = get()
      set({
        model,
        editingPath: validateEditingPath(model, state.editingPath),
        modelVersion: state.modelVersion + 1,
      })
    },

    resetModel() {
      clearInferenceMemory() // see loadModel — anchors point at deleted geometry
      const model = createEmptyModel()
      set({
        model,
        selection: { ids: [], mode: 'entity' },
        history: [createInitialHistoryEntry(model)],
        historyIndex: 0,
        historyRevision: get().historyRevision + 1,
        editingPath: [],
        modelVersion: get().modelVersion + 1,
      })
    },
  }
  }),
  {
    name: 'threemesh-scene',
    // v1 = IndexedDB, model-only payload. Stub for future migrations; the
    // legacy localStorage payload (unversioned model+history) is imported by
    // the storage adapter itself, not here.
    version: 1,
    // Debounced, validated, async IndexedDB storage — see persistStorage.ts.
    storage: sceneStorage,
    // Persist the model ONLY. History (up to 100 full model snapshots) would
    // blow the quota and serialize on every write; losing undo history across
    // reloads is correct SketchUp-like behavior. Transient fields (selection,
    // editingPath, modelVersion) must not persist either — history and
    // editingPath are re-seeded in onFinishHydration below.
    partialize: (state) => ({ model: state.model }),
    migrate: (persisted) => persisted as ScenePersistedState,
    onRehydrateStorage: () => (_state, error) => {
      if (error) console.warn('[autosave] scene rehydration failed — starting empty.', error)
    },
  },
  ),
)

// Storage is async (IndexedDB), so rehydration completes AFTER the app first
// renders with the empty model. Once the stored model lands, seed history with
// it as the single initial entry (the P0.1 pattern), reset transient state,
// and bump modelVersion via a real setState so Viewport's effect re-syncs the
// scene graph (in-place mutation in onRehydrateStorage would not notify React
// subscribers post-mount).
useSceneStore.persist.onFinishHydration(() => {
  const s = useSceneStore.getState()
  useSceneStore.setState({
    history: [createInitialHistoryEntry(s.model)],
    historyIndex: 0,
    historyRevision: s.historyRevision + 1,
    editingPath: [],
    selection: { ids: [], mode: 'entity' },
    modelVersion: s.modelVersion + 1,
  })
})

// Units registry (P3.7): keep the module-level current-units in sync with the
// model. The selector subscription fires on EVERY store write that swaps the
// units object — setModelUnitsAction, undo/redo, file open, IDB rehydration —
// so formatLength/formatArea/parseMeasurement defaults always match the model.
setCurrentUnits(useSceneStore.getState().model.units)
useSceneStore.subscribe(
  s => s.model.units,
  units => setCurrentUnits(units),
)

// Dev-only: expose the live store instance for console debugging. HMR can
// leave the app graph on timestamped module URLs, so a plain dynamic import
// from the console would otherwise get a second, disconnected store.
if (typeof window !== 'undefined' && import.meta.env.DEV) {
  ;(window as unknown as { __sceneStore?: typeof useSceneStore }).__sceneStore = useSceneStore
}

// ─── Selectors ────────────────────────────────────────────────────────────────

export const selectModel = (s: SceneState) => s.model
export const selectSelection = (s: SceneState) => s.selection
export const selectEditingPath = (s: SceneState) => s.editingPath
export const selectSelectedIds = (s: SceneState) => s.selection.ids
export const selectCanUndo = (s: SceneState) => s.historyIndex > 0
export const selectCanRedo = (s: SceneState) => s.historyIndex < s.history.length - 1
export const selectMaterials = (s: SceneState) => s.model.materials
export const selectLayers = (s: SceneState) => s.model.layers
export const selectActiveLayerId = (s: SceneState) => s.model.activeLayerId
