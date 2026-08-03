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
import { withEditContext } from './EditContext'
import {
	garbageCollectDefinitions,
	removeEntities,
	removeLayer,
	removeOrphanedVertices,
} from './GeometryModel'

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
	let count = 0
	const countGeo = (geo: Pick<DefinitionGeometry, 'edges' | 'faces' | 'instances'>) => {
		for (const f of Object.values(geo.faces)) if (f.layerId === layerId) count++
		for (const e of Object.values(geo.edges)) if (e.layerId === layerId) count++
		for (const i of Object.values(geo.instances ?? {})) if (i.layerId === layerId) count++
	}
	countGeo({ edges: model.edges, faces: model.faces, instances: model.componentInstances })
	for (const def of Object.values(model.componentDefinitions)) countGeo(def.geometry)
	for (const a of Object.values(model.annotations ?? {})) if (a.layerId === layerId) count++
	return count
}

// ─── Pure Mutations ──────────────────────────────────────────────────────────

/** Set layerId on the given faces/edges/instances (unknown ids ignored). */
export function assignLayerToEntities(model: SceneModel, ids: string[], layerId: string): SceneModel {
	if (!model.layers[layerId]) return model
	let changed = false
	const faces = { ...model.faces }
	const edges = { ...model.edges }
	const componentInstances = { ...model.componentInstances }
	for (const id of ids) {
		if (faces[id] && faces[id].layerId !== layerId) {
			faces[id] = { ...faces[id], layerId }
			changed = true
		} else if (edges[id] && edges[id].layerId !== layerId) {
			edges[id] = { ...edges[id], layerId }
			changed = true
		} else if (componentInstances[id] && componentInstances[id].layerId !== layerId) {
			componentInstances[id] = { ...componentInstances[id], layerId }
			changed = true
		}
	}
	return changed ? { ...model, faces, edges, componentInstances } : model
}

/** Rewrite every entity reference from one layer to another (root + defs + annotations). */
function reassignLayerReferences(model: SceneModel, fromId: string, toId: string): SceneModel {
	const remapGeo = <G extends Pick<DefinitionGeometry, 'edges' | 'faces' | 'instances'>>(geo: G): [G, boolean] => {
		let changed = false
		const faces = Object.fromEntries(
			Object.entries(geo.faces).map(([id, f]) => {
				if (f.layerId !== fromId) return [id, f]
				changed = true
				return [id, { ...f, layerId: toId }]
			}),
		)
		const edges = Object.fromEntries(
			Object.entries(geo.edges).map(([id, e]) => {
				if (e.layerId !== fromId) return [id, e]
				changed = true
				return [id, { ...e, layerId: toId }]
			}),
		)
		const instances = Object.fromEntries(
			Object.entries(geo.instances ?? {}).map(([id, i]) => {
				if (i.layerId !== fromId) return [id, i]
				changed = true
				return [id, { ...i, layerId: toId }]
			}),
		)
		return [{ ...geo, faces, edges, instances }, changed]
	}

	const [rootGeo] = remapGeo({ edges: model.edges, faces: model.faces, instances: model.componentInstances })
	const componentDefinitions = Object.fromEntries(
		Object.entries(model.componentDefinitions).map(([id, def]) => {
			const [geo, changed] = remapGeo(def.geometry)
			return [id, changed ? { ...def, geometry: { ...def.geometry, ...geo } } : def]
		}),
	)
	const annotations = Object.fromEntries(
		Object.entries(model.annotations ?? {}).map(([id, a]) => (a.layerId === fromId ? [id, { ...a, layerId: toId }] : [id, a])),
	)
	return {
		...model,
		faces: rootGeo.faces,
		edges: rootGeo.edges,
		componentInstances: rootGeo.instances,
		componentDefinitions,
		annotations,
	}
}

