import { afterAll, beforeAll, expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel } from '@/core/GeometryModel'
import { makeGroup } from '@/core/GroupOperations'
import { pushPullFace } from '@/core/Operations'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import { SnapshotBasedTool } from '@/tools/SnapshotBasedTool'
import type { SceneModel } from '@/types'

const scene = useSceneStore.getState

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

function sketch() {
  return freeze(commitLoop(createEmptyModel(), [[0, 0, 0], [8, 0, 0], [8, 0, 5], [0, 0, 5]]).model)
}

class PreviewTool extends SnapshotBasedTool {
  readonly id = 'pushpull'
  readonly name = 'Preview'
  readonly cursor = 'default'
  readonly statusText = ''
  start() { this.saveSnapshot() }
  preview(change: (model: SceneModel) => SceneModel) { this.previewFromSnapshot(change) }
  cancel() { this.restoreSnapshot() }
}

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const unsubscribe = useSceneStore.persist.onFinishHydration(() => { unsubscribe(); resolve() })
    })
  }
})

afterAll(async () => { await sceneStorage.removeItem('threemesh-scene') })

test('commits, undo and redo retain immutable roots and isolate caller-owned selection lists', () => {
  const model = sketch()
  const ids = Object.keys(model.faces)
  scene().loadModel(model)
  expect(scene().history[0].model).toBe(model)
  scene().setSelection(ids)
  const cap = scene().pushPullFaceAction(ids[0], 2)
  const extruded = freeze(scene().model)
  scene().pushToHistory('Extrude')
  expect(scene().history[1].model).toBe(extruded)
  expect(extruded.materials).toBe(model.materials)
  const originalSelection = [...ids]
  ids.length = 0
  scene().setFaceMaterialAction(cap, 'color-blue')
  scene().pushToHistory('Paint')
  const painted = scene().model
  expect(painted.vertices).toBe(extruded.vertices)
  expect(painted.faces[cap].materialId).toBe('color-blue')
  scene().undo()
  expect(scene().model).toBe(extruded)
  expect(scene().model.faces[cap].materialId).toBeNull()
  expect(scene().selection.ids).toEqual(originalSelection)
  scene().undo()
  expect(scene().model).toBe(model)
  scene().redo()
  scene().redo()
  expect(scene().model).toBe(painted)
  scene().undo()
  scene().setFaceMaterialAction(cap, 'color-red')
  scene().pushToHistory('Paint red')
  scene().redo()
  expect(scene().model.faces[cap].materialId).toBe('color-red')
})

test('history keeps edits in nested definitions while clearing out-of-context selections', () => {
  const model = sketch()
  const group = makeGroup(model, Object.keys(model.faces))!
  const nested = makeGroup(group.model, [group.instanceId])!
  scene().loadModel(freeze(nested.model))
  scene().openEditContext(nested.instanceId)
  const outer = scene().model.componentDefinitions[scene().model.componentInstances[nested.instanceId].definitionId]
  scene().openEditContext(Object.keys(outer.geometry.instances!)[0])
  expect(scene().editingPath).toHaveLength(2)
  const id = scene().addVertexAction(12, 13, 14)
  scene().setSelection([id])
  scene().pushToHistory('Add in nested group')
  const edited = freeze(scene().model)
  expect(edited.vertices).toBe(nested.model.vertices)
  scene().undo()
  expect(scene().model).toBe(nested.model)
  scene().redo()
  expect(scene().model).toBe(edited)
  expect(scene().selection.ids).toEqual([id])
  scene().closeEditContext()
  scene().undo()
  scene().redo()
  expect(scene().selection.ids).toEqual([])
  expect(scene().editingPath).toEqual([nested.instanceId])
})

test('previews share a frozen base, cancel exactly and cannot undo a document replacement', () => {
  const model = sketch()
  const face = Object.keys(model.faces)[0]
  const tool = new PreviewTool()
  scene().loadModel(model)
  tool.start()
  for (const distance of [4, 2, 3]) {
    tool.preview(base => {
      expect(base).toBe(model)
      return pushPullFace(base, face, distance).model
    })
  }
  tool.cancel()
  expect(scene().model).toBe(model)
  expect(scene().history).toHaveLength(1)
  tool.start()
  tool.preview(base => pushPullFace(base, face, 2).model)
  const next = createEmptyModel()
  scene().loadModel(next)
  tool.preview(() => { throw new Error('stale preview') })
  tool.cancel()
  expect(scene().model).toBe(next)
  const version = scene().modelVersion
  scene().loadModel(model)
  scene().resetModel()
  scene().resetModel()
  expect(scene().modelVersion).toBe(version + 3)
})
