import { create } from 'zustand'
import { subscribeWithSelector, persist } from 'zustand/middleware'
import type { SceneModel, Selection, HistoryEntry, Vec3, Layer, Material } from '@/types'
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
  cloneModel,
} from '@/core/GeometryModel'
import { runFaceDetection } from '@/core/FaceDetection'
import { moveSelection, rotateSelection, scaleSelection, pushPullFace } from '@/core/Operations'

const MAX_HISTORY = 100

// ─── Store Shape ─────────────────────────────────────────────────────────────

export interface SceneState {
  model: SceneModel
  selection: Selection
  history: HistoryEntry[]
  historyIndex: number

  // Version counter — increment whenever model changes so subscribers re-render
  modelVersion: number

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

  // Actions — Materials
  addMaterialAction(mat: Omit<Material, 'id'>): string
  updateMaterialAction(id: string, updates: Partial<Material>): void
  removeMaterialAction(id: string): void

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
    subscribeWithSelector((set, get) => ({
    model: createEmptyModel(),
    selection: { ids: [], mode: 'entity' },
    history: [],
    historyIndex: -1,
    modelVersion: 0,

    // ── Model Actions ──

    addVertexAction(x, y, z) {
      const state = get()
      const [newModel, id] = addVertex(state.model, x, y, z)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    addEdgeAction(v1, v2, opts) {
      const state = get()
      const [newModel, id] = addEdge(state.model, v1, v2, opts)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    addFaceAction(vertexIds, opts) {
      const state = get()
      const [newModel, id] = addFace(state.model, vertexIds, opts)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
      return id
    },

    addEdgeWithVertices(p1, p2, opts = {}) {
      const state = get()
      let m = state.model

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

      set({ model: m, modelVersion: state.modelVersion + 1 })
      return { v1: v1id, v2: v2id, edgeId, model: m }
    },

    removeFaceAction(id) {
      const state = get()
      set({ model: removeFace(state.model, id), modelVersion: state.modelVersion + 1 })
    },

    removeEdgeAction(id) {
      const state = get()
      set({ model: removeEdge(state.model, id), modelVersion: state.modelVersion + 1 })
    },

    removeVertexAction(id) {
      const state = get()
      set({ model: removeVertex(state.model, id), modelVersion: state.modelVersion + 1 })
    },

    removeEntitiesAction(ids) {
      const state = get()
      set({
        model: removeEntities(state.model, ids),
        selection: { ...state.selection, ids: state.selection.ids.filter(id => !ids.includes(id)) },
        modelVersion: state.modelVersion + 1,
      })
    },

    moveVerticesAction(moves) {
      const state = get()
      set({ model: moveVertices(state.model, moves), modelVersion: state.modelVersion + 1 })
    },

    pushPullFaceAction(faceId, distance) {
      const state = get()
      const result = pushPullFace(state.model, faceId, distance)
      set({ model: result.model, modelVersion: state.modelVersion + 1 })
      return result.newFaceId
    },

    moveSelectionAction(delta) {
      const state = get()
      const newModel = moveSelection(state.model, state.selection.ids, delta)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    rotateSelectionAction(center, axis, angle) {
      const state = get()
      const newModel = rotateSelection(state.model, state.selection.ids, center, axis, angle)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    scaleSelectionAction(center, sx, sy, sz) {
      const state = get()
      const newModel = scaleSelection(state.model, state.selection.ids, center, sx, sy, sz)
      set({ model: newModel, modelVersion: state.modelVersion + 1 })
    },

    setFaceMaterialAction(faceId, materialId) {
      const state = get()
      set({ model: setFaceMaterial(state.model, faceId, materialId), modelVersion: state.modelVersion + 1 })
    },

    reverseFacesAction(faceIds) {
      const state = get()
      let model = state.model
      for (const id of faceIds) {
        model = reverseFace(model, id)
      }
      set({ model, modelVersion: state.modelVersion + 1 })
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
      set(state => ({ selection: { ...state.selection, ids } }))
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

    pushToHistory(description) {
      const state = get()
      const entry: HistoryEntry = {
        description,
        model: cloneModel(state.model),
        selection: { ...state.selection },
      }

      const newHistory = state.history.slice(0, state.historyIndex + 1)
      newHistory.push(entry)

      if (newHistory.length > MAX_HISTORY) newHistory.shift()

      set({ history: newHistory, historyIndex: newHistory.length - 1 })
    },

    undo() {
      const state = get()
      if (state.historyIndex <= 0) return

      const newIndex = state.historyIndex - 1
      const entry = state.history[newIndex]
      set({
        model: cloneModel(entry.model),
        selection: { ...entry.selection },
        historyIndex: newIndex,
        modelVersion: state.modelVersion + 1,
      })
    },

    redo() {
      const state = get()
      if (state.historyIndex >= state.history.length - 1) return

      const newIndex = state.historyIndex + 1
      const entry = state.history[newIndex]
      set({
        model: cloneModel(entry.model),
        selection: { ...entry.selection },
        historyIndex: newIndex,
        modelVersion: state.modelVersion + 1,
      })
    },

    loadModel(model) {
      set({ model, selection: { ids: [], mode: 'entity' }, history: [], historyIndex: -1, modelVersion: 0 })
    },

    applyModel(model) {
      const state = get()
      set({ model, modelVersion: state.modelVersion + 1 })
    },

    resetModel() {
      set({ model: createEmptyModel(), selection: { ids: [], mode: 'entity' }, history: [], historyIndex: -1, modelVersion: 0 })
    },
  })),
  {
    name: 'threemesh-scene',
    partialize: (state) => ({
      model: state.model,
      history: state.history,
      historyIndex: state.historyIndex,
    }),
    onRehydrateStorage: () => (state) => {
      if (state) state.modelVersion = 1
    },
  },
  ),
)

// ─── Selectors ────────────────────────────────────────────────────────────────

export const selectModel = (s: SceneState) => s.model
export const selectSelection = (s: SceneState) => s.selection
export const selectSelectedIds = (s: SceneState) => s.selection.ids
export const selectCanUndo = (s: SceneState) => s.historyIndex > 0
export const selectCanRedo = (s: SceneState) => s.historyIndex < s.history.length - 1
export const selectMaterials = (s: SceneState) => s.model.materials
export const selectLayers = (s: SceneState) => s.model.layers
export const selectActiveLayerId = (s: SceneState) => s.model.activeLayerId
