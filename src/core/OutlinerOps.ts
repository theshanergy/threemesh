/**
 * OutlinerOps (P3.11) — per-row visibility/lock updates and drag-to-reparent
 * for the Outliner tree.
 *
 * NOTES / ANNOTATED DECISIONS:
 *  - instance.locked is a PER-OBJECT lock (SketchUp semantics) — distinct
 *    from the P3.4 per-tag layer lock, but enforced through the same guards
 *    (InferenceEngine.isEntitySelectable + raycastModelAll), so a locked
 *    instance is unselectable, unerasable and unmovable.
 *  - Updating or reparenting a NESTED instance edits its containing
 *    DEFINITION, so the change appears in every instance of that definition
 *    (exactly like editing inside a component in SketchUp).
 *  - Reparenting always operates on the ROOT model (the Outliner shows the
 *    whole tree regardless of the open edit context); callers should close /
 *    revalidate the edit context via applyModel. Root-level semantics only —
 *    per-context reparent UI is out of scope this pass.
 */

import * as THREE from 'three'
import type { SceneModel, ComponentInstance, ComponentDefinition } from '@/types'
import { useSceneStore } from '@/store/sceneStore'

// ─── Instance lookup / structural update by id (root or nested) ─────────────

/** Find an instance record anywhere (root soup or nested in a definition). */
export function findInstanceAnywhere(
	model: SceneModel,
	instanceId: string,
): { instance: ComponentInstance; parentDefinitionId: string | null } | null {
	const root = model.componentInstances[instanceId]
	if (root) return { instance: root, parentDefinitionId: null }
	for (const def of Object.values(model.componentDefinitions)) {
		const inst = def.geometry.instances?.[instanceId]
		if (inst) return { instance: inst, parentDefinitionId: def.id }
	}
	return null
}

/** Immutably merge updates into an instance wherever it lives. */
export function updateInstanceAnywhere(
	model: SceneModel,
	instanceId: string,
	updates: Partial<Pick<ComponentInstance, 'hidden' | 'locked' | 'name'>>,
): SceneModel {
	const found = findInstanceAnywhere(model, instanceId)
	if (!found) return model
	const next = { ...found.instance, ...updates }
	if (found.parentDefinitionId === null) {
		return {
			...model,
			componentInstances: { ...model.componentInstances, [instanceId]: next },
		}
	}
	const def = model.componentDefinitions[found.parentDefinitionId]
	return {
		...model,
		componentDefinitions: {
			...model.componentDefinitions,
			[def.id]: {
				...def,
				geometry: { ...def.geometry, instances: { ...def.geometry.instances, [instanceId]: next } },
			},
		},
	}
}

// ─── Store-aware wrappers (Outliner eye / lock buttons) ──────────────────────

/** Toggle instance.hidden with ONE history entry. Hiding drops it from the selection. */
export function setInstanceHiddenWithHistory(instanceId: string, hidden: boolean): boolean {
	const s = useSceneStore.getState()
	const next = updateInstanceAnywhere(s.model, instanceId, { hidden })
	if (next === s.model) return false
	s.applyModel(next)
	if (hidden) s.removeFromSelection([instanceId])
	s.pushToHistory(hidden ? 'Hide' : 'Unhide')
	return true
}

/** Toggle instance.locked with ONE history entry. Locking drops it from the selection. */
export function setInstanceLockedWithHistory(instanceId: string, locked: boolean): boolean {
	const s = useSceneStore.getState()
	const next = updateInstanceAnywhere(s.model, instanceId, { locked })
	if (next === s.model) return false
	s.applyModel(next)
	if (locked) s.removeFromSelection([instanceId])
	s.pushToHistory(locked ? 'Lock' : 'Unlock')
	return true
}

// ─── Reparent (drag & drop) ──────────────────────────────────────────────────

/** Resolve the instance records along an outliner path (root downward). */
function getPathRecords(model: SceneModel, path: string[]): ComponentInstance[] | null {
	const records: ComponentInstance[] = []
	let container: Record<string, ComponentInstance> | undefined = model.componentInstances
	for (const id of path) {
		const inst: ComponentInstance | undefined = container?.[id]
		if (!inst) return null
		records.push(inst)
		container = model.componentDefinitions[inst.definitionId]?.geometry.instances
	}
	return records
}

/** Composed world matrix of the instance at the END of a path. */
function pathWorldMatrix(records: ComponentInstance[]): THREE.Matrix4 {
	const m = new THREE.Matrix4()
	for (const r of records) m.multiply(new THREE.Matrix4().fromArray(r.transform))
	return m
}

