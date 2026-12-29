import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel } from '@/core/GeometryModel'
import { deserializeModel, serializeModel, validateStoredModel } from '@/core/fileFormat'
import { newModel, openModelFile, saveModel, saveModelAs } from '@/core/fileIO'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { useDialogStore } from '@/store/dialogStore'

const scene = useSceneStore.getState
const ui = useUIStore.getState
const dialogs = useDialogStore.getState

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => useSceneStore.persist.onFinishHydration(() => resolve()))
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useDialogStore.setState({ dialogs: [], toasts: [] })
  ui().markSaved()
})

function sketch() {
  const outline = commitLoop(createEmptyModel(), [[0,0,0], [0,10,0], [10,10,0], [10,0,0]])
  return commitLoop(outline.model, [[2,2,0], [4,2,0], [4,4,0], [2,4,0]]).model
}

function native(name: string) {
  return new File([serializeModel(sketch(), name)], name + '.threemesh.json')
}

function answer(choice: string) {
  const dialog = dialogs().dialogs[0]
  if (dialog?.type !== 'choice' && dialog?.type !== 'prompt') throw new Error('Expected a file dialog')
  dialog.resolve(choice)
  dialogs().popDialog()
}

test('compact portable files preserve units, holes and IDs, and old bare files still load', () => {
  const model = sketch()
  model.units = { system: 'metric', lengthUnit: 'mm', precision: 2 }
  const json = serializeModel(model, 'Parts')
  expect(json.length).toBeLessThan(JSON.stringify(model, null, 2).length)
  expect(deserializeModel(json)).toEqual({ model, name: 'Parts' })
  expect(deserializeModel(JSON.stringify(model))).toEqual({ model, name: null })
  const host = Object.values(model.faces).find(f => f.holes)!
  host.holes![0][0] = 'missing'
  expect(() => validateStoredModel(model)).toThrow(/hole boundary/)
  expect(() => deserializeModel(JSON.stringify(model))).toThrow(/hole boundary/)
})

test('Open validates the new model first and preserves unsaved work on cancel', async () => {
  const original = sketch()
  scene().loadModel(original)
  ui().setFileName('Original')
  ui().markUnsaved()
  await openModelFile(new File(['bad'], 'bad.json'))
  expect(dialogs().dialogs).toEqual([])
  expect(dialogs().toasts[dialogs().toasts.length - 1]?.kind).toBe('error')
  const pending = openModelFile(native('Next'))
  await vi.waitFor(() => expect(dialogs().dialogs[0]?.type).toBe('choice'))
  answer('cancel')
  await pending
  expect(scene().model).toBe(original)
  expect(ui()).toMatchObject({ fileName: 'Original', hasUnsavedChanges: true })
  const again = openModelFile(native('Next'))
  await vi.waitFor(() => expect(dialogs().dialogs[0]?.type).toBe('choice'))
  answer('discard')
  await again
  expect(scene().model).not.toBe(original)
  expect(ui()).toMatchObject({ fileName: 'Next', hasUnsavedChanges: false })
})

test('failed saves cannot rename, clear the dirty flag, or discard the model during New', async () => {
  const original = sketch()
  scene().loadModel(original)
  ui().setFileName('Original')
  ui().markUnsaved()
  const download = vi.fn(() => { throw new Error('Download unavailable') })
  vi.stubGlobal('document', { createElement: () => ({ click: download }) })
  const save = saveModelAs()
  answer('Another name')
  await save
  const fresh = newModel()
  answer('save')
  await fresh
  expect(download).toHaveBeenCalledTimes(2)
  expect(ui()).toMatchObject({ fileName: 'Original', hasUnsavedChanges: true })
  expect(scene().model).toBe(original)
  expect(dialogs().toasts[dialogs().toasts.length - 1]?.message).toMatch(/Download unavailable/)
})

test('a newer open supersedes an older pending read', async () => {
  const old = native('Old')
  const text = await old.text()
  let complete!: (text: string) => void
  vi.spyOn(old, 'text').mockImplementation(() => new Promise(resolve => { complete = resolve }))
  const pending = openModelFile(old)
  await openModelFile(native('Latest'))
  complete(text)
  await pending
  expect(ui().fileName).toBe('Latest')
})

test('Save refuses non-finite coordinates before creating a download', () => {
  const corrupt = sketch()
  Object.values(corrupt.vertices)[0].x = NaN
  scene().loadModel(corrupt)
  ui().markUnsaved()
  expect(saveModel()).toBe(false)
  expect(ui().hasUnsavedChanges).toBe(true)
  expect(dialogs().toasts[dialogs().toasts.length - 1]?.message).toMatch(/NaN/)
  scene().resetModel()
})

test('Save downloads the committed geometry without dismissing the active preview', async () => {
  const committed = sketch()
  const preview = createEmptyModel()
  scene().loadModel(committed)
  scene().applyModel(preview)
  let blob: Blob | undefined
  vi.spyOn(URL, 'createObjectURL').mockImplementation(data => {
    blob = data as Blob
    return 'blob:mock'
  })
  vi.stubGlobal('document', { createElement: () => ({ click() {} }) })
  expect(saveModel()).toBe(true)
  expect(deserializeModel(await blob!.text()).model).toEqual(committed)
  expect(scene().model).toBe(preview)
})

test('large native backups can be saved and opening them requires a decision before reading', async () => {
  scene().loadModel(sketch())
  const file = native('Large')
  const read = vi.spyOn(file, 'text')
  const click = vi.fn()
  vi.stubGlobal('document', { createElement: () => ({ click }) })
  vi.spyOn(Blob.prototype, 'size', 'get').mockReturnValue(129 * 1024 * 1024)
  expect(saveModel()).toBe(true)
  expect(click).toHaveBeenCalledOnce()
  const original = scene().model
  const canceled = openModelFile(file)
  expect(dialogs().dialogs[0]).toMatchObject({ title: 'Open Large Model' })
  answer('cancel')
  await canceled
  expect(read).not.toHaveBeenCalled()
  expect(scene().model).toBe(original)
  const confirmed = openModelFile(file)
  answer('open')
  await confirmed
  expect(read).toHaveBeenCalledOnce()
  expect(ui().fileName).toBe('Large')
})

test('the fast write check rejects invalid references without mutating a committed model', () => {
  const model = sketch()
  scene().loadModel(model)
  const host = Object.values(model.faces).find(f => f.holes)!
  host.holes![0][0] = 'missing'
  const before = JSON.stringify(model)
  expect(saveModel()).toBe(false)
  expect(dialogs().toasts[dialogs().toasts.length - 1]?.message).toMatch(/hole boundary/)
  expect(JSON.stringify(model)).toBe(before)
  scene().resetModel()
})
