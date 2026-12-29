import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { definitionCounts, layerCounts } from '@/core/entityCounts'
import { addLayer, createEmptyModel } from '@/core/GeometryModel'
import { makeGroup } from '@/core/GroupOperations'
import { assignLayerToEntities } from '@/core/Layers'

test('inspector counts include root records, nested references and hidden annotations exactly once', () => {
  const [seed, extra] = addLayer(createEmptyModel(), 'Detail')
  const sketch = commitLoop(seed, [[0,0,0], [1,0,0], [1,0,1]]).model
  const child = makeGroup(sketch, Object.keys(sketch.faces))!
  const tagged = assignLayerToEntities(child.model, [child.instanceId], extra)
  const outer = makeGroup(tagged, [child.instanceId], { isGroup: false })!
  const root = commitLoop(outer.model, [[5,0,0], [6,0,0], [6,0,1]]).model
  const model = {
    ...root,
    componentInstances: {
      ...root.componentInstances,
      another: { ...root.componentInstances[outer.instanceId], id: 'another' },
    },
  }
  model.annotations.note = {
    id: 'note', kind: 'text', anchor: [0,0,0], leader: false,
    screenOffset: [0,0], text: 'Detail', layerId: extra, hidden: true,
  }
  const definitions = definitionCounts(model)
  expect(definitions.get(outer.definitionId)).toBe(2)
  expect(definitions.get(child.definitionId)).toBe(1)
  const counts = layerCounts(model)
  expect(counts.get(model.activeLayerId)).toBe(10) // two triangles (face + three edges) and both outer instances
  expect(counts.get(extra)).toBe(2)
  const changed = assignLayerToEntities(model, ['another'], extra)
  expect(layerCounts(changed).get(extra)).toBe(3)
  expect(counts.get(extra)).toBe(2)
})
