import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { formatLength } from '@/utils/math3d'
import { commitLoop } from '@/core/CommitGeometry'
import {
  drawingPlaneFromInference,
  projectToDrawingPlane,
  toPlaneCoords,
  fromPlaneCoords,
  type DrawingPlane,
} from './drawingPlane'
import type { ParsedMeasurement } from '@/utils/measurement'

/** Params retained after a commit so a typed width can re-apply it. */
interface RotRectCommit {
  plane: DrawingPlane
  a: Vec3
  b: Vec3
  width: number
  historyRevision: number
}

/**
 * RotatedRectangleTool — click 1 sets the first corner (and captures the
 * drawing plane), click 2 sets the second corner (base edge direction and
 * length, any direction in the plane — including off-axis), click 3 sets
 * the width as the perpendicular in-plane offset. VCB: typed length after
 * click 1 sets the base edge; typed value in the width phase sets the
 * width (negative flips sides); post-commit typed value re-applies width.
 */
export class RotatedRectangleTool extends BaseTool {
  readonly id: ToolId = 'rotatedrectangle'
  readonly name = 'Rotated Rectangle'
  readonly cursor = 'crosshair'
  readonly statusText = 'Rotated Rectangle: Click to set first corner.'

  private phase: 'first' | 'second' | 'width' = 'first'
  private plane: DrawingPlane | null = null
  private pointA: Vec3 | null = null
  private pointB: Vec3 | null = null
  private currentPoint: Vec3 | null = null
  /** Sign/magnitude of the last previewed width. */
  private lastWidth = 0
  private lastCommit: RotRectCommit | null = null

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision)
  }

  deactivate(): void {
    super.deactivate()
    this.reset()
    this.lastCommit = null
  }

  private reset(): void {
    this.phase = 'first'
    this.plane = null
    this.pointA = null
    this.pointB = null
    this.currentPoint = null
    this.lastWidth = 0
    this.axisLock = 'none'
  }

  /**
   * The four rectangle corners for base edge a→b and signed width w
   * (perpendicular offset in-plane; positive = 90° CCW from a→b in the
   * plane's u,v basis). Corners are ordered CCW so the face normal matches
   * the drawing plane normal.
   */
  private static corners(plane: DrawingPlane, a: Vec3, b: Vec3, w: number): Vec3[] | null {
    const [au, av] = toPlaneCoords(plane, a)
    const [bu, bv] = toPlaneCoords(plane, b)
    const len = Math.hypot(bu - au, bv - av)
    if (len < 1e-6) return null
    // Unit base direction and its in-plane perpendicular (rot 90° CCW).
    const tu = (bu - au) / len
    const tv = (bv - av) / len
    const pu = -tv
    const pv = tu
    const c3 = fromPlaneCoords(plane, bu + w * pu, bv + w * pv)
    const c4 = fromPlaneCoords(plane, au + w * pu, av + w * pv)
    // CCW ordering for either sign of w.
    return w >= 0 ? [a, b, c3, c4] : [a, c4, c3, b]
  }

  /** Signed perpendicular distance of a point from the base line a→b. */
  private widthTo(point: Vec3): number {
    const plane = this.plane!
    const [au, av] = toPlaneCoords(plane, this.pointA!)
    const [bu, bv] = toPlaneCoords(plane, this.pointB!)
    const [u, v] = toPlaneCoords(plane, point)
    const len = Math.hypot(bu - au, bv - av)
    if (len < 1e-6) return 0
    const pu = -(bv - av) / len
    const pv = (bu - au) / len
    return (u - au) * pu + (v - av) * pv
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const anchor = this.phase === 'width' ? this.pointB : this.pointA
    const inference = this.computeInferenceAt(pos.x, pos.y, anchor ?? undefined)
    if (inference.type === 'none') return

    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.phase === 'second' && this.plane && this.pointA) {
      this.currentPoint = projectToDrawingPlane(this.plane, inference.position)
      this.ctx.sceneSync.addTempLine(this.pointA, this.currentPoint, 0x888888)
      this.ctx.sceneSync.addTempPoint(this.pointA, 0x00cc44)
      const [au, av] = toPlaneCoords(this.plane, this.pointA)
      const [u, v] = toPlaneCoords(this.plane, this.currentPoint)
      useToolStore.getState().setMeasurement(formatLength(Math.hypot(u - au, v - av)), true)
    } else if (this.phase === 'width' && this.plane && this.pointA && this.pointB) {
      this.currentPoint = projectToDrawingPlane(this.plane, inference.position)
      const w = this.widthTo(this.currentPoint)
      this.lastWidth = w
      const corners = RotatedRectangleTool.corners(this.plane, this.pointA, this.pointB, w)
      if (corners) {
        for (let i = 0; i < 4; i++) {
          this.ctx.sceneSync.addTempLine(corners[i], corners[(i + 1) % 4])
        }
        this.ctx.sceneSync.addTempPolygon(corners, 0x1a73e8, 0.1)
      }
      this.ctx.sceneSync.addTempPoint(this.pointA, 0x00cc44)
      this.ctx.sceneSync.addTempPoint(this.pointB, 0x00cc44)
      useToolStore.getState().setMeasurement(formatLength(Math.abs(w)), true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, anchor ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const anchor = this.phase === 'width' ? this.pointB : this.pointA
    const inference = this.computeInferenceAt(pos.x, pos.y, anchor ?? undefined)
    if (inference.type === 'none') return

    if (this.phase === 'first') {
      this.lastCommit = null
      this.pointA = inference.position
      this.plane = drawingPlaneFromInference(inference, this.getEditModel())
      this.phase = 'second'
      useToolStore.getState().setStatusText('Rotated Rectangle: Click to set the base edge end.')
    } else if (this.phase === 'second' && this.plane && this.pointA) {
      const b = projectToDrawingPlane(this.plane, inference.position)
      const [au, av] = toPlaneCoords(this.plane, this.pointA)
      const [bu, bv] = toPlaneCoords(this.plane, b)
      if (Math.hypot(bu - au, bv - av) < 1e-4) return
      this.pointB = b
      this.phase = 'width'
      this.tool.setMeasurement('', true)
      useToolStore.getState().setStatusText('Rotated Rectangle: Click to set the width.')
    } else if (this.phase === 'width' && this.plane && this.pointA && this.pointB) {
      const w = this.widthTo(projectToDrawingPlane(this.plane, inference.position))
      this.commitRect(w)
    }
  }

  private commitRect(w: number): void {
    if (!this.plane || !this.pointA || !this.pointB) return
    if (Math.abs(w) < 1e-4) return
    const corners = RotatedRectangleTool.corners(this.plane, this.pointA, this.pointB, w)
    if (!corners) return

    const store = useSceneStore.getState()
    this.applyEdit(m => commitLoop(m, corners).model)
    store.pushToHistory('Draw Rotated Rectangle')

    this.lastCommit = {
      plane: this.plane,
      a: this.pointA,
      b: this.pointB,
      width: w,
      historyRevision: useSceneStore.getState().historyRevision,
    }

    this.ctx.sceneSync.clearTemp()
    this.reset()
    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    if (parsed.kind !== 'length') return false

    // Base-edge phase: typed length places B along the current direction.
    if (this.phase === 'second' && this.plane && this.pointA) {
      const len = parsed.value
      if (Math.abs(len) < 1e-4 || !this.currentPoint) return false
      const [au, av] = toPlaneCoords(this.plane, this.pointA)
      const [u, v] = toPlaneCoords(this.plane, this.currentPoint)
      const d = Math.hypot(u - au, v - av)
      if (d < 1e-6) return false
      // Negative length reverses the direction.
      const s = len / d
      this.pointB = fromPlaneCoords(this.plane, au + (u - au) * s, av + (v - av) * s)
      this.phase = 'width'
      useToolStore.getState().setMeasurement(formatLength(Math.abs(len)), true)
      useToolStore.getState().setStatusText('Rotated Rectangle: Click to set the width.')
      return true
    }

    // Width phase: typed value = width. Magnitude from the typed value,
    // side from the current preview; negative input flips sides.
    if (this.phase === 'width' && this.plane && this.pointA && this.pointB) {
      const sign = (this.lastWidth < 0 ? -1 : 1) * (parsed.value < 0 ? -1 : 1)
      const w = sign * Math.abs(parsed.value)
      if (Math.abs(w) < 1e-4) return false
      this.commitRect(w)
      return true
    }

    // Just committed: re-apply with the typed width.
    if (this.lastCommit) {
      const { plane, a, b, width, historyRevision } = this.lastCommit
      const sign = (width < 0 ? -1 : 1) * (parsed.value < 0 ? -1 : 1)
      const w = sign * Math.abs(parsed.value)
      if (Math.abs(w) < 1e-4) return false
      const corners = RotatedRectangleTool.corners(plane, a, b, w)
      if (!corners) return false
      const ok = this.reapplyLastCommit(historyRevision, 'Draw Rotated Rectangle', base => commitLoop(base, corners).model)
      if (!ok) return false
      this.lastCommit = { plane, a, b, width: w, historyRevision }
      useToolStore.getState().setMeasurement(formatLength(Math.abs(w)))
      return true
    }

    return false
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.lastCommit = null
      this.reset()
      this.ctx.sceneSync.clearTemp()
      this.ctx.inferenceRenderer.clear()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
