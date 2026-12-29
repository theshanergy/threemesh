import { create } from 'zustand'
import type { Material, SceneModel } from '@/types'
import { useSceneStore } from './sceneStore'

interface Draft {
  original: Material
  value: Material
}

// Only the viewport and palette see this draft. Saving, exporting, painting
// another face or committing an unrelated edit uses the real scene model.
export const useMaterialPreview = create<{ draft: Draft | null }>(() => ({ draft: null }))

export function beginMaterialEdit(id: string) {
  const original = useSceneStore.getState().model.materials[id]
  if (original && useMaterialPreview.getState().draft?.original !== original) {
    useMaterialPreview.setState({ draft: { original, value: original } })
  }
}

export function cancelMaterialEdit() {
  if (useMaterialPreview.getState().draft) useMaterialPreview.setState({ draft: null })
}

/** Require the same draft for async texture reads, even when an ID is reused. */
export function updateMaterialDraft(draft: Draft, updates: Partial<Omit<Material, 'id'>>) {
  if (draft !== useMaterialPreview.getState().draft) return
  useMaterialPreview.setState({ draft: { ...draft, value: { ...draft.value, ...updates } } })
}

export function commitMaterialEdit(draft: Draft) {
  if (draft !== useMaterialPreview.getState().draft) return
  const scene = useSceneStore.getState()
  const { value, original } = draft
  cancelMaterialEdit()
  if (value === original || scene.model.materials[original.id] !== original) return
  scene.updateMaterialAction(original.id, value)
  scene.pushToHistory('Edit Material')
}

export function previewMaterials(model: SceneModel, draft: Draft | null): SceneModel {
  if (!draft || draft.value === draft.original || model.materials[draft.original.id] !== draft.original) return model
  return { ...model, materials: { ...model.materials, [draft.original.id]: draft.value } }
}

// Discard stale previews on deletion, history navigation or file replacement.
// A later undo must never resurrect a canceled edit.
useSceneStore.subscribe((state, previous) => {
  if (state.documentVersion !== previous.documentVersion) return cancelMaterialEdit()
  if (state.model.materials === previous.model.materials) return
  const original = useMaterialPreview.getState().draft?.original
  if (original && state.model.materials[original.id] !== original) cancelMaterialEdit()
})
