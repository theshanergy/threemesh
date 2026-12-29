import type { DefinitionGeometry, SceneModel } from '@/types'

/** Apply a global change once per stored mesh, including shared and unplaced definitions. */
export function mapGeometry(
  model: SceneModel,
  update: (geometry: DefinitionGeometry) => DefinitionGeometry,
): SceneModel {
  const root = {
    vertices: model.vertices, edges: model.edges, faces: model.faces, instances: model.componentInstances,
  }
  const updated = update(root)
  let componentDefinitions = model.componentDefinitions
  for (const def of Object.values(model.componentDefinitions)) {
    const geometry = update(def.geometry)
    if (geometry === def.geometry) continue
    if (componentDefinitions === model.componentDefinitions) componentDefinitions = { ...componentDefinitions }
    componentDefinitions[def.id] = { ...def, geometry }
  }
  if (updated === root && componentDefinitions === model.componentDefinitions) return model
  return {
    ...model,
    vertices: updated.vertices,
    edges: updated.edges,
    faces: updated.faces,
    componentInstances: updated.instances ?? {},
    componentDefinitions,
  }
}

/** Keep identity-based indexes valid for unchanged dictionaries and records. */
export function mapRecords<T extends { id: string }>(
  records: Record<string, T>,
  update: (record: T) => T | null,
): Record<string, T> {
  let result = records
  const values = Object.values(records)
  for (let i = 0; i < values.length; i++) {
    const record = values[i]
    const next = update(record)
    if (result === records) {
      if (next === record) continue
      // Copy the unchanged prefix once. Large deletions need no full clone.
      result = {}
      for (let j = 0; j < i; j++) result[values[j].id] = values[j]
    }
    if (next) result[record.id] = next
  }
  return result
}
