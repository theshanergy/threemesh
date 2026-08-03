import type { ToolId } from '@/types'
import { BaseTool } from './BaseTool'
import { useToolStore } from '@/store/toolStore'

/**
 * PanTool (P2.8a) — dedicated Pan: left-drag slides the camera parallel to
 * the view plane via CameraController.startPan (same path as middle-mouse
 * Shift+drag). Works in locked orthographic views too — panning never leaves
 * a named view.
 */
export class PanTool extends BaseTool {
	readonly id: ToolId = 'pan'
	readonly name = 'Pan'
	readonly cursor = 'grab'
	readonly statusText = 'Pan: Click and drag to slide the camera parallel to the view.'

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		// CameraController tracks drag deltas in client coordinates — pass the
		// same. The pointerId pins the drag to this pointer (P4.3).
		this.ctx.cameraController.startPan(e.clientX, e.clientY, (e as PointerEvent).pointerId ?? null)
		useToolStore.getState().setCursor('grabbing')
	}

	onMouseUp(e: MouseEvent): void {
		if (e.button !== 0) return
		this.ctx.cameraController.stopNavigation()
		useToolStore.getState().setCursor(this.cursor)
	}
}
