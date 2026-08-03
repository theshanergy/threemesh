/**
 * Visibility — Hide / Unhide (P3.4).
 *
 * SketchUp semantics: Edit → Hide sets `hidden` on the selected faces, edges
 * and component instances; hidden entities are invisible and unpickable
 * unless View → Hidden Geometry is on (P2.11 machinery renders them dashed /
 * ghosted and makes them pickable again). Unhide → All clears every hidden
 * flag in the OPEN context; Unhide → Last restores the most recent Hide.
 *
 * Pure model functions operate on the focus model (EditContext funnels map
 * them into an open definition); the store-aware wrappers below are shared
 * by the Edit menu and the context menus.
 */

import type { SceneModel } from '@/types'
import { useSceneStore } from '@/store/sceneStore'
import { withEditContext } from './EditContext'

// ─── Pure Model Operations ───────────────────────────────────────────────────

/** Filter ids to entities that carry a hidden flag (faces/edges/instances). */
export function collectHideableIds(model: SceneModel, ids: string[]): string[] {
  return ids.filter(id => model.faces[id] || model.edges[id] || model.componentInstances[id])
}

/** Set the hidden flag on the given faces/edges/instances. */
export function setEntitiesHidden(model: SceneModel, ids: string[], hidden: boolean): SceneModel {
  let changed = false
  const faces = { ...model.faces }
  const edges = { ...model.edges }
  const componentInstances = { ...model.componentInstances }
  for (const id of ids) {
    if (faces[id] && faces[id].hidden !== hidden) {
      faces[id] = { ...faces[id], hidden }
      changed = true
    } else if (edges[id] && edges[id].hidden !== hidden) {
      edges[id] = { ...edges[id], hidden }
      changed = true
    } else if (componentInstances[id] && componentInstances[id].hidden !== hidden) {
      componentInstances[id] = { ...componentInstances[id], hidden }
      changed = true
    }
  }
  return changed ? { ...model, faces, edges, componentInstances } : model
}

/** Clear the hidden flag on every face/edge/instance of the model. */
export function unhideAllEntities(model: SceneModel): SceneModel {
  const hiddenIds = [
    ...Object.values(model.faces).filter(f => f.hidden).map(f => f.id),
    ...Object.values(model.edges).filter(e => e.hidden).map(e => e.id),
    ...Object.values(model.componentInstances).filter(i => i.hidden).map(i => i.id),
  ]
  return setEntitiesHidden(model, hiddenIds, false)
}

/** True when the model contains any hidden face/edge/instance. */
export function hasHiddenEntities(model: SceneModel): boolean {
  return (
    Object.values(model.faces).some(f => f.hidden) ||
    Object.values(model.edges).some(e => e.hidden) ||
    Object.values(model.componentInstances).some(i => i.hidden)
  )
}

// ─── Store-Aware Actions (shared by Edit menu + context menus) ───────────────

/** Ids of the most recent Hide, for Edit → Unhide → Last. */
let lastHiddenIds: string[] = []

export function hasLastHidden(): boolean {
  return lastHiddenIds.length > 0
}

/**
 * Hide the current selection (faces/edges/instances). Hidden entities are
 * removed from the selection (they become unpickable). One history entry.
 */
export function hideSelection(): boolean {
  const s = useSceneStore.getState()
  let hiddenIds: string[] = []
  const next = withEditContext(s.model, s.editingPath, m => {
    hiddenIds = collectHideableIds(m, s.selection.ids)
    return setEntitiesHidden(m, hiddenIds, true)
  })
  if (next === s.model || hiddenIds.length === 0) return false
  s.applyModel(next)
  s.removeFromSelection(hiddenIds)
  s.pushToHistory('Hide')
  lastHiddenIds = hiddenIds
  return true
}

/**
 * Entity Info hidden-checkbox (P3.5): set the hidden flag on specific
 * entities WITHOUT dropping them from the selection, so the checkbox can be
 * toggled back. One history entry.
 */
export function setEntitiesHiddenWithHistory(ids: string[], hidden: boolean): boolean {
  const s = useSceneStore.getState()
  const next = withEditContext(s.model, s.editingPath, m =>
    setEntitiesHidden(m, collectHideableIds(m, ids), hidden))
  if (next === s.model) return false
  s.applyModel(next)
  s.pushToHistory(hidden ? 'Hide' : 'Unhide')
  if (hidden) lastHiddenIds = ids
  return true
}

/** Unhide every hidden entity in the open context. One history entry. */
export function unhideAll(): boolean {
  const s = useSceneStore.getState()
  const next = withEditContext(s.model, s.editingPath, m => unhideAllEntities(m))
  if (next === s.model) return false
  s.applyModel(next)
  s.pushToHistory('Unhide All')
  lastHiddenIds = []
  return true
}

/** Unhide the entities hidden by the most recent Hide. One history entry. */
export function unhideLast(): boolean {
  if (lastHiddenIds.length === 0) return false
  const s = useSceneStore.getState()
  const ids = lastHiddenIds
  const next = withEditContext(s.model, s.editingPath, m => setEntitiesHidden(m, ids, false))
  if (next === s.model) return false
  s.applyModel(next)
  s.setSelection(ids)
  s.pushToHistory('Unhide Last')
  lastHiddenIds = []
  return true
}