/** Strip a definition geometry of every entity on a layer (edges take their faces along). */
function stripLayerFromGeometry(geo: DefinitionGeometry, layerId: string): [DefinitionGeometry, boolean] {
	const removedEdges = new Set(Object.values(geo.edges).filter((e) => e.layerId === layerId).map((e) => e.id))
	const edgeBetween = (a: string, b: string): boolean => {
		for (const e of Object.values(geo.edges)) {
			if (removedEdges.has(e.id) && ((e.v1 === a && e.v2 === b) || (e.v1 === b && e.v2 === a))) return true
		}
		return false
	}
	let changed = false
	const faces = Object.fromEntries(
		Object.entries(geo.faces).filter(([, f]) => {
			if (f.layerId === layerId) {
				changed = true
				return false
			}
			for (let i = 0; i < f.vertices.length; i++) {
				if (edgeBetween(f.vertices[i], f.vertices[(i + 1) % f.vertices.length])) {
					changed = true
					return false
				}
			}
			return true
		}),
	)
	const edges = Object.fromEntries(Object.entries(geo.edges).filter(([id]) => !removedEdges.has(id)))
	if (removedEdges.size > 0) changed = true
	const instances = Object.fromEntries(
		Object.entries(geo.instances ?? {}).filter(([, i]) => {
			if (i.layerId === layerId) {
				changed = true
				return false
			}
			return true
		}),
	)
	if (!changed) return [geo, false]
	// Orphan-vertex cleanup (same rule as removeOrphanedVertices).
	const referenced = new Set<string>()
	for (const e of Object.values(edges)) {
		referenced.add(e.v1)
		referenced.add(e.v2)
	}
	for (const f of Object.values(faces)) for (const vid of f.vertices) referenced.add(vid)
	const vertices = Object.fromEntries(Object.entries(geo.vertices).filter(([id]) => referenced.has(id)))
	return [{ ...geo, vertices, edges, faces, instances }, true]
}

/**
 * Delete a layer. `mode` decides what happens to entities still on it:
 * 'reassign' moves them to the default layer, 'delete' removes them
 * (root soup, definition geometry, nested instances and annotations).
 * The default layer itself cannot be deleted.
 */
export function removeLayerWithEntities(model: SceneModel, layerId: string, mode: 'reassign' | 'delete'): SceneModel {
	if (!model.layers[layerId] || Object.keys(model.layers).length <= 1) return model
	const defaultId = getDefaultLayerId(model)
	if (layerId === defaultId) return model

	let m = model
	if (mode === 'reassign') {
		m = reassignLayerReferences(m, layerId, defaultId)
	} else {
		// Root entities + annotations on the layer — removeEntities handles
		// dependent faces, orphaned vertices and definition GC in one pass.
		const rootIds = [
			...Object.values(m.faces).filter((f) => f.layerId === layerId).map((f) => f.id),
			...Object.values(m.edges).filter((e) => e.layerId === layerId).map((e) => e.id),
			...Object.values(m.componentInstances).filter((i) => i.layerId === layerId).map((i) => i.id),
			...Object.values(m.annotations ?? {}).filter((a) => a.layerId === layerId).map((a) => a.id),
		]
		if (rootIds.length > 0) m = removeEntities(m, rootIds)
		// Definition-local geometry on the layer.
		let defsChanged = false
		const componentDefinitions = Object.fromEntries(
			Object.entries(m.componentDefinitions).map(([id, def]) => {
				const [geo, changed] = stripLayerFromGeometry(def.geometry, layerId)
				if (!changed) return [id, def]
				defsChanged = true
				return [id, { ...def, geometry: geo }]
			}),
		)
		if (defsChanged) {
			m = garbageCollectDefinitions({ ...m, componentDefinitions })
		}
		m = removeOrphanedVertices(m)
	}
	return removeLayer(m, layerId)
}

// ─── Store-Aware Actions ─────────────────────────────────────────────────────

/** Assign a tag to the given entities in the open context. One history entry. */
export function assignTagToEntities(ids: string[], layerId: string): boolean {
	const s = useSceneStore.getState()
	const next = withEditContext(s.model, s.editingPath, (m) => assignLayerToEntities(m, ids, layerId))
	if (next === s.model) return false
	s.applyModel(next)
	s.pushToHistory('Assign Tag')
	return true
}

/** Delete a tag, reassigning or deleting its entities. One history entry. */
export function deleteTag(layerId: string, mode: 'reassign' | 'delete'): boolean {
	const s = useSceneStore.getState()
	// Tags are global — always operate on the ROOT model (the edit-context
	// funnel is for geometry; removeLayerWithEntities walks definitions itself).
	const next = removeLayerWithEntities(s.model, layerId, mode)
	if (next === s.model) return false
	s.applyModel(next)
	// Deleted entities may still be selected — drop stale ids.
	if (mode === 'delete' && s.selection.ids.length > 0) s.setSelection([])
	s.pushToHistory('Delete Tag')
	return true
}
