import type { ToolId } from '@/types'
import { BaseTool } from './BaseTool'
import { useToolStore } from '@/store/toolStore'
import { useUIStore } from '@/store/uiStore'

export class OrbitTool extends BaseTool {
  readonly id: ToolId = 'orbit'
  readonly name = 'Orbit'
  readonly cursor = 'grab'
  readonly statusText = 'Orbit: Click and drag to orbit the camera around the scene.'

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    // CameraController tracks drag deltas in client coordinates — pass the
    // same. The pointerId pins the drag to this pointer (P4.3: a second
    // touch must not jerk the orbit).
    this.ctx.cameraController.startOrbit(e.clientX, e.clientY, (e as PointerEvent).pointerId ?? null)
    // Starting a free orbit means the camera is leaving any named view position
    if (!this.ctx.cameraController.isLocked) {
      const { currentView } = useUIStore.getState()
      if (currentView !== 'Isometric') useUIStore.getState().setView('Isometric', 'perspective', false)
    }
    useToolStore.getState().setCursor('grabbing')
  }

  onMouseMove(e: MouseEvent): void {
    if (e.buttons !== 1) return
  }

  onMouseUp(e: MouseEvent): void {
    if (e.button !== 0) return
    this.ctx.cameraController.stopNavigation()
    useToolStore.getState().setCursor(this.cursor)
  }
}
