import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import {
  vec3Sub,
  vec3Add,
  vec3Scale,
  vec3Dot,
  vec3Normalize,
  vec3Length,
  formatAngle,
  buildPlaneAxes,
} from '@/utils/math3d'
import { rotateSelection, copyRotateSelection } from '@/core/Operations'
import { raycastModel } from '@/core/InferenceEngine'
import { unitlessValue, type ParsedMeasurement } from '@/utils/measurement'

type Phase = 'center' | 'startAngle' | 'endAngle'

const SNAP_STEP = (15 * Math.PI) / 180

export class RotateTool extends SnapshotBasedTool {
  readonly id: ToolId = 'rotate'
  readonly name = 'Rotate'
  readonly cursor = 'crosshair'
  readonly statusText = 'Rotate: Click to set rotation center (plane follows the hovered face). Ctrl = copy, Shift = 15° snap.'

  private phase: Phase = 'center'
  private center: Vec3 | null = null
  /** Rotation axis = protractor plane normal (from the hovered face). */
  private axis: Vec3 = [0, 1, 0]
  private xAxis: Vec3 = [1, 0, 0]
  private yAxis: Vec3 = [0, 0, -1]
  /** In-plane angle of the reference (second click) direction. */
  private startAngle = 0
  /** Plane normal inferred from the face under the cursor while hovering. */
  private hoverAxis: Vec3 = [0, 1, 0]
  /** Ctrl held → rotate a copy, leave the original. */
  private copyMode = false
  /** Angle of the current preview. */
  private lastAngle = 0
  /** Ids of the copies created by the latest copy preview. */
  private lastCopyIds: string[] = []
  /** Params retained after a plain-rotate commit so a typed angle can re-apply it. */
  private lastCommit: { ids: string[]; center: Vec3; axis: Vec3; historyRevision: number } | null = null
  /** Params retained after a copy-rotate commit for typed angles and Nx / N/ arrays. */
  private lastCopyCommit: { ids: string[]; center: Vec3; axis: Vec3; angle: number; historyRevision: number } | null = null

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision ?? this.lastCopyCommit?.historyRevision)
  }

  deactivate(): void {
    if (this.phase === 'endAngle') this.restoreSnapshot()
    super.deactivate()
    this.resetOperation()
    this.lastCommit = null
    this.lastCopyCommit = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.phase === 'center') {
      // Infer the protractor plane from the face under the cursor
      // (ground-plane fallback). The axis is the face normal.
      this.hoverAxis = this.inferPlaneNormal(pos.x, pos.y) ?? [0, 1, 0]
      this.drawProtractor(inference.position, this.hoverAxis)
    } else if (this.phase === 'startAngle' && this.center) {
      const current = this.projectToPlane(inference.position)
      this.drawProtractor(this.center, this.axis)
      this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)
    } else if (this.phase === 'endAngle' && this.center && this.modelSnapshot) {
      this.copyMode = e.ctrlKey
      const current = this.projectToPlane(inference.position)
      let angle = this.computeAngle(current)
      if (e.shiftKey) angle = Math.round(angle / SNAP_STEP) * SNAP_STEP
      this.previewAngle(angle)

      this.drawProtractor(this.center, this.axis)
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
      // Lock the rotation plane from the face at the click position. When the
      // click ray misses a face (e.g. the center snapped to a corner vertex),
      // keep the plane inferred while hovering.
      this.axis = this.inferPlaneNormal(pos.x, pos.y) ?? this.hoverAxis
      const { xAxis, yAxis } = buildPlaneAxes(this.axis)
      this.xAxis = xAxis
      this.yAxis = yAxis
      this.center = p
      this.phase = 'startAngle'
      this.lastCommit = null
      this.lastCopyCommit = null
      useToolStore.getState().setStatusText('Rotate: Click to set start of rotation.')
    } else if (this.phase === 'startAngle') {
      const projected = this.projectToPlane(p)
      const v = vec3Sub(projected, this.center!)
      if (vec3Length(v) < 1e-6) return
      this.startAngle = Math.atan2(vec3Dot(v, this.yAxis), vec3Dot(v, this.xAxis))
      this.saveSnapshot()
      this.lastAngle = 0
      this.phase = 'endAngle'
      this.copyMode = e.ctrlKey
      this.tool.setMeasurement('', true)
      useToolStore.getState().setStatusText('Rotate: Click to set end of rotation. Ctrl = copy, Shift = 15° snap.')
    } else if (this.phase === 'endAngle') {
      // Commit: apply final rotation at exact click position
      this.copyMode = e.ctrlKey
      const current = this.projectToPlane(p)
      let angle = this.computeAngle(current)
      if (e.shiftKey) angle = Math.round(angle / SNAP_STEP) * SNAP_STEP

      if (this.modelSnapshot && Math.abs(angle) > 1e-6) {
        this.previewAngle(angle)
        this.commitPreviewedAngle(angle)
      } else {
        // Zero rotation — discard any preview, no history entry
        this.restoreSnapshot()
      }
      this.clearSnapshot()

      useToolStore.getState().setMeasurement('')
      this.resetOperation()
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    // Rotational arrays: Nx repeats the committed copy-angle, N/ divides it.
    if (parsed.kind === 'repeat' || parsed.kind === 'divide') {
      return this.applyArray(parsed.kind, parsed.n)
    }

    // Angle: plain number in degrees. Typed lengths ('3m' etc.) don't apply.
    if (parsed.kind !== 'length' || parsed.explicitUnit) return false
    const radians = (unitlessValue(parsed.value) * Math.PI) / 180
    if (!Number.isFinite(radians) || Math.abs(radians) < 1e-8) return false

    // Mid-operation (end-angle phase): commit at the exact typed angle
    if (this.phase === 'endAngle' && this.center && this.modelSnapshot) {
      this.previewAngle(radians)
      this.commitPreviewedAngle(radians)
      this.clearSnapshot()

      this.resetOperation()
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement(formatAngle(radians))
      useToolStore.getState().setStatusText(this.statusText)
      return true
    }

    // Just committed a copy-rotate: re-apply at the exact typed angle
    if (this.lastCopyCommit) {
      const { ids, center, axis, historyRevision } = this.lastCopyCommit
      let copyIds: string[] = []
      const ok = this.reapplyLastCommit(historyRevision, 'Copy Rotate', base => {
        const r = copyRotateSelection(base, ids, center, axis, radians)
        copyIds = r.newIds
        return r.model
      })
      if (!ok) return false
      if (copyIds.length > 0) this.scene.setSelection(copyIds)
      this.lastCopyCommit = { ids, center, axis, angle: radians, historyRevision }
      useToolStore.getState().setMeasurement(formatAngle(radians))
      return true
    }

    // Just committed: re-apply the rotation at the exact typed angle
    if (this.lastCommit) {
      const { ids, center, axis, historyRevision } = this.lastCommit
      const ok = this.reapplyLastCommit(historyRevision, 'Rotate', base =>
        rotateSelection(base, ids, center, axis, radians))
      if (!ok) return false
      useToolStore.getState().setMeasurement(formatAngle(radians))
      return true
    }

    return false
  }

  onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Control' && this.phase === 'endAngle') {
      this.copyMode = true
      this.previewAngle(this.lastAngle)
      return
    }
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.lastCommit = null
      this.lastCopyCommit = null
      this.restoreSnapshot()
      this.clearSnapshot()
      this.resetOperation()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  onKeyUp(e: KeyboardEvent): void {
    super.onKeyUp(e)
    if (e.key === 'Control' && this.phase === 'endAngle') {
      this.copyMode = false
      this.previewAngle(this.lastAngle)
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  /** Face normal under the cursor, or null when no face is hit. */
  private inferPlaneNormal(x: number, y: number): Vec3 | null {
    const { width, height } = this.ctx.getCanvasSize()
    const model = this.getEditModel()
    const ray = this.getRay(x, y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, x, y)
    if (hit?.type === 'face') {
      const face = model.faces[hit.id]
      if (face) {
        const n = vec3Normalize(face.normal as Vec3)
        if (vec3Length(n) > 0.5) return n
      }
    }
    return null
  }

  /** Project a world point into the rotation plane through the center. */
  private projectToPlane(p: Vec3): Vec3 {
    if (!this.center) return p
    const d = vec3Dot(vec3Sub(p, this.center), this.axis)
    return vec3Sub(p, vec3Scale(this.axis, d))
  }

  /** Signed in-plane angle between the start direction and the current point. */
  private computeAngle(current: Vec3): number {
    const v = vec3Sub(current, this.center!)
    const cur = Math.atan2(vec3Dot(v, this.yAxis), vec3Dot(v, this.xAxis))
    let a = cur - this.startAngle
    // Wrap into (-π, π]
    while (a <= -Math.PI) a += 2 * Math.PI
    while (a > Math.PI) a -= 2 * Math.PI
    return a
  }

  /** Preview the rotation (plain or copy) at the given angle. */
  private previewAngle(angle: number): void {
    if (!this.modelSnapshot || !this.center) return
    const center = this.center
    const axis = this.axis
    const ids = this.scene.selection.ids
    if (this.copyMode) {
      this.previewFromSnapshot(m => {
        const r = copyRotateSelection(m, ids, center, axis, angle)
        this.lastCopyIds = r.newIds
        return r.model
      })
    } else {
      this.previewFromSnapshot(m => rotateSelection(m, ids, center, axis, angle))
    }
    this.lastAngle = angle
  }

  /** Push history for the angle already applied by previewAngle. */
  private commitPreviewedAngle(angle: number): void {
    const ids = [...this.scene.selection.ids]
    const center = this.center!
    const axis = this.axis
    // historyRevision is re-read via this.scene AFTER the push — state snapshots
    // returned by getState() are immutable.
    if (this.copyMode) {
      this.scene.pushToHistory('Copy Rotate')
      if (this.lastCopyIds.length > 0) this.scene.setSelection(this.lastCopyIds)
      this.lastCopyCommit = { ids, center, axis, angle, historyRevision: this.scene.historyRevision }
      this.lastCommit = null
    } else {
      this.scene.pushToHistory('Rotate')
      this.lastCommit = { ids, center, axis, historyRevision: this.scene.historyRevision }
      this.lastCopyCommit = null
    }
  }

  /**
   * Nx: n copies at 1..n multiples of the committed angle.
   * N/: n copies dividing the angle — at k*angle/n for k = 1..n.
   */
  private applyArray(kind: 'repeat' | 'divide', n: number): boolean {
    if (!this.lastCopyCommit || n < 1) return false
    const { ids, center, axis, angle, historyRevision } = this.lastCopyCommit
    let copyIds: string[] = []
    const ok = this.reapplyLastCommit(historyRevision, kind === 'repeat' ? 'Rotate Array' : 'Rotate Divide', base => {
      let m = base
      copyIds = []
      for (let k = 1; k <= n; k++) {
        const step = kind === 'repeat' ? angle * k : (angle * k) / n
        const r = copyRotateSelection(m, ids, center, axis, step)
        m = r.model
        copyIds.push(...r.newIds)
      }
      return m
    })
    if (!ok) return false
    if (copyIds.length > 0) this.scene.setSelection(copyIds)
    useToolStore.getState().setMeasurement(kind === 'repeat' ? `${n}x` : `/${n}`)
    return true
  }

  /** Draw the protractor: oriented circle + 15° tick marks + center point. */
  private drawProtractor(center: Vec3, normal: Vec3): void {
    const r = Math.max(this.worldPerPixel(center) * 70, 1e-4)
    const { xAxis, yAxis } = buildPlaneAxes(normal)
    this.ctx.sceneSync.addTempCircle(center, r, 48, 0x1a73e8, normal)
    for (let i = 0; i < 24; i++) {
      const a = i * SNAP_STEP
      const dir = vec3Add(vec3Scale(xAxis, Math.cos(a)), vec3Scale(yAxis, Math.sin(a)))
      const inner = i % 6 === 0 ? 0.78 : 0.9
      this.ctx.sceneSync.addTempLine(
        vec3Add(center, vec3Scale(dir, r * inner)),
        vec3Add(center, vec3Scale(dir, r)),
        0x1a73e8,
      )
    }
    this.ctx.sceneSync.addTempPoint(center, 0x00cc44, this.worldPerPixel(center) * 3)
  }

  private resetOperation(): void {
    this.phase = 'center'
    this.center = null
    this.startAngle = 0
    this.lastAngle = 0
    this.copyMode = false
    this.lastCopyIds = []
  }
}
