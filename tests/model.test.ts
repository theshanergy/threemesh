import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel } from '@/core/GeometryModel'
import { deserializeModel, serializeModel } from '@/core/fileFormat'
import { getFaceArea } from '@/core/FaceGeometry'
import { getFocusModel } from '@/core/EditContext'
import { makeGroup } from '@/core/GroupOperations'
import { pushPullFace } from '@/core/Operations'

test('a subdivided sketch survives extrusion, grouping and native round trips', () => {
  const sketch = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,0,10], [0,0,10]]).model
  const model = commitLoop(sketch, [[2,0,2], [4,0,2], [4,0,4], [2,0,4]]).model
  const host = Object.values(model.faces).find(f => f.holes?.length)!
  expect(getFaceArea(model, host)).toBeCloseTo(96)
  const island = Object.values(model.faces).find(f => f !== host)!
  const solid = pushPullFace(model, island.id, 3).model
  const group = makeGroup(solid, Object.keys(solid.faces))!
  const opened = deserializeModel(serializeModel(group.model, 'Block'))
  expect(opened.name).toBe('Block')
  const focus = getFocusModel(opened.model, [group.instanceId])
  expect(Object.values(focus.faces)).toHaveLength(7)
  expect(Object.values(focus.faces).map(f => getFaceArea(focus, f)).sort((a, b) => a - b))
    .toEqual([4, 4, 6, 6, 6, 6, 96])
})
