import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import { vec3Sub, formatAngle } from '@/utils/math3d'
import { rotateSelection } from '@/core/Operations'

type Phase = 'center' | 'startAngle' | 'endAngle'

export class RotateTool extends SnapshotBasedTool {
  readonly id: ToolId = 'rotate'
  readonly name = 'Rotate'
  readonly cursor = 'crosshair'
  readonly statusText = 'Rotate: Click to set rotation center.'

  private phase: Phase = 'center'
  private center: Vec3 | null = null
  private startVector: Vec3 | null = null

  deactivate(): void {
    super.deactivate()
    this.phase = 'center'
    this.center = null
    this.startVector = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const current = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.phase === 'startAngle' && this.center) {
      this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
    } else if (this.phase === 'endAngle' && this.center && this.startVector && this.modelSnapshot) {
      const angle = this.computeAngle(this.center, this.startVector, current)
      const center = this.center
      const ids = this.scene.selection.ids
      this.previewFromSnapshot(m => rotateSelection(m, ids, center, [0, 1, 0], angle))

      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)

      useToolStore.getState().setMeasurement(formatAngle(angle), true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const p = inference.position
    const store = this.scene

    if (this.phase === 'center') {
      if (store.selection.ids.length === 0) {
        useToolStore.getState().setStatusText('Rotate: Select objects first.')
        return
      }
      this.center = p
      this.phase = 'startAngle'
      useToolStore.getState().setStatusText('Rotate: Click to set start of rotation.')
    } else if (this.phase === 'startAngle') {
      this.startVector = vec3Sub(p, this.center!)
      this.saveSnapshot()
      store.pushToHistory('Rotate')
      this.phase = 'endAngle'
      useToolStore.getState().setStatusText('Rotate: Click to set end of rotation.')
    } else if (this.phase === 'endAngle') {
      // Commit: apply final rotation at exact click position
      const angle = this.computeAngle(this.center!, this.startVector!, p)
      const center = this.center!
      const ids = this.scene.selection.ids
      this.previewFromSnapshot(m => rotateSelection(m, ids, center, [0, 1, 0], angle))
      this.clearSnapshot()

      useToolStore.getState().setMeasurement('')
      this.phase = 'center'
      this.center = null
      this.startVector = null
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private computeAngle(center: Vec3, startVec: Vec3, current: Vec3): number {
    const currentVec = vec3Sub(current, center)
    const startAngle = Math.atan2(startVec[2], startVec[0])
    const currentAngle = Math.atan2(currentVec[2], currentVec[0])
    return currentAngle - startAngle
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.restoreSnapshot()
      this.clearSnapshot()
      this.phase = 'center'
      this.center = null
      this.startVector = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
