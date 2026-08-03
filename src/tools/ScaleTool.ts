import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance } from '@/utils/math3d'
import { scaleSelection, getSelectionBounds } from '@/core/Operations'

type Phase = 'start' | 'drag'

export class ScaleTool extends SnapshotBasedTool {
  readonly id: ToolId = 'scale'
  readonly name = 'Scale'
  readonly cursor = 'crosshair'
  readonly statusText = 'Scale: Click and drag to scale selection.'

  private phase: Phase = 'start'
  private center: Vec3 | null = null
  private startDist = 0

  deactivate(): void {
    super.deactivate()
    this.phase = 'start'
    this.center = null
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const store = this.scene
    if (store.selection.ids.length === 0) {
      useToolStore.getState().setStatusText('Scale: Select objects first.')
      return
    }

    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const bounds = getSelectionBounds(store.model, store.selection.ids)
    this.center = bounds?.center ?? inference.position
    this.startDist = vec3Distance(this.center, inference.position)
    if (this.startDist < 1e-6) this.startDist = 1

    this.saveSnapshot()
    store.pushToHistory('Scale')
    this.phase = 'drag'
    useToolStore.getState().setStatusText('Scale: Drag to scale.')
  }

  onMouseMove(e: MouseEvent): void {
    if (this.phase !== 'drag' || !this.center || !this.modelSnapshot) return

    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const currentDist = vec3Distance(this.center, inference.position)
    const scaleFactor = currentDist / this.startDist
    const center = this.center
    const ids = this.scene.selection.ids
    this.previewFromSnapshot(m => scaleSelection(m, ids, center, scaleFactor, scaleFactor, scaleFactor))

    useToolStore.getState().setMeasurement(`×${scaleFactor.toFixed(3)}`, true)
  }

  onMouseUp(_e: MouseEvent): void {
    if (this.phase !== 'drag') return
    this.phase = 'start'
    this.center = null
    this.clearSnapshot()
    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape' && this.phase === 'drag') {
      this.restoreSnapshot()
      this.clearSnapshot()
      this.phase = 'start'
      this.center = null
      useToolStore.getState().setMeasurement('')
    }
  }
}
