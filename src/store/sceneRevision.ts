import { useSceneStore, type SceneState } from './sceneStore'

/**
 * Check immediately after awaiting a dialog, import or calculation. A model
 * comparison catches previews and typed replacements. The revision also
 * catches undo/redo or a reload that returned to the same immutable root.
 * Selection changes alone do not invalidate a pending edit.
 */
export function isSceneCurrent(start: Pick<SceneState, 'model' | 'historyRevision' | 'editingPath'>): boolean {
  const current = useSceneStore.getState()
  return current.model === start.model && current.historyRevision === start.historyRevision &&
    current.editingPath === start.editingPath
}
