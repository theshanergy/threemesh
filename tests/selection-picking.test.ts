import { OrthographicCamera } from 'three'
import { afterEach, beforeAll, expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel, findEdge } from '@/core/GeometryModel'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import type { ToolContext } from '@/tools/BaseTool'
import { ToolManager } from '@/tools/ToolManager'
import { worldToScreen } from '@/utils/math3d'

const scene = useSceneStore.getState
const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 100)
camera.position.set(0, 0, 20)
camera.updateMatrixWorld()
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
  await sceneStorage.removeItem('threemesh-scene')
})

function doubleClick(x: number, y: number) {
  manager = new ToolManager()
  manager.setContext({
    camera,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    getCanvasSize: () => ({ width: 800, height: 800 }),
    isPointInsideEditBoundary: () => true,
    sceneSync: { clearTemp() {} },
    inferenceRenderer: { clear() {} },
  } as unknown as ToolContext)
  manager.setActiveTool('select')
  const [clientX, clientY] = worldToScreen([x,y,0], camera, 800, 800)
  const e = { button: 0, pointerId: 1, clientX, clientY } as PointerEvent
  for (let i = 0; i < 2; i++) {
    manager.handlePointerDown(e)
    manager.handlePointerUp(e)
  }
}

test.each(['edge', 'face'])('double click cannot select a locked %s through adjacent geometry', locked => {
  const { model, vertexIds, loopFaceId } = commitLoop(createEmptyModel(), [[0,0,0],[8,0,0],[8,8,0],[0,8,0]])
  const edge = findEdge(model, vertexIds[0], vertexIds[1])!
  model.layers.fixed = { ...model.layers[model.activeLayerId], id: 'fixed', locked: true }
  if (locked === 'edge') model.edges[edge.id] = { ...edge, layerId: 'fixed' }
  else model.faces[loopFaceId!] = { ...model.faces[loopFaceId!], layerId: 'fixed' }
  scene().loadModel(model)
  doubleClick(4, locked === 'edge' ? 4 : 0)
  if (locked === 'edge') {
    expect(scene().selection.ids).toContain(loopFaceId)
    expect(scene().selection.ids).not.toContain(edge.id)
    manager.handleKeyDown({ key: 'Delete', preventDefault() {} } as KeyboardEvent)
    expect(scene().model.edges[edge.id]).toBeDefined()
  } else {
    expect(scene().selection.ids).toEqual([edge.id])
  }
})

test('double clicking a host selects the cutout perimeter without selecting the island face', () => {
  const outer = commitLoop(createEmptyModel(), [[0,0,0],[8,0,0],[8,8,0],[0,8,0]])
  const island = commitLoop(outer.model, [[2,2,0],[4,2,0],[4,4,0],[2,4,0]])
  scene().loadModel(island.model)
  doubleClick(6, 6)
  expect(new Set(scene().selection.ids)).toEqual(new Set([outer.loopFaceId, ...Object.keys(island.model.edges)]))
})
