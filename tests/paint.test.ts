import { OrthographicCamera } from 'three'
import { afterEach, beforeAll, expect, test } from 'vitest'
import { appendGeometry, createEmptyModel, setFacesMaterial } from '@/core/GeometryModel'
import { makeGroup, translateInstances } from '@/core/GroupOperations'
import { setHiddenGeometryPickable } from '@/core/InferenceEngine'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import type { ToolContext } from '@/tools/BaseTool'
import { PaintTool } from '@/tools/PaintTool'
import { worldToScreen } from '@/utils/math3d'

const scene = useSceneStore.getState

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const off = useSceneStore.persist.onFinishHydration(() => { off(); resolve() })
    })
  }
})

afterEach(async () => {
  setHiddenGeometryPickable(false)
  useUIStore.getState().setViewOption('hiddenGeometry', false)
  await sceneStorage.removeItem('threemesh-scene')
})

function strip() {
  const ids: string[] = []
  const model = appendGeometry(createEmptyModel(), add => {
    const columns = [0,2,4,6].map(x => [add.vertex([x,0,0]), add.vertex([x,0,2])])
    for (let i = 0; i < 3; i++) {
      const [a,b] = columns[i], [c,d] = columns[i+1]
      add.edge(a,b, { soft: i > 0 })
      add.edge(b,d)
      add.edge(d,c, { soft: i < 2 })
      add.edge(c,a)
      ids.push(add.face([a,b,d,c]))
    }
  })
  return { model, ids }
}

function bucket() {
  const camera = new OrthographicCamera(-10,10,10,-10,0.1,100)
  camera.position.set(5,30,1)
  camera.up.set(0,0,-1)
  camera.lookAt(5,0,1)
  camera.updateMatrixWorld()
  const context = {
    camera,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    getCanvasSize: () => ({ width: 800, height: 800 }),
    sceneSync: { clearTemp() {}, addTempPolygon() {} },
    inferenceRenderer: { clear() {} },
  } as unknown as ToolContext
  const tool = new PaintTool()
  tool.setMaterial('color-blue')
  tool.activate(context)
  const at = (x: number) => {
    const [clientX, clientY] = worldToScreen([x,0,1], camera, 800, 800)
    return { button: 0, clientX, clientY } as MouseEvent
  }
  return { at, tool, context }
}

test('a welded surface takes one paint edit and keeps the chosen material across activations', () => {
  const { model, ids } = strip()
  scene().loadModel(model)
  const { tool, context, at } = bucket()
  tool.deactivate()
  tool.activate(context)
  const version = scene().modelVersion
  tool.onMouseDown(at(1))
  const painted = scene()
  expect(painted.modelVersion).toBe(version + 1)
  expect(ids.map(id => painted.model.faces[id].materialId)).toEqual(Array(3).fill('color-blue'))
  expect(ids.map(id => model.faces[id].materialId)).toEqual([null,null,null])
  expect(painted.model.vertices).toBe(model.vertices)
  expect(painted.model.edges).toBe(model.edges)
  tool.onMouseDown(at(3))
  expect(scene().history).toBe(painted.history)
  expect(scene().modelVersion).toBe(painted.modelVersion)
  scene().undo()
  expect(scene().model).toBe(model)
  scene().redo()
  expect(scene().model).toBe(painted.model)
  expect(setFacesMaterial(painted.model, [...ids, 'missing'], 'color-blue')).toBe(painted.model)
})

test.each(['hidden', 'locked', 'invisible'])('a %s face interrupts the soft-edge flood and cannot be painted', guard => {
  const { model, ids } = strip()
  const blocked = model.faces[ids[1]]
  const layer = { ...model.layers[model.activeLayerId], id: 'protected', locked: guard === 'locked', visible: guard !== 'invisible' }
  model.layers[layer.id] = layer
  blocked.layerId = layer.id
  blocked.hidden = guard === 'hidden'
  scene().loadModel(model)
  const { tool, at } = bucket()
  tool.onMouseMove(at(1))
  tool.onMouseDown(at(3))
  expect(scene().model).toBe(model)
  tool.onMouseDown(at(1))
  expect(scene().model.faces[ids[0]].materialId).toBe('color-blue')
  expect(scene().model.faces[ids[1]]).toBe(blocked)
  expect(scene().model.faces[ids[2]]).toBe(model.faces[ids[2]])
})

test('Hidden Geometry targets only the clicked face and ignores stale hover or deleted materials', () => {
  const { model, ids } = strip()
  scene().loadModel(model)
  const { tool, at } = bucket()
  useUIStore.getState().setViewOption('hiddenGeometry', true)
  setHiddenGeometryPickable(true)
  tool.onMouseMove(at(1))
  tool.onMouseDown(at(5))
  expect(ids.map(id => scene().model.faces[id].materialId)).toEqual([null,null,'color-blue'])
  tool.setMaterial('color-red')
  scene().removeMaterialAction('color-red')
  const before = scene()
  tool.onMouseDown(at(3))
  expect(scene().model).toBe(before.model)
  expect(scene().history).toBe(before.history)
})

test('painting a translated group keeps local coordinates and undo restores the definition', () => {
  const { model, ids } = strip()
  const group = makeGroup(model, ids)!
  const moved = translateInstances(group.model, [group.instanceId], [7,0,0])
  const layer = { ...moved.layers[moved.activeLayerId], id: 'group-tag' }
  moved.layers = { ...moved.layers, [layer.id]: layer }
  moved.componentInstances[group.instanceId].layerId = layer.id
  scene().loadModel(moved)
  scene().openEditContext(group.instanceId)
  const before = moved.componentDefinitions[group.definitionId].geometry
  const { tool, at } = bucket()
  tool.onMouseDown(at(8))
  const after = scene().model.componentDefinitions[group.definitionId].geometry
  expect(Object.values(after.faces).map(f => f.materialId)).toEqual(Array(3).fill('color-blue'))
  expect(after.vertices).toBe(before.vertices)
  expect(after.edges).toBe(before.edges)
  expect(scene().model.faces).toBe(moved.faces)
  scene().undo()
  expect(scene().model).toBe(moved)
  expect(scene().editingPath).toEqual([group.instanceId])

  // The tag of an open group may be locked after the last hover.
  tool.onMouseMove(at(8))
  const locked = { ...moved, layers: { ...moved.layers, [layer.id]: { ...layer, locked: true } } }
  scene().applyModel(locked)
  tool.onMouseDown(at(8))
  expect(scene().model).toBe(locked)
  expect(scene().historyIndex).toBe(0)
})

test('dense triangles remain paintable even when every pixel is close to a hard edge', () => {
  let id = ''
  const model = appendGeometry(createEmptyModel(), add => {
    const a = add.vertex([0.9, 0, 0.9])
    const b = add.vertex([0.9, 0, 1.2])
    const c = add.vertex([1.2, 0, 0.9])
    add.edge(a, b)
    add.edge(b, c)
    add.edge(c, a)
    id = add.face([a, b, c])
  })
  scene().loadModel(model)
  const { tool, at } = bucket()
  tool.onMouseDown(at(1))
  expect(scene().model.faces[id].materialId).toBe('color-blue')
})
