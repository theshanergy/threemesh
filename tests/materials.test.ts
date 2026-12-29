import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { deserializeModel, serializeModel } from '@/core/fileFormat'
import { createEmptyModel, removeMaterial } from '@/core/GeometryModel'
import { makeGroup } from '@/core/GroupOperations'

test('deleting a material clears root and nested faces without changing other definitions', () => {
  const sketch = commitLoop(createEmptyModel(), [[0,0,0], [1,0,0], [1,0,1]]).model
  Object.values(sketch.faces)[0].materialId = 'color-blue'
  const child = makeGroup(sketch, Object.keys(sketch.faces), { isGroup: false })!
  const parent = makeGroup(child.model, [child.instanceId])!
  const root = commitLoop(parent.model, [[3,0,0], [4,0,0], [4,0,1]]).model
  Object.values(root.faces)[0].materialId = 'color-blue'
  const nested = (model: typeof root) => Object.values(model.componentDefinitions[child.definitionId].geometry.faces)[0]
  const edited = removeMaterial(root, 'color-blue')
  expect(edited.materials['color-blue']).toBeUndefined()
  expect(Object.values(edited.faces)[0].materialId).toBeNull()
  expect(nested(edited).materialId).toBeNull()
  expect(nested(deserializeModel(serializeModel(edited, 'Material')).model).materialId).toBeNull()
  expect(edited.componentDefinitions[parent.definitionId]).toBe(root.componentDefinitions[parent.definitionId])
  expect(nested(root).materialId).toBe('color-blue')
  expect(removeMaterial(edited, 'color-blue')).toBe(edited)
  const unused = removeMaterial(root, 'color-red')
  expect(unused.componentDefinitions).toBe(root.componentDefinitions)
  expect(unused.faces).toBe(root.faces)
})
