import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, vec3Sub, formatLength } from '@/utils/math3d'
import { moveSelection } from '@/core/Operations'

interface MoveState {
  isActive: boolean
  startPoint: Vec3 | null
}

export class MoveTool extends SnapshotBasedTool {
  readonly id: ToolId = 'move'
  readonly name = 'Move'
  readonly cursor = 'move'
  readonly statusText = 'Move: Select objects to move, then click and drag.'

  private state: MoveState = {
    isActive: false,
    startPoint: null,
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const store = this.scene
    if (store.selection.ids.length === 0) return

    this.state.isActive = true
    this.state.startPoint = inference.position
    this.saveSnapshot()

    store.pushToHistory('Move')
    useToolStore.getState().setStatusText('Move: Drag to move. Release to commit.')
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (!this.state.isActive || !this.state.startPoint || !this.modelSnapshot) {
      const inference = this.computeInferenceAt(pos.x, pos.y)
      this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
      return
    }

    const inference = this.computeInferenceAt(pos.x, pos.y, this.state.startPoint)
    const currentPoint = inference.position
    const delta = vec3Sub(currentPoint, this.state.startPoint)
    const dist = vec3Distance(this.state.startPoint, currentPoint)

    if (dist > 1e-6) {
      const ids = this.scene.selection.ids
      this.previewFromSnapshot(m => moveSelection(m, ids, delta))
    } else {
      this.previewFromSnapshot(m => m)
    }

    useToolStore.getState().setMeasurement(formatLength(dist), true)
    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.state.startPoint)
  }

  onMouseUp(_e: MouseEvent): void {
    if (!this.state.isActive) return

    this.state.isActive = false
    this.state.startPoint = null
    this.clearSnapshot()

    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
    this.ctx.inferenceRenderer.clear()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape' && this.state.isActive) {
      this.restoreSnapshot()
      this.clearSnapshot()
      this.state.isActive = false
      this.state.startPoint = null
      useToolStore.getState().setMeasurement('')
    }
  }
}
