/**
 * ModelInfo (P3.7) — model statistics and Purge Unused.
 *
 * Statistics count geometry across the ROOT soup and every component
 * definition (each definition's geometry counted once, regardless of how
 * many instances reference it); instances count root + nested.
 *
 * Purge Unused (SketchUp: Window → Model Info → Statistics → Purge Unused):
 *  - component definitions unreachable from any instance (existing GC),
 *  - materials no face references (root or definition faces),
 *  - layers no entity references (never the default or active layer).
 */

import type { SceneModel } from '@/types'
import { garbageCollectDefinitions } from './GeometryModel'
import { getDefaultLayerId } from './Layers'

export interface ModelStatistics {
	vertices: number
	edges: number
	faces: number
	instances: number
	definitions: number
	materials: number
	tags: number
	scenes: number
	annotations: number
	sectionPlanes: number
	guides: number
}

export function computeModelStatistics(model: SceneModel): ModelStatistics {
	let vertices = Object.keys(model.vertices).length
	let edges = Object.keys(model.edges).length
	let faces = Object.keys(model.faces).length
	let instances = Object.keys(model.componentInstances).length
	for (const def of Object.values(model.componentDefinitions)) {
		vertices += Object.keys(def.geometry.vertices).length
		edges += Object.keys(def.geometry.edges).length
		faces += Object.keys(def.geometry.faces).length
		instances += Object.keys(def.geometry.instances ?? {}).length
	}
	return {
		vertices,
		edges,
		faces,
		instances,
		definitions: Object.keys(model.componentDefinitions).length,
		materials: Object.keys(model.materials).length,
		tags: Object.keys(model.layers).length,
		scenes: model.scenes.length,
		annotations: Object.keys(model.annotations ?? {}).length,
		sectionPlanes: Object.keys(model.sectionPlanes ?? {}).length,
		guides: Object.keys(model.guides ?? {}).length,
	}
}

export interface PurgeResult {
	model: SceneModel
	definitions: number
	materials: number
	tags: number
}

/** Remove unused definitions, materials and tags. Returns what was purged. */
export function purgeUnused(model: SceneModel): PurgeResult {
	// 1. Definitions unreachable from any root/nested instance.
	let m = garbageCollectDefinitions(model)
	const definitions = Object.keys(model.componentDefinitions).length - Object.keys(m.componentDefinitions).length

	// 2. Materials no face references (root + definition faces).
	const usedMaterials = new Set<string>()
	for (const f of Object.values(m.faces)) if (f.materialId) usedMaterials.add(f.materialId)
	for (const def of Object.values(m.componentDefinitions)) {
		for (const f of Object.values(def.geometry.faces)) if (f.materialId) usedMaterials.add(f.materialId)
	}
	const materialEntries = Object.entries(m.materials).filter(([id]) => usedMaterials.has(id))
	const materials = Object.keys(m.materials).length - materialEntries.length
	if (materials > 0) m = { ...m, materials: Object.fromEntries(materialEntries) }

	// 3. Layers no entity references — keep the default and active layers.
	const usedLayers = new Set<string>([getDefaultLayerId(m), m.activeLayerId])
	const markGeo = (geo: { edges: SceneModel['edges']; faces: SceneModel['faces']; instances?: SceneModel['componentInstances'] }) => {
		for (const f of Object.values(geo.faces)) usedLayers.add(f.layerId)
		for (const e of Object.values(geo.edges)) usedLayers.add(e.layerId)
		for (const i of Object.values(geo.instances ?? {})) usedLayers.add(i.layerId)
	}
	markGeo({ edges: m.edges, faces: m.faces, instances: m.componentInstances })
	for (const def of Object.values(m.componentDefinitions)) markGeo(def.geometry)
	for (const a of Object.values(m.annotations ?? {})) usedLayers.add(a.layerId)
	const layerEntries = Object.entries(m.layers).filter(([id]) => usedLayers.has(id))
	const tags = Object.keys(m.layers).length - layerEntries.length
	if (tags > 0) m = { ...m, layers: Object.fromEntries(layerEntries) }

	return { model: definitions + materials + tags > 0 ? m : model, definitions, materials, tags }
}
