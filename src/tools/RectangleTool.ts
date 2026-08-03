import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'
import { getOrCreateVertex, addEdge, addFace } from '@/core/GeometryModel'

export class RectangleTool extends BaseTool {
  readonly id: ToolId = 'rectangle'
  readonly name = 'Rectangle'
  readonly cursor = 'crosshair'
  readonly statusText = 'Rectangle: Click to set first corner.'

  private startPoint: Vec3 | null = null
  private currentPoint: Vec3 | null = null

  deactivate(): void {
    super.deactivate()
    this.startPoint = null
    this.currentPoint = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    this.currentPoint = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.startPoint) {
      this.drawPreview(this.startPoint, this.currentPoint)
      const w = Math.abs(this.currentPoint[0] - this.startPoint[0])
      const d = Math.abs(this.currentPoint[2] - this.startPoint[2])
      useToolStore.getState().setMeasurement(`${formatLength(w)} × ${formatLength(d)}`, true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.startPoint ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    const clickPoint = inference.position

    if (!this.startPoint) {
      this.startPoint = clickPoint
      useToolStore.getState().setStatusText('Rectangle: Click to set opposite corner.')
    } else {
      this.commitRectangle(this.startPoint, clickPoint)
      this.startPoint = null
      this.currentPoint = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private drawPreview(p1: Vec3, p2: Vec3): void {
    const corners = this.getRectCorners(p1, p2)
    // Draw 4 outline edges
    for (let i = 0; i < 4; i++) {
      this.ctx.sceneSync.addTempLine(corners[i], corners[(i + 1) % 4])
    }
    // Fill preview
    this.ctx.sceneSync.addTempPolygon(corners, 0x1a73e8, 0.1)
    this.ctx.sceneSync.addTempPoint(p1, 0x00cc44)
    this.ctx.sceneSync.addTempPoint(p2, 0x1a73e8)
  }

  private getRectCorners(p1: Vec3, p2: Vec3): Vec3[] {
    // Rectangle on the Y=p1[1] plane
    const y = (p1[1] + p2[1]) / 2
    return [
      [p1[0], y, p1[2]],
      [p2[0], y, p1[2]],
      [p2[0], y, p2[2]],
      [p1[0], y, p2[2]],
    ]
  }

  private commitRectangle(p1: Vec3, p2: Vec3): void {
    if (vec3Distance(p1, p2) < 1e-4) return
    const corners = this.getRectCorners(p1, p2)
    if (corners.length < 4) return

    const store = useSceneStore.getState()
    store.pushToHistory('Draw Rectangle')

    let m = store.model
    const vertexIds: string[] = []

    for (const corner of corners) {
      const [newModel, vid] = getOrCreateVertex(m, corner)
      m = newModel
      vertexIds.push(vid)
    }

    // Add edges
    for (let i = 0; i < 4; i++) {
      const [newModel] = addEdge(m, vertexIds[i], vertexIds[(i + 1) % 4])
      m = newModel
    }

    // Add face
    const [newModel] = addFace(m, vertexIds)
    m = newModel

    // Update store with final model
    store.applyModel(m)

    this.ctx.sceneSync.clearTemp()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.startPoint = null
      this.currentPoint = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
