import type { ToolId } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { raycastModel } from '@/core/InferenceEngine'
import { getFaceVertexPositions } from '@/core/GeometryModel'

export class PaintTool extends BaseTool {
  readonly id: ToolId = 'paint'
  readonly name = 'Paint Bucket'
  readonly cursor = 'crosshair'
  readonly statusText = 'Paint Bucket: Click a face to apply the active material.'

  private activeMaterialId: string | null = null
  private hoveredFaceId: string | null = null

  activate(ctx: Parameters<BaseTool['activate']>[0]): void {
    super.activate(ctx)
    // Use first available material
    const model = useSceneStore.getState().model
    const matIds = Object.keys(model.materials)
    this.activeMaterialId = matIds[0] ?? null
  }

  setMaterial(materialId: string): void {
    this.activeMaterialId = materialId
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const { width, height } = this.ctx.getCanvasSize()
    const model = useSceneStore.getState().model

    const ray = this.getRay(pos.x, pos.y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

    this.ctx.sceneSync.clearTemp()

    if (hit && hit.type === 'face') {
      this.hoveredFaceId = hit.id
      const face = model.faces[hit.id]
      const points = getFaceVertexPositions(model, face)
      this.ctx.sceneSync.addTempPolygon(points, 0xffaa00, 0.3)
    } else {
      this.hoveredFaceId = null
    }
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0 || !this.hoveredFaceId || !this.activeMaterialId) return

    const store = useSceneStore.getState()
    store.pushToHistory('Paint')
    store.setFaceMaterialAction(this.hoveredFaceId, this.activeMaterialId)
  }
}
