import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { addVertex, createEmptyModel } from '@/core/GeometryModel'
import { addSectionPlane } from '@/core/SectionPlanes'
import { continueWithoutAutosave, flushSceneAutosave, hasStoredScene, sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'

const key = 'threemesh-scene'
const fileKey = key + ':file'
const scene = useSceneStore.getState
const ui = useUIStore.getState
const hydrate = useSceneStore.persist.rehydrate
const writes = () => (window as unknown as { __autosaveWriteCount: number }).__autosaveWriteCount
let db: IDBDatabase

function read(name = key): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = db.transaction('persist').objectStore('persist').get(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function put(name: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('persist', 'readwrite')
    tx.objectStore('persist').put(value, name)
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
}

async function readModel() {
  return JSON.parse(await read() as string).state.model
}

function addPoint() {
  const id = scene().addVertexAction(1, 2, 3)
  scene().pushToHistory('Add point')
  return id
}

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const unsubscribe = useSceneStore.persist.onFinishHydration(() => { unsubscribe(); resolve() })
    })
  }
  db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('threemesh')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
})

beforeEach(async () => {
  localStorage.removeItem(key)
  scene().resetModel()
  await sceneStorage.removeItem(key)
  ui().markSaved()
  ui().setFileName('Untitled')
  ui().setAutosaveIssue(null)
  await hydrate()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await sceneStorage.removeItem(key)
})

afterAll(() => db.close())

test('startup and selection leave empty storage empty, previews never replace the last commit', async () => {
  scene().setSelection(['temporary'])
  scene().clearSelection()
  await flushSceneAutosave()
  expect(await read()).toBeUndefined()
  expect(hasStoredScene()).toBe(false)
  const first = addPoint()
  const committed = scene().model
  const preview = scene().addVertexAction(9, 9, 9)
  scene().setSelection([preview])
  await flushSceneAutosave()
  expect(Object.keys((await readModel()).vertices)).toEqual([first])
  const count = writes()
  scene().applyModel(committed)
  scene().setSelection([first])
  scene().updateMaterialAction('color-blue', { color: '#abcdef' })
  await flushSceneAutosave()
  expect(writes()).toBe(count)
  expect((await readModel()).materials['color-blue'].color).toBe(committed.materials['color-blue'].color)
})

test('continuous selection changes cannot postpone a committed write', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const count = writes()
  const id = addPoint()
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(100)
    scene().setSelection([id])
  }
  vi.useRealTimers()
  await vi.waitFor(() => expect(writes()).toBe(count + 1))
  expect((await readModel()).vertices[id]).toBeDefined()
})

test('undo, redo, replacement and non-undoable view changes persist without preview geometry', async () => {
  const [model, planeId] = addSectionPlane(createEmptyModel(), [0, 0, 0], [0, 1, 0])
  scene().loadModel(model)
  const layer = scene().addLayerAction('Roof')
  scene().pushToHistory('Add layer')
  const id = addPoint()
  scene().undo()
  await flushSceneAutosave()
  expect((await readModel()).vertices[id]).toBeUndefined()
  scene().redo()
  await flushSceneAutosave()
  expect((await readModel()).vertices[id]).toBeDefined()
  scene().moveVerticesAction(new Map([[id, [5, 6, 7]]]))
  scene().replaceTopHistoryEntry('Exact point')
  const preview = scene().addVertexAction(40, 40, 40)
  scene().setActiveLayer(layer)
  scene().applySceneLayerVisibility({ [model.activeLayerId]: false })
  scene().applySceneSectionState(null)
  await flushSceneAutosave()
  const saved = await readModel()
  expect(saved.vertices[id].x).toBe(5)
  expect(saved.vertices[preview]).toBeUndefined()
  expect(saved.activeLayerId).toBe(layer)
  expect(saved.layers[model.activeLayerId].visible).toBe(false)
  expect(saved.sectionPlanes[planeId].active).toBe(false)
  expect(scene().history).toHaveLength(3)
})

