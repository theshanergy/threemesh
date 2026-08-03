import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Dot, vec3Distance, distancePointToSegment, rayPlaneIntersect } from '@/utils/math3d'
import { commitChain } from '@/core/CommitGeometry'
import { drawingPlaneFromInference, type DrawingPlane } from './drawingPlane'

/** Minimum screen-space spacing between raw samples (px). */
const SAMPLE_SPACING_PX = 3
/** Douglas-Peucker tolerance (screen-equivalent px). */
const SIMPLIFY_TOLERANCE_PX = 2
/** Snap-close radius (screen-equivalent px, matches the inference radius). */
const SNAP_CLOSE_PX = 12

/**
 * Ramer–Douglas–Peucker polyline simplification (iterative). Points are
 * coplanar world points; distance is 3D point-to-segment.
 */
function simplifyDouglasPeucker(points: Vec3[], tolerance: number): Vec3[] {
  if (points.length <= 2) return points
  const keep = new Array<boolean>(points.length).fill(false)
  keep[0] = keep[points.length - 1] = true
  const stack: Array<[number, number]> = [[0, points.length - 1]]
  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!
    let maxDist = -1
    let maxIdx = -1
    for (let i = i0 + 1; i < i1; i++) {
      const d = distancePointToSegment(points[i], points[i0], points[i1])
      if (d > maxDist) {
        maxDist = d
        maxIdx = i
      }
    }
    if (maxDist > tolerance && maxIdx > 0) {
      keep[maxIdx] = true
      stack.push([i0, maxIdx], [maxIdx, i1])
    }
  }
  return points.filter((_, i) => keep[i])
}

/**
 * FreehandTool — mousedown-drag-mouseup draws a polyline stroke. Samples
 * are taken at ≥3px screen spacing, projected onto the drawing plane
 * captured at mousedown (face plane or ground), simplified with
 * Douglas-Peucker (~2px screen-equivalent), and committed as chained edges
 * with per-segment face detection. A stroke ending within the snap radius
 * of its start welds closed (and fills with a face). Escape mid-drag
 * cancels.
 */
export class FreehandTool extends BaseTool {
  readonly id: ToolId = 'freehand'
  readonly name = 'Freehand'
  readonly cursor = 'crosshair'
  readonly statusText = 'Freehand: Click and drag to draw. Release to finish.'

  private drawing = false
  private plane: DrawingPlane | null = null
  private points: Vec3[] = []
  private lastScreen: { x: number; y: number } | null = null
  /** World units per screen pixel at the stroke start. */
  private wpp = 1

  deactivate(): void {
    super.deactivate()
    this.cancelStroke()
  }

  private cancelStroke(): void {
    this.drawing = false
    this.plane = null
    this.points = []
    this.lastScreen = null
    if (this.ctx) this.ctx.sceneSync.clearTemp()
  }

  /** Intersect the mouse ray with the locked drawing plane. */
  private cursorOnPlane(x: number, y: number): Vec3 | null {
    if (!this.plane) return null
    const { width, height } = this.ctx.getCanvasSize()
    const ray = this.getRay(x, y, width, height)
    return (
      rayPlaneIntersect(ray, {
        normal: this.plane.normal,
        constant: -vec3Dot(this.plane.normal, this.plane.origin),
      }) ?? null
    )
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    this.drawing = true
    this.plane = drawingPlaneFromInference(inference, this.getEditModel())
    this.points = [inference.position]
    this.lastScreen = pos
    this.wpp = this.worldPerPixel(inference.position)
    this.ctx.inferenceRenderer.clear()
    useToolStore.getState().setStatusText('Freehand: Drag to draw. Release to finish, Escape to cancel.')
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (!this.drawing) {
      const inference = this.computeInferenceAt(pos.x, pos.y)
      this.ctx.inferenceRenderer.clear()
      if (inference.type !== 'none') {
        this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
      }
      return
    }

    if (!this.lastScreen) return
    const dx = pos.x - this.lastScreen.x
    const dy = pos.y - this.lastScreen.y
    if (Math.hypot(dx, dy) < SAMPLE_SPACING_PX) return

    const world = this.cursorOnPlane(pos.x, pos.y)
    if (!world) return
    this.points.push(world)
    this.lastScreen = pos

    // Redraw the stroke preview.
    this.ctx.sceneSync.clearTemp()
    for (let i = 0; i < this.points.length - 1; i++) {
      this.ctx.sceneSync.addTempLine(this.points[i], this.points[i + 1])
    }
  }

  onMouseUp(e: MouseEvent): void {
    if (e.button !== 0 || !this.drawing) return

    const raw = this.points
    this.drawing = false
    this.plane = null
    this.lastScreen = null
    this.points = []
    this.ctx.sceneSync.clearTemp()

    if (raw.length >= 2) {
      let pts = simplifyDouglasPeucker(raw, SIMPLIFY_TOLERANCE_PX * this.wpp)

      // Snap-close: a stroke ending within the snap radius of its start
      // welds onto the start vertex, closing the loop (SketchUp-style).
      if (pts.length >= 3 && vec3Distance(pts[pts.length - 1], pts[0]) <= SNAP_CLOSE_PX * this.wpp) {
        pts = [...pts.slice(0, -1), pts[0]]
      }

      const store = useSceneStore.getState()
      let committed = false
      this.applyEdit(model => {
        const res = commitChain(model, pts)
        committed = res.changed
        return res.model
      })
      if (committed) store.pushToHistory('Draw Freehand')
    }

    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.cancelStroke()
      this.ctx.inferenceRenderer.clear()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
