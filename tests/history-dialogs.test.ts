import { OrthographicCamera } from 'three'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { addDimension, addTextAnnotation } from '@/core/Annotations'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel } from '@/core/GeometryModel'
import * as text3D from '@/core/Text3D'
import { useDialogStore } from '@/store/dialogStore'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import type { ToolContext } from '@/tools/BaseTool'
import { SelectTool } from '@/tools/SelectTool'
import { TapeMeasureTool } from '@/tools/TapeMeasureTool'
import { TextTool } from '@/tools/TextTool'
import { ThreeDTextTool } from '@/tools/ThreeDTextTool'

const scene = useSceneStore.getState
const dialogs = useDialogStore.getState
const camera = new OrthographicCamera(-20, 20, 20, -20, 0.1, 100)
camera.position.set(0, 0, 10)
camera.updateMatrixWorld()
const context = {
  camera,
  canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
  getCanvasSize: () => ({ width: 800, height: 800 }),
  sceneSync: { clearTemp() {} },
  inferenceRenderer: { clear() {} },
} as unknown as ToolContext
const click = (clientX: number, clientY: number) => ({ button: 0, clientX, clientY }) as MouseEvent

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const unsubscribe = useSceneStore.persist.onFinishHydration(() => { unsubscribe(); resolve() })
    })
  }
})
beforeEach(() => {
  scene().loadModel(commitLoop(createEmptyModel(), [[1, 2, 0], [11, 2, 0], [11, 10, 0], [1, 10, 0]]).model)
})
afterEach(() => {
  vi.restoreAllMocks()
  useDialogStore.setState({ dialogs: [] })
})
afterAll(async () => { await sceneStorage.removeItem('threemesh-scene') })

async function answer(value: string | boolean) {
  const dialog = dialogs().dialogs[0]
  if (dialog?.type === 'prompt' && typeof value === 'string') dialog.resolve(value)
  else if (dialog?.type === 'confirm' && typeof value === 'boolean') dialog.resolve(value)
  else throw new Error('Expected an open dialog for this value')
  dialogs().popDialog()
  await Promise.resolve()
}

test('a text label cannot land in a replacement document after a prompt', async () => {
  const tool = new TextTool()
  tool.activate(context)
  tool.onMouseDown(click(420, 360))
  tool.onMouseDown(click(480, 300))
  scene().resetModel()
  const replacement = scene()
  await answer('note')
  expect(scene().model).toBe(replacement.model)
  expect(scene().history).toBe(replacement.history)
})

test.each(['text', 'dimension'])('a %s edit cannot change a reloaded annotation with the same id', async kind => {
  const [model] = kind === 'text'
    ? addTextAnnotation(createEmptyModel(), [0, 0, 0], [0, 0], 'Original')
    : addDimension(createEmptyModel(), [-1, -1, 0], [1, -1, 0], [0, 1, 0])
  scene().loadModel(model)
  const tool = new SelectTool()
  tool.activate(context)
  tool.onMouseUp(click(400, 400))
  tool.onMouseUp(click(400, 400))
  scene().loadModel(model)
  await answer('edited')
  expect(scene().model).toBe(model)
  expect(scene().history).toHaveLength(1)
})

test.each(['replace', 'escape', 'deactivate'])('3D text ignores a late font load after %s', async action => {
  const tool = new ThreeDTextTool()
  tool.activate(context)
  type Result = Awaited<ReturnType<typeof text3D.add3DText>>
  let finish!: (result: Result) => void
  const loading = new Promise<Result>(resolve => { finish = resolve })
  const font = vi.spyOn(text3D, 'add3DText').mockReturnValue(loading)
  tool.onMouseDown(click(420, 360))
  await answer('3D')
  expect(font).toHaveBeenCalledTimes(1)
  if (action === 'replace') scene().resetModel()
  if (action === 'escape') tool.onKeyDown({ key: 'Escape' } as KeyboardEvent)
  if (action === 'deactivate') tool.deactivate()
  const current = scene()
  finish({ model: createEmptyModel(), instanceId: 'discarded' })
  await loading
  expect(font).toHaveBeenCalledTimes(1)
  expect(scene().model).toBe(current.model)
  expect(scene().history).toBe(current.history)
  expect(scene().selection).toBe(current.selection)
})

function measureEdge() {
  const tool = new TapeMeasureTool()
  tool.activate(context)
  tool.onMouseDown(click(420, 360))
  tool.onMouseDown(click(620, 360))
  return tool
}

test('rescaling uses only a current measurement and a current confirmation', async () => {
  const tool = measureEdge()
  const length = { kind: 'length', value: 20, explicitUnit: true } as const
  expect(tool.applyMeasurement(length)).toBe(true)
  await answer(true)
  expect(Math.max(...Object.values(scene().model.vertices).map(v => v.x))).toBe(22)
  expect(tool.applyMeasurement({ ...length, value: 30 })).toBe(true)
  scene().undo()
  const before = scene()
  await answer(true)
  expect(scene().model).toBe(before.model)
  expect(scene().history).toBe(before.history)
  expect(tool.applyMeasurement(length)).toBe(false)
  expect(dialogs().dialogs).toHaveLength(0)
})