/** All definition ids reachable from (and including) a definition. */
function collectReachableDefinitionIds(model: SceneModel, definitionId: string): Set<string> {
	const seen = new Set<string>()
	const walk = (defId: string): void => {
		if (seen.has(defId)) return
		seen.add(defId)
		const def = model.componentDefinitions[defId]
		if (!def) return
		for (const child of Object.values(def.geometry.instances ?? {})) {
			walk(child.definitionId)
		}
	}
	walk(definitionId)
	return seen
}

export interface ReparentResult {
	model: SceneModel
	/** Human-readable refusal reason (model unchanged) — null on success. */
	error: string | null
}

/**
 * Move the instance at `sourcePath` into the definition of the instance at
 * `targetPath` (null = un-nest to the root). The instance's WORLD transform
 * is preserved: newLocal = inverse(newParentWorld) × sourceWorld. Cycles are
 * refused (a definition can never end up containing itself).
 */
export function reparentInstance(model: SceneModel, sourcePath: string[], targetPath: string[] | null): ReparentResult {
	const refuse = (error: string): ReparentResult => ({ model, error })
	if (sourcePath.length === 0) return refuse('Nothing to move.')

	const sourceRecords = getPathRecords(model, sourcePath)
	if (!sourceRecords) return refuse('The dragged item no longer exists.')
	const source = sourceRecords[sourceRecords.length - 1]

	// Target container: root, or the target instance's definition.
	let targetDef: ComponentDefinition | null = null
	let newParentWorld = new THREE.Matrix4()
	if (targetPath && targetPath.length > 0) {
		const targetRecords = getPathRecords(model, targetPath)
		if (!targetRecords) return refuse('The drop target no longer exists.')
		const target = targetRecords[targetRecords.length - 1]
		if (target.id === source.id) return refuse('Cannot drop an item onto itself.')
		targetDef = model.componentDefinitions[target.definitionId] ?? null
		if (!targetDef) return refuse('The drop target has no definition.')
		// Cycle guard: nesting an instance of D_s into D_t is a cycle when D_t
		// is reachable FROM D_s (including D_t === D_s) — D_t would then
		// (indirectly) contain itself.
		if (collectReachableDefinitionIds(model, source.definitionId).has(targetDef.id)) {
			return refuse('Cannot nest a group/component inside itself.')
		}
		newParentWorld = pathWorldMatrix(targetRecords)
		if (!newParentWorld.determinant()) return refuse('Cannot place an instance in a component with zero scale.')
	}

	// No-op guard: already in that container (silent — model returned unchanged).
	const currentParentDefId =
		sourcePath.length === 1 ? null : sourceRecords[sourceRecords.length - 2].definitionId
	if ((targetDef?.id ?? null) === currentParentDefId) return { model, error: null }

	// World transform preservation.
	const sourceWorld = pathWorldMatrix(sourceRecords)
	const newLocal = newParentWorld.clone().invert().multiply(sourceWorld)
	const moved: ComponentInstance = { ...source, transform: newLocal.toArray() }

	// Remove from the old container.
	let next: SceneModel = model
	if (sourcePath.length === 1) {
		const { [source.id]: _removed, ...remaining } = model.componentInstances
		next = { ...model, componentInstances: remaining }
	} else {
		const parentDef = model.componentDefinitions[currentParentDefId as string]
		if (!parentDef) return refuse('The dragged item no longer exists.')
		const { [source.id]: _removed, ...remaining } = parentDef.geometry.instances ?? {}
		next = {
			...model,
			componentDefinitions: {
				...model.componentDefinitions,
				[parentDef.id]: { ...parentDef, geometry: { ...parentDef.geometry, instances: remaining } },
			},
		}
	}

	// Insert into the new container (re-read the def from `next` — the removal
	// above may have rewritten it when source and target share a definition).
	if (targetDef) {
		const def = next.componentDefinitions[targetDef.id]
		next = {
			...next,
			componentDefinitions: {
				...next.componentDefinitions,
				[def.id]: {
					...def,
					geometry: { ...def.geometry, instances: { ...(def.geometry.instances ?? {}), [moved.id]: moved } },
				},
			},
		}
	} else {
		next = { ...next, componentInstances: { ...next.componentInstances, [moved.id]: moved } }
	}

	return { model: next, error: null }
}
