/**
 * Components (P3.9) — Components panel actions: place a new instance of a
 * definition, delete a definition (with all its instances), select a
 * definition's instances.
 *
 * Design decisions:
 * - Placement uses the P3.3 paste pattern: the new instance lands at the
 *   definition origin (identity transform), is selected, and the Move tool
 *   activates so it can be repositioned immediately — SketchUp Web's
 *   ghost-attached-to-cursor placement is deferred (MoveTool's machinery
 *   expects a live mousedown).
 * - Placement respects the open component. Graph validation rejects cycles
 *   before the model, selection or history can change. Delete and select-all
 *   operate at the root.
 */

import type { SceneModel, ComponentDefinition, ComponentInstance } from '@/types'
import { genId } from '@/utils/id'
import { useSceneStore } from '@/store/sceneStore'
import { getToolManager } from '@/utils/globals'
import { insertInstance } from './EditContext'
import { IDENTITY_MAT4 } from './GroupOperations'

/** Root-level instance ids referencing a definition. */
export function rootInstanceIdsOf(model: SceneModel, definitionId: string): string[] {
	return Object.values(model.componentInstances)
		.filter((i) => i.definitionId === definitionId)
		.map((i) => i.id)
}

/**
 * Place a new instance of a definition at the origin (identity transform),
 * select it and hand it to the Move tool (see header). One history entry.
 */
export function placeDefinitionInstance(definitionId: string): string | null {
	const st = useSceneStore.getState()
	if (!st.model.componentDefinitions[definitionId]) return null
	const model = st.model
	const instId = genId()
	const instance: ComponentInstance = {
		id: instId,
		definitionId,
		name: '',
		transform: [...IDENTITY_MAT4],
		layerId: model.activeLayerId,
		hidden: false,
		locked: false,
	}
	if (!st.applyModel(insertInstance(model, st.editingPath, instance))) return null
	st.setSelection([instId])
	st.pushToHistory('Place Component')
	getToolManager()?.setActiveTool('move')
	return instId
}

/**
 * Delete a definition and EVERY instance referencing it (root + nested in
 * other definitions). Deliberately does NOT garbage-collect other
 * definitions — a zero-instance definition stays browsable in the panel
 * until Purge Unused. One history entry.
 */
export function deleteDefinitionWithInstances(definitionId: string): boolean {
	const s = useSceneStore.getState()
	if (!s.model.componentDefinitions[definitionId]) return false
	// The open path may traverse an instance about to disappear.
	if (s.editingPath.length > 0) s.setEditingPathAction([])

	const st = useSceneStore.getState()
	const model = st.model

	const componentInstances = Object.fromEntries(
		Object.entries(model.componentInstances).filter(([, inst]) => inst.definitionId !== definitionId),
	)
	const componentDefinitions: Record<string, ComponentDefinition> = {}
	for (const [id, def] of Object.entries(model.componentDefinitions)) {
		if (id === definitionId) continue
		const nested = def.geometry.instances ?? {}
		const filtered = Object.fromEntries(Object.entries(nested).filter(([, inst]) => inst.definitionId !== definitionId))
		componentDefinitions[id] =
			Object.keys(filtered).length !== Object.keys(nested).length
				? { ...def, geometry: { ...def.geometry, instances: filtered } }
				: def
	}

	st.clearSelection()
	st.applyModel({ ...model, componentInstances, componentDefinitions })
	st.pushToHistory('Delete Component')
	return true
}

/** Select every root-level instance of a definition (closes an open context first). */
export function selectDefinitionInstances(definitionId: string): number {
	const s = useSceneStore.getState()
	if (s.editingPath.length > 0) s.setEditingPathAction([])
	const st = useSceneStore.getState()
	const ids = rootInstanceIdsOf(st.model, definitionId)
	st.setSelection(ids)
	return ids.length
}