test('saved filename and dirty state survive reload without serializing unchanged geometry', async () => {
  const id = addPoint()
  await flushSceneAutosave()
  const count = writes()
  await hydrate()
  expect(scene().model.vertices[id]).toBeDefined()
  expect(scene().history).toHaveLength(1)
  expect(scene().history[0].model).toBe(scene().model)
  expect(scene().selection.ids).toEqual([])
  expect(ui().hasUnsavedChanges).toBe(true)
  ui().setFileName('Bedroom')
  ui().markSaved()
  await flushSceneAutosave()
  expect(writes()).toBe(count)
  await hydrate()
  expect(ui().fileName).toBe('Bedroom')
  expect(ui().hasUnsavedChanges).toBe(false)
  scene().setSelection([id])
  await flushSceneAutosave()
  expect(writes()).toBe(count)
})

test('a late metadata write cannot rename or mark clean another tab’s model', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  addPoint()
  await flushSceneAutosave()
  const newer = { revision: 'newer', fileName: 'Other', hasUnsavedChanges: true }
  await put(fileKey, newer)
  ui().setFileName('Late')
  ui().markSaved()
  await flushSceneAutosave()
  expect(await read(fileKey)).toEqual(newer)
  expect(ui().autosaveIssue).toBe('conflict')
  await hydrate()
  expect(ui().fileName).toBe('Untitled')
  expect(ui().hasUnsavedChanges).toBe(true)
})

test.each([true, false])('a stale tab cannot displace a newer autosave (empty start %s)', async empty => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  if (!empty) {
    addPoint()
    await flushSceneAutosave()
  }
  const localId = addPoint()
  const [newerModel] = addVertex(createEmptyModel(), 7, 8, 9)
  const revision = 'other-tab'
  const newer = JSON.stringify({ version: 1, revision, state: { model: newerModel } })
  const file = { revision, fileName: 'Other', hasUnsavedChanges: true }
  await put(key, newer)
  await put(fileKey, file)
  await flushSceneAutosave()
  expect(ui().autosaveIssue).toBe('conflict')
  expect(scene().model.vertices[localId]).toBeDefined()
  addPoint()
  ui().setFileName('Local')
  ui().markSaved()
  await flushSceneAutosave()
  expect(await read()).toBe(newer)
  expect(await read(fileKey)).toEqual(file)
  await hydrate()
  expect(ui().autosaveIssue).toBeNull()
  expect(ui().fileName).toBe('Other')
  expect(scene().model).toEqual(newerModel)
})

test('a failed IndexedDB read does not lock the editor or allow overwriting unread work', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const [stored] = addVertex(createEmptyModel(), 7, 7, 7)
  const payload = JSON.stringify({ version: 1, state: { model: stored } })
  await put(key, payload)
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
    throw new DOMException('Inaccessible', 'SecurityError')
  })
  await hydrate()
  expect(useSceneStore.persist.hasHydrated()).toBe(true)
  expect(ui().autosaveIssue).toBe('restore')
  const id = addPoint()
  await flushSceneAutosave()
  expect(Object.keys(scene().model.vertices)).toEqual([id])
  expect(await read()).toBe(payload)
})

test('invalid geometry preserves the last good scene and filename and a later valid write recovers', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  addPoint()
  await flushSceneAutosave()
  const original = await read()
  const file = await read(fileKey)
  scene().addVertexAction(NaN, 2, 3)
  scene().pushToHistory('Incomplete')
  await flushSceneAutosave()
  expect(ui().autosaveIssue).toBe('write')
  ui().setFileName('Invalid')
  await flushSceneAutosave()
  expect(await read()).toBe(original)
  expect(await read(fileKey)).toEqual(file)
  scene().undo()
  await flushSceneAutosave()
  expect(ui().autosaveIssue).toBeNull()
  expect(await readModel()).toEqual(scene().model)
})

test('failed legacy migration keeps localStorage until a later transaction commits', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const [model, id] = addVertex(createEmptyModel(), 4, 5, 6)
  const legacy = JSON.stringify({ state: { model, history: ['old'] } })
  localStorage.setItem(key, legacy)
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
    throw new DOMException('Out of space', 'QuotaExceededError')
  })
  await hydrate()
  await flushSceneAutosave()
  expect(scene().model.vertices[id].x).toBe(4)
  expect(ui().hasUnsavedChanges).toBe(true)
  expect(ui().autosaveIssue).toBe('write')
  expect(localStorage.getItem(key)).toBe(legacy)
  expect(await read()).toBeUndefined()
  await hydrate()
  await flushSceneAutosave()
  expect(ui().autosaveIssue).toBeNull()
  expect(localStorage.getItem(key)).toBeNull()
  const persisted = JSON.parse(await read() as string)
  expect(persisted.state).toEqual({ model })
})

