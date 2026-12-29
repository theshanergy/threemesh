import { OrthographicCamera } from 'three'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { getFocusModel } from '@/core/EditContext'
import { createEmptyModel } from '@/core/GeometryModel'
import { getFaceArea } from '@/core/FaceGeometry'
import { makeGroup, translateInstances } from '@/core/GroupOperations'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import type { ToolContext } from '@/tools/BaseTool'
import { ToolManager } from '@/tools/ToolManager'
import type { ToolId } from '@/types'
import { worldToScreen } from '@/utils/math3d'
import { parseMeasurement } from '@/utils/measurement'

const scene = useSceneStore.getState
const tool = useToolStore.getState
const units = { system: 'metric', lengthUnit: 'mm', precision: 2 } as const
const base = commitLoop({ ...createEmptyModel(), units }, [[0,0,0],[0,0,5],[10,0,5],[10,0,0]])
let manager: ToolManager

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const off = useSceneStore.persist.onFinishHydration(() => { off(); resolve() })
    })
  }
})

afterEach(async () => {
  manager?.dispose()
  vi.unstubAllGlobals()
  await sceneStorage.removeItem('threemesh-scene')
})

function activate(id: ToolId, model = base.model) {
  scene().loadModel(model)
  scene().setSelection(Object.keys(model.faces))
  const camera = new OrthographicCamera(-20,20,20,-20,0.1,100)
  camera.position.set(5,30,5)
  camera.up.set(0,0,-1)
  camera.lookAt(5,0,5)
  camera.updateMatrixWorld()
  const setView = vi.fn()
  const addTempPolygon = vi.fn()
  vi.stubGlobal('__viewportRenderer', { setView })
  manager = new ToolManager()
  manager.setContext({
    camera,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    getCanvasSize: () => ({ width: 800, height: 800 }),
    isPointInsideEditBoundary: () => true,
    sceneSync: { clearTemp() {}, addTempPolygon, addTempPoint() {}, addTempLine() {}, addTempBox() {} },
    inferenceRenderer: { clear() {}, render() {} },
  } as unknown as ToolContext)
  manager.setActiveTool(id)
  const at = (x: number, z: number, ctrlKey = false) => {
    const [clientX, clientY] = worldToScreen([x,0,z], camera, 800, 800)
    return { button: 0, pointerId: 1, clientX, clientY, ctrlKey } as PointerEvent
  }
  return { at, setView, addTempPolygon }
}

function key(key: string, code = '', ctrlKey = false) {
  manager.handleKeyDown({ key, code, ctrlKey, preventDefault() {} } as KeyboardEvent)
}

function type(value: string) {
  for (const digit of value) key(digit)
  expect(tool().measurementBuffer).toBe(value)
  key('Enter')
  expect(tool().measurementBuffer).toBe('')
}

function checkCopySelection(count: number) {
  const { selection, model, history, historyIndex } = scene()
  expect(historyIndex).toBe(1)
  expect(history[1].selection).toEqual(selection)
  expect(new Set(selection.ids).size).toBe(selection.ids.length)
  expect(selection.ids.every(id => model.edges[id] || model.faces[id])).toBe(true)
  expect(selection.ids.filter(id => model.faces[id])).toHaveLength(count)
  expect(selection.ids).not.toContain(base.loopFaceId)
  expect(Object.keys(model.faces)).toHaveLength(count + 1)
}

function checkCopyRedo(count: number) {
  checkCopySelection(count)
  const { model, selection } = scene()
  scene().undo()
  expect(scene().model).toBe(base.model)
  scene().redo()
  expect(scene().model).toBe(model)
  expect(scene().selection).toEqual(selection)
}

test('Move copy, typed correction and linear array replace one history entry with live selection ids', () => {
  const { at } = activate('move')
  manager.handlePointerDown(at(0,0,true))
  manager.handlePointerMove(at(12,0,true))
  manager.handlePointerUp(at(12,0,true))
  checkCopySelection(1)
  type('304.8mm')
  checkCopySelection(1)
  type('3x')
  checkCopySelection(3)
  expect(Math.max(...Object.values(scene().model.vertices).map(v => v.x))).toBeCloseTo(46)
  const { model, history, selection } = scene()
  expect(manager.getActiveTool()!.applyMeasurement({ kind: 'repeat', n: 1e12 })).toBe(false)
  expect(scene().model).toBe(model)
  expect(scene().history).toBe(history)
  expect(scene().selection).toBe(selection)
  checkCopyRedo(3)
})

test('Move copy cancels cleanly on zero drag or Escape and records a typed mid-drag copy', () => {
  const { at } = activate('move')
  manager.handlePointerDown(at(0,0,true))
  manager.handlePointerMove(at(12,0,true))
  key('Escape')
  manager.handlePointerDown(at(0,0,true))
  manager.handlePointerUp(at(0,0,true))
  expect(scene().model).toBe(base.model)
  expect(scene().historyIndex).toBe(0)
  manager.handlePointerDown(at(0,0,true))
  manager.handlePointerMove(at(12,0,true))
  type('30"')
  checkCopySelection(1)
  type('3/')
  expect(Object.keys(scene().model.vertices)).toHaveLength(10)
  checkCopyRedo(3)
})

