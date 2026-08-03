import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'

export class TapeMeasureTool extends BaseTool {
  readonly id: ToolId = 'tapemeasure'
  readonly name = 'Tape Measure'
  readonly cursor = 'crosshair'
  readonly statusText = 'Tape Measure: Click to set start point.'

  private startPoint: Vec3 | null = null

  deactivate(): void {
    super.deactivate()
    this.startPoint = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    const current = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.startPoint) {
      this.ctx.sceneSync.addTempLine(this.startPoint, current, 0x888888)
      this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
      this.ctx.sceneSync.addTempPoint(current, 0x1a73e8)

      const dist = vec3Distance(this.startPoint, current)
      useToolStore.getState().setMeasurement(formatLength(dist))
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.startPoint ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    if (!this.startPoint) {
      this.startPoint = inference.position
      useToolStore.getState().setStatusText('Tape Measure: Click to set end point.')
    } else {
      const dist = vec3Distance(this.startPoint, inference.position)
      useToolStore.getState().setMeasurement(formatLength(dist))
      useToolStore.getState().setStatusText(
        `Tape Measure: Distance = ${formatLength(dist)}. Click to start new measurement.`,
      )
      this.startPoint = null
    }
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.startPoint = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
