import type { ToolId } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { raycastModel } from '@/core/InferenceEngine'

export class EraseTool extends BaseTool {
  readonly id: ToolId = 'eraser'
  readonly name = 'Eraser'
  readonly cursor = 'cell'
  readonly statusText = 'Eraser: Click on edges and faces to erase them.'

  private hoveredId: string | null = null
  private isErasing = false

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const { width, height } = this.ctx.getCanvasSize()
    const model = useSceneStore.getState().model

    const ray = this.getRay(pos.x, pos.y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

    this.ctx.sceneSync.clearTemp()

    if (hit) {
      this.hoveredId = hit.id
      // Highlight hovered entity
      if (hit.type === 'face') {
        const face = model.faces[hit.id]
        if (face) {
          const points = face.vertices.map(vid => {
            const v = model.vertices[vid]
            return [v.x, v.y, v.z] as [number, number, number]
          })
          this.ctx.sceneSync.addTempPolygon(points, 0xff2200, 0.3)
        }
      } else if (hit.type === 'edge') {
        const edge = model.edges[hit.id]
        if (edge) {
          const v1 = model.vertices[edge.v1]
          const v2 = model.vertices[edge.v2]
          this.ctx.sceneSync.addTempLine(
            [v1.x, v1.y, v1.z],
            [v2.x, v2.y, v2.z],
            0xff2200,
          )
        }
      }

      if (this.isErasing) {
        this.erase(hit.id)
      }
    } else {
      this.hoveredId = null
    }
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    this.isErasing = true
    if (this.hoveredId) this.erase(this.hoveredId)
  }

  onMouseUp(_e: MouseEvent): void {
    this.isErasing = false
  }

  private erase(id: string): void {
    const store = useSceneStore.getState()
    store.pushToHistory('Erase')
    store.removeEntitiesAction([id])
    this.hoveredId = null
  }
}