test('Rotate copy corrections and angular divisions preserve the selected array on redo', () => {
  const { at } = activate('rotate')
  manager.handlePointerDown(at(0,0))
  manager.handlePointerDown(at(10,0,true))
  key('Control')
  expect(scene().model).toBe(base.model)
  expect(manager.getActiveTool()!.applyMeasurement({ kind: 'length', value: 360 / 25.4, explicitUnit: false })).toBe(false)
  expect(scene().historyIndex).toBe(0)
  type('30')
  checkCopySelection(1)
  type('90')
  checkCopySelection(1)
  type('4x') // The fourth step closes the circle at the source.
  checkCopySelection(3)
  const { model, history } = scene()
  expect(manager.getActiveTool()!.applyMeasurement({ kind: 'divide', n: 1e12 })).toBe(false)
  expect(scene().model).toBe(model)
  expect(scene().history).toBe(history)
  type('2/')
  expect(Object.values(scene().model.vertices).some(v => Math.abs(v.z + Math.sqrt(50)) < 1e-6)).toBe(true)
  checkCopyRedo(2)
})

test('tool corrections replace one entry and preserve unit letters, Escape and camera shortcuts', () => {
  const { at, setView } = activate('rectangle', { ...createEmptyModel(), units })
  manager.handlePointerDown(at(0, 0))
  key('End', 'Numpad1')
  expect(tool().measurementBuffer).toBe('1')
  expect(setView).not.toHaveBeenCalled()
  key('Escape')
  type('254,127')
  const area = () => getFaceArea(scene().model, Object.values(scene().model.faces)[0])
  expect(area()).toBeCloseTo(50)
  key('End', 'Numpad1')
  expect(setView).toHaveBeenCalledWith('top')
  type('50.8mm,3"')
  expect(area()).toBeCloseTo(6)
  type('4",2"')
  expect(area()).toBeCloseTo(8)
  expect(scene().historyIndex).toBe(1)
  key('z', 'KeyZ', true)
  key('y', 'KeyY', true)
  key('3')
  expect(tool().measurementBuffer).toBe('')
  key('m')
  expect(tool().activeTool).toBe('move')
})

test('metric models accept degree angles on click and after committing', () => {
  const { at } = activate('rotate')
  manager.handlePointerDown(at(0,0))
  manager.handlePointerDown(at(10,0))
  type('90')
  const vertex = () => scene().model.vertices[base.vertexIds[3]]
  expect(vertex().x).toBeCloseTo(0)
  expect(vertex().z).toBeCloseTo(-10)
  type('180')
  expect(vertex().x).toBeCloseTo(-10)
  expect(vertex().z).toBeCloseTo(0)
  expect(scene().historyIndex).toBe(1)
})

test('metric scale factors stay unitless and explicit dimensions use physical units', () => {
  const { at } = activate('scale')
  manager.handlePointerDown(at(10,2.5))
  const vertex = () => scene().model.vertices[base.vertexIds[2]]
  type('2')
  expect(vertex().x).toBeCloseTo(20)
  expect(vertex().z).toBeCloseTo(5)
  type('1.5,2')
  expect(vertex().x).toBeCloseTo(15)
  // The opposite face grip remains anchored at z=2.5.
  expect(vertex().z).toBeCloseTo(7.5)
  type('3,2,4')
  expect(vertex().x).toBeCloseTo(30)
  expect(vertex().z).toBeCloseTo(12.5)
  type('127mm')
  expect(vertex().x).toBeCloseTo(5)
  expect(vertex().z).toBeCloseTo(5)
  expect(scene().historyIndex).toBe(1)
})

test('a typed polygon accepts corrections to both segment count and radius', () => {
  const { at } = activate('polygon', createEmptyModel())
  manager.handlePointerDown(at(0, 0))
  type('64s')
  type('8')
  expect(Object.keys(scene().model.edges)).toHaveLength(64)
  type('4s')
  type('2')
  expect(Object.keys(scene().model.edges)).toHaveLength(4)
  expect(getFaceArea(scene().model, Object.values(scene().model.faces)[0])).toBeCloseTo(8)
  expect(scene().historyIndex).toBe(1)
  key('Escape')
  key('1')
  expect(tool().measurementBuffer).toBe('')
})

test('an arc accepts chord and radius before and after closure', () => {
  const { at } = activate('arc', createEmptyModel())
  manager.handlePointerDown(at(0,0))
  manager.handlePointerMove(at(5,0))
  type('8')
  type('4')
  expect(Object.values(scene().model.vertices).some(v => Math.abs(v.x - 8) < 1e-6)).toBe(true)
  type('10')
  expect(scene().historyIndex).toBe(1)
})

test('measurements reject non-finite numbers and unsafe counts', () => {
  const overflow = '9'.repeat(400)
  for (const suffix of ['', 'mm', ',1', 's', 'x', '/']) expect(parseMeasurement(overflow + suffix)).toBeNull()
})

