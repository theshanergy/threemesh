import { afterAll, beforeAll, expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel } from '@/core/GeometryModel'
import { duplicateInstance, makeGroup, translateInstances } from '@/core/GroupOperations'
import { pushPullFace } from '@/core/Operations'
import { runSolidTool } from '@/core/SolidTools'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'

const scene = useSceneStore.getState

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const unsubscribe = useSceneStore.persist.onFinishHydration(() => { unsubscribe(); resolve() })
    })
  }
})

afterAll(async () => { await sceneStorage.removeItem('threemesh-scene') })

function selectTwoBoxes() {
  const profile = commitLoop(createEmptyModel(), [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]])
  const box = pushPullFace(profile.model, profile.loopFaceId!, 10).model
  const first = makeGroup(box, Object.keys(box.faces))!
  const second = duplicateInstance(first.model, first.instanceId)!
  const model = translateInstances(second.model, [second.instanceId], [5, 0, 0])
  scene().loadModel(model)
  scene().setSelection([first.instanceId, second.instanceId])
  return first.instanceId
}

test('a pending solid operation leaves a new document and its undo history intact', async () => {
  selectTwoBoxes()
  const operation = runSolidTool('union')
  scene().resetModel()
  const replacement = scene()
  await operation
  expect(scene().model).toBe(replacement.model)
  expect(scene().selection).toBe(replacement.selection)
  expect(scene().history).toBe(replacement.history)
})

test('a pending solid operation is discarded when the editing context changes', async () => {
  const first = selectTwoBoxes()
  const operation = runSolidTool('union')
  scene().openEditContext(first)
  const opened = scene()
  await operation
  expect(scene().model).toBe(opened.model)
  expect(scene().editingPath).toEqual([first])
  expect(scene().history).toBe(opened.history)
})

test('an uninterrupted union produces one undoable edit', async () => {
  selectTwoBoxes()
  const model = scene().model
  await runSolidTool('union')
  expect(scene().selection.ids).toEqual(Object.keys(scene().model.componentInstances))
  expect(scene().selection.ids).toHaveLength(1)
  expect(scene().history).toHaveLength(2)
  scene().undo()
  expect(scene().model).toBe(model)
})
