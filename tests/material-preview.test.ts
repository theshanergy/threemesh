import { afterEach, beforeAll, expect, test } from 'vitest'
import { useSceneStore } from '@/store/sceneStore'
import { sceneStorage } from '@/store/persistStorage'
import {
  beginMaterialEdit, cancelMaterialEdit, commitMaterialEdit, previewMaterials,
  updateMaterialDraft, useMaterialPreview,
} from '@/store/materialPreview'
import { createEmptyModel } from '@/core/GeometryModel'

const scene = useSceneStore.getState
const draft = () => useMaterialPreview.getState().draft!

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const off = useSceneStore.persist.onFinishHydration(() => { off(); resolve() })
    })
  }
})

afterEach(async () => {
  cancelMaterialEdit()
  await sceneStorage.removeItem('threemesh-scene')
})

test('material changes remain display-only across other edits until Save', () => {
  scene().resetModel()
  const original = scene().model
  beginMaterialEdit('color-blue')
  updateMaterialDraft(draft(), { name: 'Sky', opacity: 0.4 })
  expect(scene().model).toBe(original)
  expect(previewMaterials(original, draft()).materials['color-blue'].name).toBe('Sky')
  scene().addLayerAction('New tag')
  scene().pushToHistory('Add tag')
  const committed = scene().model
  expect(committed.materials).toBe(original.materials)
  commitMaterialEdit(draft())
  expect(draft()).toBeNull()
  expect(scene().history).toHaveLength(3)
  expect(scene().model.materials['color-blue']).toMatchObject({ name: 'Sky', opacity: 0.4 })
  scene().undo()
  expect(scene().model).toBe(committed)
})

test('a late texture read cannot cross Cancel, material switches, or a replacement with reused IDs', () => {
  scene().resetModel()
  beginMaterialEdit('color-blue')
  const canceled = draft()
  cancelMaterialEdit()
  beginMaterialEdit('color-blue')
  updateMaterialDraft(canceled, { name: 'Stale' })
  const first = draft()
  expect(first.value.name).toBe('Blue')
  beginMaterialEdit('color-red')
  updateMaterialDraft(first, { name: 'Stale' })
  expect(draft().value.name).toBe('Red')
  updateMaterialDraft(draft(), { name: 'Old model' })
  const previous = draft()
  const replacement = createEmptyModel()
  replacement.materials['color-red'].name = 'New model'
  scene().loadModel(replacement)
  expect(draft()).toBeNull()
  updateMaterialDraft(previous, { textureUrl: 'data:image/png;base64,AA==' })
  commitMaterialEdit(previous)
  expect(previewMaterials(replacement, previous)).toBe(replacement)
  expect(scene().model.materials['color-red'].name).toBe('New model')
  expect(scene().history).toHaveLength(1)
})

test('deletion and undo cannot restore a discarded material draft', () => {
  scene().resetModel()
  beginMaterialEdit('color-blue')
  updateMaterialDraft(draft(), { opacity: 0.25 })
  scene().removeMaterialAction('color-blue')
  scene().pushToHistory('Delete material')
  scene().undo()
  expect(draft()).toBeNull()
  expect(scene().model.materials['color-blue'].opacity).toBe(1)
})
