import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'
import { getOrCreateVertex, addEdge, addFace } from '@/core/GeometryModel'

const SEGMENTS = 24

export class CircleTool extends BaseTool {
  readonly id: ToolId = 'circle'
  readonly name = 'Circle'
  readonly cursor = 'crosshair'
  readonly statusText = 'Circle: Click to set center point.'

  private center: Vec3 | null = null

  deactivate(): void {
    super.deactivate()
    this.center = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    const current = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.center) {
      const radius = vec3Distance(this.center, current)
      this.ctx.sceneSync.addTempCircle(this.center, radius, SEGMENTS)
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`, true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.center ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    if (!this.center) {
      this.center = inference.position
      useToolStore.getState().setStatusText('Circle: Click to set radius.')
    } else {
      const radius = vec3Distance(this.center, inference.position)
      if (radius > 1e-4) {
        this.commitCircle(this.center, radius)
      }
      this.center = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private commitCircle(center: Vec3, radius: number): void {
    const store = useSceneStore.getState()
    store.pushToHistory('Draw Circle')

    let m = store.model
    const vertexIds: string[] = []

    for (let i = 0; i < SEGMENTS; i++) {
      const angle = (i / SEGMENTS) * Math.PI * 2
      const x = center[0] + Math.cos(angle) * radius
      const y = center[1]
      const z = center[2] + Math.sin(angle) * radius
      const [newModel, vid] = getOrCreateVertex(m, [x, y, z])
      m = newModel
      vertexIds.push(vid)
    }

    // Add edges
    for (let i = 0; i < SEGMENTS; i++) {
      const [newModel] = addEdge(m, vertexIds[i], vertexIds[(i + 1) % SEGMENTS], { soft: true })
      m = newModel
    }

    // Add face
    const [newModel] = addFace(m, vertexIds)
    m = newModel

    store.applyModel(m)
    this.ctx.sceneSync.clearTemp()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.center = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
