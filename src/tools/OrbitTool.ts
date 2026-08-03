import type { ToolId } from '@/types'
import { BaseTool } from './BaseTool'
import { useToolStore } from '@/store/toolStore'

export class OrbitTool extends BaseTool {
  readonly id: ToolId = 'orbit'
  readonly name = 'Orbit'
  readonly cursor = 'grab'
  readonly statusText = 'Orbit: Click and drag to orbit the camera around the scene.'

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    this.ctx.cameraController.startOrbit(pos.x, pos.y)
    useToolStore.getState().setCursor('grabbing')
  }

  onMouseMove(e: MouseEvent): void {
    if (e.buttons !== 1) return
  }

  onMouseUp(_e: MouseEvent): void {
    this.ctx.cameraController.stopNavigation()
    useToolStore.getState().setCursor(this.cursor)
  }
}
