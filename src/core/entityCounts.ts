import type { ComponentInstance, SceneModel } from '@/types'

type Instances = Pick<SceneModel, 'componentDefinitions' | 'componentInstances'>
type Tagged = Instances & Pick<SceneModel, 'faces' | 'edges' | 'annotations'>

/** Count stored references once, including those nested inside shared definitions. */
export function definitionCounts(model: Instances): ReadonlyMap<string, number> {
	const counts = new Map<string, number>()
	const tally = (instances?: Record<string, ComponentInstance>) => {
		if (!instances) return
		for (const { definitionId } of Object.values(instances)) {
			counts.set(definitionId, (counts.get(definitionId) ?? 0) + 1)
		}
	}
	tally(model.componentInstances)
	for (const def of Object.values(model.componentDefinitions)) tally(def.geometry.instances)
	return counts
}

/** Tags are global. Hidden entities and unplaced definitions still own their tags. */
export function layerCounts(model: Tagged): ReadonlyMap<string, number> {
	const counts = new Map<string, number>()
	const tally = (entities?: Record<string, { layerId: string }>) => {
		if (!entities) return
		for (const { layerId } of Object.values(entities)) {
			counts.set(layerId, (counts.get(layerId) ?? 0) + 1)
		}
	}
	tally(model.faces)
	tally(model.edges)
	tally(model.componentInstances)
	tally(model.annotations)
	for (const { geometry } of Object.values(model.componentDefinitions)) {
		tally(geometry.faces)
		tally(geometry.edges)
		tally(geometry.instances)
	}
	return counts
}