test('offset preview shows holes, cancels exactly and rejects a cut through an island', () => {
  const shape = commitLoop(base.model, [[4,0,2],[4,0,3],[6,0,3],[6,0,2]])
  const { at, addTempPolygon } = activate('offset', shape.model)
  manager.handlePointerMove(at(2,2))
  expect(addTempPolygon.mock.calls[0][3]).toHaveLength(1)
  manager.handlePointerDown(at(2,2))
  manager.handlePointerMove(at(1,2))
  expect(Object.keys(scene().model.faces)).toHaveLength(3)
  key('Escape')
  expect(scene().model).toBe(shape.model)
  manager.handlePointerDown(at(2,2))
  manager.handlePointerMove(at(2,2))
  manager.handlePointerDown(at(2,2))
  expect(scene().model).toBe(shape.model)
  expect(scene().historyIndex).toBe(0)
  type('25.4')
  const valid = scene().model
  expect(Object.keys(valid.faces)).toHaveLength(3)
  key('2')
  key('"')
  key('Enter')
  expect(tool().measurementBuffer).toBe('2"')
  expect(scene().model).toBe(valid)
  expect(scene().historyIndex).toBe(1)
  key('Escape')
  type('-1"')
  expect(getFaceArea(scene().model, scene().model.faces[base.loopFaceId!])).toBe(48)
  expect(scene().historyIndex).toBe(1)
  manager.getActiveTool()!.onMouseDblClick(at(2,2))
  expect(scene().historyIndex).toBe(1) // The repeated rim would overlap the first one.
  scene().undo()
  expect(scene().model).toBe(shape.model)
})

test('typed offsets in an open component repeat against its local geometry', () => {
  const group = makeGroup(base.model, [base.loopFaceId!])!
  const moved = translateInstances(group.model, [group.instanceId], [5,0,2])
  const { at } = activate('offset', moved)
  scene().openEditContext(group.instanceId)
  manager.handlePointerDown(at(7,4))
  type('2"')
  type('1"')
  expect(scene().historyIndex).toBe(1)
  const focus = () => getFocusModel(scene().model, scene().editingPath)
  expect(Object.values(focus().faces).map(f => getFaceArea(focus(), f)).sort()).toEqual([24,26])
  manager.getActiveTool()!.onMouseDblClick(at(7,4))
  expect(Object.values(focus().faces).map(f => getFaceArea(focus(), f)).sort((a,b) => a-b)).toEqual([6,18,26])
  expect(scene().historyIndex).toBe(2)
  expect(scene().model.faces).toBe(moved.faces)
})

test('document replacement forgets unfinished tools, measurement input and cached anchors', () => {
  const { at } = activate('line')
  vi.stubGlobal('__toolManager', manager)
  const oldLine = manager.getActiveTool()
  manager.handlePointerDown(at(0, 0))
  tool().setMeasurementBuffer('12')
  const before = scene().frameVersion
  scene().resetModel()
  expect(scene().frameVersion).toBe(before + 1)
  expect(tool()).toMatchObject({ activeTool: 'select', measurementBuffer: '', measurementEditable: false })
  expect(manager.getTool('line')).not.toBe(oldLine)
  manager.setActiveTool('line')
  manager.handlePointerDown(at(1, 1))
  expect(Object.keys(scene().model.edges)).toHaveLength(0)
  scene().loadModel(base.model)
  expect(scene().frameVersion).toBe(before + 2)
  expect(tool().activeTool).toBe('select')
})

test('switching the active layer mid-drag discards the preview before changing draw target', () => {
  const { at } = activate('move')
  vi.stubGlobal('__toolManager', manager)
  const id = scene().addLayerAction('Target')
  scene().pushToHistory('Tag')
  const original = scene().model
  manager.handlePointerDown(at(0,0))
  manager.handlePointerMove(at(4,4))
  expect(scene().model.vertices).not.toBe(original.vertices)
  scene().setActiveLayer(id)
  manager.handlePointerUp(at(4,4))
  expect(scene().model.vertices).toBe(original.vertices)
  expect(scene().model.activeLayerId).toBe(id)
  expect(scene().history[scene().historyIndex].model).toBe(scene().model)
})

test.each(['circle', 'polygon'] as const)('%s rejects an impossible preview allocation before changing its default', id => {
  const { at } = activate(id, createEmptyModel())
  manager.handlePointerDown(at(0, 0))
  type('64s')
  const active = manager.getActiveTool()!
  expect(active.applyMeasurement({ kind: 'segments', n: Number.MAX_SAFE_INTEGER })).toBe(false)
  expect(tool().statusText).toMatch(/segments/)
  type('8')
  expect(Object.keys(scene().model.edges)).toHaveLength(64)
  const { history } = scene()
  expect(active.applyMeasurement({ kind: 'segments', n: 1_000_000_000 })).toBe(false)
  expect(scene().history).toBe(history)
})