test('a legacy IDB model is read without rewriting, then upgraded once on Save', async () => {
  const [model] = addVertex(createEmptyModel(), 4, 5, 6)
  const source = JSON.stringify({ state: { model }, version: 1 })
  await put(key, source)
  await hydrate()
  const count = writes()
  expect(ui().hasUnsavedChanges).toBe(true)
  scene().clearSelection()
  await flushSceneAutosave()
  expect(await read()).toBe(source)
  ui().setFileName('Legacy')
  ui().markSaved()
  await flushSceneAutosave()
  ui().setFileName('Legacy copy')
  await flushSceneAutosave()
  expect(writes()).toBe(count + 1)
  await hydrate()
  expect(ui().fileName).toBe('Legacy copy')
  expect(ui().hasUnsavedChanges).toBe(false)
})

test('an unrecognized legacy model is retained for recovery', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const payload = JSON.stringify({ state: { model: { note: 'incomplete' } } })
  localStorage.setItem(key, payload)
  await hydrate()
  addPoint()
  await flushSceneAutosave()
  expect(ui().autosaveIssue).toBe('restore')
  expect(localStorage.getItem(key)).toBe(payload)
  expect(await read()).toBeUndefined()
})

test.each(['bad JSON', JSON.stringify({ version: 2, state: { model: createEmptyModel() } })])(
  'unreadable or future autosaves stay intact even if a new edit is made',
  async payload => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await put(key, payload)
    await hydrate()
    expect(useSceneStore.persist.hasHydrated()).toBe(true)
    expect(ui().autosaveIssue).toBe('restore')
    addPoint()
    await flushSceneAutosave()
    expect(await read()).toBe(payload)
  },
)

test('skipping a delayed restore leaves the stored model and new session independent', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const [stored] = addVertex(createEmptyModel(), 7, 7, 7)
  const payload = JSON.stringify({ version: 1, state: { model: stored } })
  await put(key, payload)
  const result = hydrate()
  continueWithoutAutosave()
  await result
  expect(useSceneStore.persist.hasHydrated()).toBe(true)
  expect(ui().autosaveIssue).toBe('restore')
  const id = addPoint()
  await flushSceneAutosave()
  expect(await read()).toBe(payload)
  expect(Object.keys(scene().model.vertices)).toEqual([id])
})

test('a document changed before a late restore keeps its session and does not overwrite the read model', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const [stored] = addVertex(createEmptyModel(), 7, 7, 7)
  const payload = JSON.stringify({ version: 1, state: { model: stored } })
  await put(key, payload)
  const result = hydrate()
  const id = addPoint()
  await result
  expect(ui().autosaveIssue).toBe('restore')
  expect(ui().hasUnsavedChanges).toBe(true)
  expect(Object.keys(scene().model.vertices)).toEqual([id])
  await flushSceneAutosave()
  expect(await read()).toBe(payload)
})

test('storage removal is ordered after an already scheduled write', async () => {
  addPoint()
  const write = flushSceneAutosave()
  await sceneStorage.removeItem(key)
  await write
  expect(await read()).toBeUndefined()
  expect(await read(fileKey)).toBeUndefined()
})

test('unavailable or full preference storage does not interrupt scene edits or restoration', async () => {
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('Out of space', 'QuotaExceededError')
  })
  vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
    throw new DOMException('Inaccessible', 'SecurityError')
  })
  await useUIStore.persist.rehydrate()
  ui().toggleInstructor()
  const id = addPoint()
  await flushSceneAutosave()
  await hydrate()
  expect(scene().model.vertices[id].x).toBe(1)
  expect(ui().hasUnsavedChanges).toBe(true)
  expect(ui().autosaveIssue).toBeNull()
})
