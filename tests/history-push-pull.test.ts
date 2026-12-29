import { OrthographicCamera } from 'three'
import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { getFocusModel } from '@/core/EditContext'
import { createEmptyModel } from '@/core/GeometryModel'
import { makeGroup, translateInstances } from '@/core/GroupOperations'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import type { ToolContext } from '@/tools/BaseTool'
import { PushPullTool } from '@/tools/PushPullTool'
import type { Vec3 } from '@/types'
import { worldToScreen } from '@/utils/math3d'

test('Push/Pull snaps and highlights only geometry inside the open transformed component', async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const unsubscribe = useSceneStore.persist.onFinishHydration(() => { unsubscribe(); resolve() })
    })
  }
  const scene = useSceneStore.getState
  const base = commitLoop(createEmptyModel(), [[0, 0, 0], [0, 0, 5], [8, 0, 5], [8, 0, 0]]).model
  const pair = commitLoop(base, [[12, 4, 0], [12, 4, 5], [20, 4, 5], [20, 4, 0]]).model
  const group = makeGroup(pair, Object.keys(pair.faces))!
  const moved = translateInstances(group.model, [group.instanceId], [10, 7, 0])
  // Looking down at 45°, the root face projects directly over the reference
  // face in the group. The group is open, so only its face should attract.
  const model = commitLoop(moved, [[22, 15, 4], [22, 15, 9], [30, 15, 9], [30, 15, 4]]).model
  scene().loadModel(model)
  scene().openEditContext(group.instanceId)
  const camera = new OrthographicCamera(-20, 20, 20, -20, 0.1, 100)
  camera.position.set(20, 27, 22.5)
  camera.lookAt(20, 7, 2.5)
  camera.updateMatrixWorld()
  const eventAt = (point: Vec3) => {
    const [clientX, clientY] = worldToScreen(point, camera, 800, 800)
    return { button: 0, clientX, clientY } as MouseEvent
  }
  const highlights: Vec3[][] = []
  const tool = new PushPullTool()
  tool.activate({
    camera,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    getCanvasSize: () => ({ width: 800, height: 800 }),
    sceneSync: { clearTemp() {}, addTempPolygon(points: Vec3[]) { highlights.push(points) } },
    inferenceRenderer: { clear() {}, renderGizmoLine() {}, render() {} },
  } as unknown as ToolContext)
  try {
    tool.onMouseDown(eventAt([14, 7, 2.5]))
    const target = eventAt([26, 11, 2.5])
    tool.onMouseMove(target)
    tool.onMouseUp(target)
    expect(highlights).toHaveLength(1)
    expect(highlights[0].map(point => point[1])).toEqual([11, 11, 11, 11])
    const context = getFocusModel(scene().model, scene().editingPath)
    expect(Object.values(context.vertices).filter(v => v.y === 11)).toHaveLength(8)
    expect(scene().model.faces).toBe(model.faces)
    scene().undo()
    expect(scene().model).toBe(model)
  } finally {
    tool.deactivate()
    await sceneStorage.removeItem('threemesh-scene')
  }
})
