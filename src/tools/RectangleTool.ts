import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { formatLength } from '@/utils/math3d'
import { commitLoop } from '@/core/CommitGeometry'
import { drawingPlaneFromInference, projectToDrawingPlane, toPlaneCoords, fromPlaneCoords, type DrawingPlane } from './drawingPlane'
import type { ParsedMeasurement } from '@/utils/measurement'

/** Params retained after a commit so typed dimensions can re-apply it. */
interface RectCommit {
  plane: DrawingPlane
  start: Vec3
  /** Signed in-plane extents of the committed rectangle. */
  du: number
  dv: number
  historyRevision: number
}

export class RectangleTool extends BaseTool {
  readonly id: ToolId = 'rectangle'
  readonly name = 'Rectangle'
  readonly cursor = 'crosshair'
  readonly statusText = 'Rectangle: Click to set first corner.'

  private startPoint: Vec3 | null = null
  private currentPoint: Vec3 | null = null
  private plane: DrawingPlane | null = null
  private lastCommit: RectCommit | null = null

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision)
  }

  deactivate(): void {
    super.deactivate()
    this.startPoint = null
    this.currentPoint = null
    this.plane = null
    this.lastCommit = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    this.currentPoint = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.startPoint && this.plane) {
      this.currentPoint = projectToDrawingPlane(this.plane, inference.position)
      this.drawPreview(this.startPoint, this.currentPoint)
      const [u1, v1] = toPlaneCoords(this.plane, this.startPoint)
      const [u2, v2] = toPlaneCoords(this.plane, this.currentPoint)
      useToolStore.getState().setMeasurement(`${formatLength(Math.abs(u2 - u1))} × ${formatLength(Math.abs(v2 - v1))}`, true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.startPoint ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    if (!this.startPoint) {
      this.lastCommit = null
      this.currentPoint = null
      this.tool.setMeasurement('', true)
      this.startPoint = inference.position
      this.plane = drawingPlaneFromInference(inference, this.getEditModel())
      useToolStore.getState().setStatusText('Rectangle: Click to set opposite corner.')
    } else if (this.plane) {
      this.commitRectangle(this.startPoint, projectToDrawingPlane(this.plane, inference.position))
      this.startPoint = null
      this.currentPoint = null
      this.plane = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private drawPreview(p1: Vec3, p2: Vec3): void {
    const corners = this.getRectCorners(p1, p2)
    // Draw 4 outline edges
    for (let i = 0; i < 4; i++) {
      this.ctx.sceneSync.addTempLine(corners[i], corners[(i + 1) % 4])
    }
    // Fill preview
    this.ctx.sceneSync.addTempPolygon(corners, 0x1a73e8, 0.1)
    this.ctx.sceneSync.addTempPoint(p1, 0x00cc44)
    this.ctx.sceneSync.addTempPoint(p2, 0x1a73e8)
  }

  private getRectCorners(p1: Vec3, p2: Vec3): Vec3[] {
    return RectangleTool.rectCorners(this.plane!, p1, p2)
  }

  private static rectCorners(plane: DrawingPlane, p1: Vec3, p2: Vec3): Vec3[] {
    // Axis-aligned rectangle in the drawing plane's local axes. CCW in
    // (xAxis, yAxis) coordinates so the face normal matches the plane normal.
    const [u1, v1] = toPlaneCoords(plane, p1)
    const [u2, v2] = toPlaneCoords(plane, p2)
    const uMin = Math.min(u1, u2), uMax = Math.max(u1, u2)
    const vMin = Math.min(v1, v2), vMax = Math.max(v1, v2)
    return [
      fromPlaneCoords(plane, uMin, vMin),
      fromPlaneCoords(plane, uMax, vMin),
      fromPlaneCoords(plane, uMax, vMax),
      fromPlaneCoords(plane, uMin, vMax),
    ]
  }

  private commitRectangle(p1: Vec3, p2: Vec3): void {
    // Reject zero-area rectangles: both in-plane extents must be non-zero.
    const plane = this.plane!
    const [u1, v1] = toPlaneCoords(plane, p1)
    const [u2, v2] = toPlaneCoords(plane, p2)
    if (Math.abs(u2 - u1) < 1e-4 || Math.abs(v2 - v1) < 1e-4) return
    const corners = RectangleTool.rectCorners(plane, p1, p2)

    const store = useSceneStore.getState()

    // Integrate with existing geometry: split crossed edges, dedupe edges,
    // subdivide/create faces via face detection.
    this.applyEdit(m => commitLoop(m, corners).model)
    store.pushToHistory('Draw Rectangle')

    // Retain params so typed dimensions can re-apply this commit
    this.lastCommit = {
      plane,
      start: p1,
      du: u2 - u1,
      dv: v2 - v1,
      historyRevision: useSceneStore.getState().historyRevision,
    }

    this.ctx.sceneSync.clearTemp()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.lastCommit = null
      this.startPoint = null
      this.currentPoint = null
      this.plane = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    if (parsed.kind !== 'length' && parsed.kind !== 'pair') return false

    /**
     * Resolve new signed extents from typed values: magnitude comes from the
     * typed value, direction from the current/committed drag (negative input
     * reverses). A single value sets the width (u) and keeps the depth (v).
     */
    const resolve = (du: number, dv: number): [number, number] | null => {
      const su = du < 0 ? -1 : 1
      const sv = dv < 0 ? -1 : 1
      let newDu: number
      let newDv: number
      if (parsed.kind === 'pair') {
        newDu = su * parsed.a
        newDv = sv * parsed.b
      } else {
        newDu = su * parsed.value
        newDv = dv
      }
      if (Math.abs(newDu) < 1e-4 || Math.abs(newDv) < 1e-4) return null
      return [newDu, newDv]
    }

    // Mid-operation: first corner placed — commit at the typed dimensions
    if (this.startPoint && this.plane) {
      const plane = this.plane
      const [u1, v1] = toPlaneCoords(plane, this.startPoint)
      const [u2, v2] = this.currentPoint ? toPlaneCoords(plane, this.currentPoint) : [u1, v1]
      const ext = resolve(u2 - u1, v2 - v1)
      if (!ext) return false
      const p2 = fromPlaneCoords(plane, u1 + ext[0], v1 + ext[1])
      this.commitRectangle(this.startPoint, p2)
      this.startPoint = null
      this.currentPoint = null
      this.plane = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
      return true
    }

    // Just committed: re-apply with the typed dimensions
    if (this.lastCommit) {
      const { plane, start, du, dv, historyRevision } = this.lastCommit
      const ext = resolve(du, dv)
      if (!ext) return false
      const [u1, v1] = toPlaneCoords(plane, start)
      const p2 = fromPlaneCoords(plane, u1 + ext[0], v1 + ext[1])
      const corners = RectangleTool.rectCorners(plane, start, p2)
      const ok = this.reapplyLastCommit(historyRevision, 'Draw Rectangle', base => commitLoop(base, corners).model)
      if (!ok) return false
      this.lastCommit = { plane, start, du: ext[0], dv: ext[1], historyRevision }
      useToolStore.getState().setMeasurement(`${formatLength(Math.abs(ext[0]))} × ${formatLength(Math.abs(ext[1]))}`)
      return true
    }

    return false
  }
}
