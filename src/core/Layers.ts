/**
 * Layers (Tags) — P3.5/P3.6 helpers.
 *
 * Pure model functions for tag assignment, per-tag entity counts and
 * delete-with-entities (SketchUp offers "reassign to Untagged" or "delete
 * the entities" when a used tag is deleted), plus store-aware wrappers used
 * by Entity Info and the Tags panel (Visibility.ts pattern).
 *
 * Tags are GLOBAL model data — entity layerIds live on faces/edges/instances
 * in the root soup AND inside every component definition's geometry (and on
 * annotations). All functions here walk both.
 */

import type { DefinitionGeometry, SceneModel } from '@/types'
import { useSceneStore } from '@/store/sceneStore'
import { layerCounts } from './entityCounts'
import { resolveEditContext, withEditContext } from './EditContext'
import { garbageCollectDefinitions, removeLayer, removeMeshEntities } from './GeometryModel'
import { mapGeometry, mapRecords } from './mapGeometry'

// ─── Queries ─────────────────────────────────────────────────────────────────

/**
 * The model's default ("Untagged") layer: the first layer in insertion order.
 * createEmptyModel seeds Layer0 first and fileFormat preserves file order,
 * so this is stable for a given model.
 */
export function getDefaultLayerId(model: SceneModel): string {
	return Object.keys(model.layers)[0]
}

/** Count entities carrying a layer across root + all definitions + annotations. */
export function countLayerEntities(model: SceneModel, layerId: string): number {
	return layerCounts(model).get(layerId) ?? 0
}

// ─── Pure Mutations ──────────────────────────────────────────────────────────

/** Set layerId on the given faces/edges/instances (unknown ids ignored). */
export function assignLayerToEntities(model: SceneModel, ids: string[], layerId: string): SceneModel {
	if (!model.layers[layerId]) return model
	let faces = model.faces
	let edges = model.edges
	let componentInstances = model.componentInstances
	for (const id of ids) {
		if (faces[id] && faces[id].layerId !== layerId) {
			if (faces === model.faces) faces = { ...faces }
			faces[id] = { ...faces[id], layerId }
		} else if (edges[id] && edges[id].layerId !== layerId) {
			if (edges === model.edges) edges = { ...edges }
			edges[id] = { ...edges[id], layerId }
		} else if (componentInstances[id] && componentInstances[id].layerId !== layerId) {
			if (componentInstances === model.componentInstances) componentInstances = { ...componentInstances }
			componentInstances[id] = { ...componentInstances[id], layerId }
		}
	}
	if (faces === model.faces && edges === model.edges && componentInstances === model.componentInstances) return model
	return { ...model, faces, edges, componentInstances }
}

function deleteTaggedMesh(geometry: DefinitionGeometry, layerId: string): DefinitionGeometry {
	const ids = new Set<string>()
	for (const face of Object.values(geometry.faces)) if (face.layerId === layerId) ids.add(face.id)
	for (const edge of Object.values(geometry.edges)) if (edge.layerId === layerId) ids.add(edge.id)
	return ids.size ? removeMeshEntities(geometry, ids) : geometry
}

/** Remove a tag globally, either reassigning its entities to Untagged or deleting them. */
export function removeLayerWithEntities(model: SceneModel, layerId: string, mode: 'reassign' | 'delete'): SceneModel {
	const defaultId = getDefaultLayerId(model)
	if (!model.layers[layerId] || layerId === defaultId) return model

	const update = <T extends { layerId: string }>(record: T): T | null => {
		if (record.layerId !== layerId) return record
		return mode === 'delete' ? null : { ...record, layerId: defaultId }
	}
	let removedInstances = false
	let edited = mapGeometry(model, geometry => {
		const instances = geometry.instances && mapRecords(geometry.instances, update)
		if (mode === 'delete') {
			const mesh = deleteTaggedMesh(geometry, layerId)
			if (instances === geometry.instances) return mesh
			removedInstances = true
			return { ...mesh, instances }
		}
		const edges = mapRecords(geometry.edges, update)
		const faces = mapRecords(geometry.faces, update)
		if (edges === geometry.edges && faces === geometry.faces && instances === geometry.instances) return geometry
		return { ...geometry, edges, faces, instances }
	})
	// Reachability is global, so collect only after every instance table is updated.
	if (removedInstances) edited = garbageCollectDefinitions(edited)
	const annotations = mapRecords(model.annotations ?? {}, update)
	return removeLayer({ ...edited, annotations }, layerId)
}

// ─── Store-Aware Actions ─────────────────────────────────────────────────────

/** Assign a tag to the given entities in the open context. One history entry. */
export function assignTagToEntities(ids: string[], layerId: string): boolean {
	const s = useSceneStore.getState()
	const next = withEditContext(s.model, s.editingPath, (m) => assignLayerToEntities(m, ids, layerId))
	if (next === s.model || !s.applyModel(next)) return false
	s.pushToHistory('Assign Tag')
	return true
}

/** Delete a tag, reassigning or deleting its entities. One history entry. */
export function deleteTag(layerId: string, mode: 'reassign' | 'delete'): boolean {
	const s = useSceneStore.getState()
	// Tags are global — always operate on the ROOT model (the edit-context
	// funnel is for geometry; removeLayerWithEntities walks definitions itself).
	const next = removeLayerWithEntities(s.model, layerId, mode)
	if (next === s.model || !s.applyModel(next)) return false
	// A removed parent invalidates the whole selection. Otherwise retain
	// selected entities that survived the topology change in this context.
	if (mode === 'delete' && s.selection.ids.length > 0) {
		const local = resolveEditContext(next, s.editingPath)?.container
		const remaining = local ? s.selection.ids.filter(id =>
			local.faces[id] || local.edges[id] || local.vertices[id] || local.instances[id] ||
			next.annotations[id] || next.guides[id] || next.sectionPlanes[id],
		) : []
		if (remaining.length !== s.selection.ids.length) s.setSelection(remaining)
	}
	s.pushToHistory('Delete Tag')
	return true
}
