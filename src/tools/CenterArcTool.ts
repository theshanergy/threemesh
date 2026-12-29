import type { ToolId, Vec3, SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { unitlessValue, type ParsedMeasurement } from '@/utils/measurement'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Dot, formatLength, formatAngle, rayPlaneIntersect } from '@/utils/math3d'
import { commitChain, commitLoop } from '@/core/CommitGeometry'
import {
  drawingPlaneFromInference,
  projectToDrawingPlane,
  toPlaneCoords,
  fromPlaneCoords,
  type DrawingPlane,
} from './drawingPlane'

const SEGMENTS = 16
const TWO_PI = Math.PI * 2

/** Wrap an angle into [0, 2π). */
function wrapAngle(a: number): number {
  return ((a % TWO_PI) + TWO_PI) % TWO_PI
}

/** Params retained after a commit so a typed angle can re-apply it. */
interface CenterArcCommit {
  plane: DrawingPlane
  center: Vec3
  start: Vec3
  radius: number
  startAngle: number
  sweep: number
  historyRevision: number
}

/**
 * CenterArcTool — classic SketchUp Arc: click the center, click the start
 * point (radius + start angle, in the plane captured at the center click),
 * then click the end angle. The arc sweeps from the start direction toward
 * the cursor at the same radius. VCB: radius in the start phase, angle in
 * degrees in the sweep phase. PieTool (below) additionally closes the wedge
 * with two radius edges so a face fills it.
 */
export class CenterArcTool extends BaseTool {
  readonly id: ToolId = 'arccenter'
  readonly name: string = 'Arc'
  readonly cursor = 'crosshair'
  readonly statusText: string = 'Arc: Click to place the center point.'

  /** Pie variant closes the wedge with center→start / center→end edges. */
  protected readonly pie: boolean = false

  private phase: 'center' | 'start' | 'sweep' = 'center'
  private plane: DrawingPlane | null = null
  private center: Vec3 | null = null
  private startPoint: Vec3 | null = null
  private radius = 0
  private startAngle = 0
  /** Unwrapped sweep of the last preview (radians, signed). */
  private lastSweep = 0
  /** Last previewed in-plane radius direction (unit u,v) for typed radius. */
  private lastDir: [number, number] = [1, 0]
  private lastCommit: CenterArcCommit | null = null

  private get label(): string {
    return this.pie ? 'Pie' : 'Arc'
  }

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision)
  }

  deactivate(): void {
    super.deactivate()
    this.reset()
    this.lastCommit = null
  }

  private reset(): void {
    this.phase = 'center'
    this.plane = null
    this.center = null
    this.startPoint = null
    this.radius = 0
    this.startAngle = 0
    this.lastSweep = 0
    this.lastDir = [1, 0]
    this.axisLock = 'none'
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

  /**
   * Sweep angle to the cursor, unwrapped to continue the previously
   * previewed sweep (so crossing the start direction doesn't flip the arc
   * to the long way around).
   */
  private sweepToCursor(cursor: Vec3): number {
    const plane = this.plane!
    const [cu, cv] = toPlaneCoords(plane, this.center!)
    const [u, v] = toPlaneCoords(plane, projectToDrawingPlane(plane, cursor))
    if (Math.hypot(u - cu, v - cv) < 1e-6) return this.lastSweep
    const cursorAngle = Math.atan2(v - cv, u - cu)
    const raw = wrapAngle(cursorAngle - this.startAngle)
    // Two representatives: CCW in [0, 2π) and CW in (−2π, 0].
    const ccw = raw
    const cw = raw - TWO_PI
    return Math.abs(ccw - this.lastSweep) <= Math.abs(cw - this.lastSweep) ? ccw : cw
  }

  /** Arc polyline for the given params; point 0 lands exactly on `start`. */
  private arcPoints(plane: DrawingPlane, center: Vec3, start: Vec3, radius: number, startAngle: number, sweep: number): Vec3[] {
    const [cu, cv] = toPlaneCoords(plane, center)
    const points: Vec3[] = []
    for (let i = 0; i <= SEGMENTS; i++) {
      const a = startAngle + sweep * (i / SEGMENTS)
      points.push(fromPlaneCoords(plane, cu + Math.cos(a) * radius, cv + Math.sin(a) * radius))
    }
    points[0] = start
    return points
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (this.phase === 'sweep' && this.plane && this.center && this.startPoint) {
      const cursor = this.cursorOnPlane(pos.x, pos.y)
      if (!cursor) return
      this.ctx.sceneSync.clearTemp()
      this.ctx.inferenceRenderer.clear()

      const sweep = this.sweepToCursor(cursor)
      this.lastSweep = sweep
      const points = this.arcPoints(this.plane, this.center, this.startPoint, this.radius, this.startAngle, sweep)
      for (let i = 0; i < points.length - 1; i++) {
        this.ctx.sceneSync.addTempLine(points[i], points[i + 1])
      }
      // Radius reference lines center→start and center→arc-end.
      this.ctx.sceneSync.addTempLine(this.center, points[0], 0x888888)
      this.ctx.sceneSync.addTempLine(this.center, points[points.length - 1], 0x888888)
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
      useToolStore.getState().setMeasurement(formatAngle(sweep), true)
      return
    }

    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.phase === 'start' && this.plane && this.center) {
      const current = projectToDrawingPlane(this.plane, inference.position)
      const [cu, cv] = toPlaneCoords(this.plane, this.center)
      const [u, v] = toPlaneCoords(this.plane, current)
      const r = Math.hypot(u - cu, v - cv)
      if (r > 1e-6) this.lastDir = [(u - cu) / r, (v - cv) / r]
      this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      useToolStore.getState().setMeasurement(formatLength(r), true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.center ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)

    if (this.phase === 'sweep') {
      if (!this.plane || !this.center || !this.startPoint) return
      const cursor = this.cursorOnPlane(pos.x, pos.y)
      if (!cursor) return
      const sweep = this.sweepToCursor(cursor)
      if (Math.abs(sweep) < 1e-6) return
      this.commitArc(sweep)
      return
    }

    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    if (this.phase === 'center') {
      this.lastCommit = null
      this.tool.setMeasurement('', true)
      this.center = inference.position
      this.plane = drawingPlaneFromInference(inference, this.getEditModel())
      this.phase = 'start'
      useToolStore.getState().setStatusText(`${this.label}: Click to set the start point (radius).`)
    } else if (this.phase === 'start' && this.plane && this.center) {
      const start = projectToDrawingPlane(this.plane, inference.position)
      const [cu, cv] = toPlaneCoords(this.plane, this.center)
      const [u, v] = toPlaneCoords(this.plane, start)
      const r = Math.hypot(u - cu, v - cv)
      if (r < 1e-4) return
      this.startPoint = start
      this.radius = r
      this.startAngle = Math.atan2(v - cv, u - cu)
      this.lastSweep = 0
      this.phase = 'sweep'
      useToolStore.getState().setStatusText(`${this.label}: Click to set the end angle.`)
    }
  }

  /**
   * Pure geometry of a commit. Arc: chained edges with per-segment face
   * detection. Pie: closed loop center→arc→center via commitLoop, which
   * guarantees the wedge face.
   */
  private buildModel(model: SceneModel, params: Omit<CenterArcCommit, 'historyRevision'>): SceneModel | null {
    const points = this.arcPoints(params.plane, params.center, params.start, params.radius, params.startAngle, params.sweep)
    if (this.pie) {
      return commitLoop(model, [params.center, ...points]).model
    }
    // curve (NOT soft): see ArcTool.buildArcModel — soft edges render
    // invisible, curve edges stay visible but extrude with smooth walls.
    const res = commitChain(model, points, { curve: true })
    return res.changed ? res.model : null
  }

  private commitArc(sweep: number): void {
    if (!this.plane || !this.center || !this.startPoint) return
    const params = {
      plane: this.plane,
      center: this.center,
      start: this.startPoint,
      radius: this.radius,
      startAngle: this.startAngle,
      sweep,
    }
    const store = useSceneStore.getState()
    let committed = false
    this.applyEdit(model => {
      const m = this.buildModel(model, params)
      if (!m) return model
      committed = true
      return m
    })
    if (!committed) return
    store.pushToHistory(this.pie ? 'Draw Pie' : 'Draw Arc')

    this.lastCommit = { ...params, historyRevision: useSceneStore.getState().historyRevision }

    this.ctx.sceneSync.clearTemp()
    this.reset()
    useToolStore.getState().setMeasurement(formatAngle(sweep))
    useToolStore.getState().setStatusText(this.statusText)
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    if (parsed.kind !== 'length') return false

    // Start phase: typed value = radius along the current cursor direction.
    if (this.phase === 'start' && this.plane && this.center) {
      const r = Math.abs(parsed.value)
      if (r < 1e-4) return false
      const flip = parsed.value < 0 ? -1 : 1
      const [cu, cv] = toPlaneCoords(this.plane, this.center)
      const [du, dv] = this.lastDir
      this.startPoint = fromPlaneCoords(this.plane, cu + du * r * flip, cv + dv * r * flip)
      this.radius = r
      this.startAngle = Math.atan2(dv * flip, du * flip)
      this.lastSweep = 0
      this.phase = 'sweep'
      useToolStore.getState().setMeasurement(formatLength(r), true)
      useToolStore.getState().setStatusText(`${this.label}: Click to set the end angle.`)
      return true
    }

    // Sweep phase: plain typed number = angle in degrees. The sign of the
    // typed value wins; a positive value keeps the previewed direction.
    if (this.phase === 'sweep' && this.plane && this.center && this.startPoint) {
      if (parsed.explicitUnit) return false
      const deg = unitlessValue(parsed.value)
      if (Math.abs(deg) < 1e-6 || Math.abs(deg) > 360) return false
      const sign = deg < 0 ? -1 : this.lastSweep < 0 ? -1 : 1
      this.commitArc(sign * Math.abs(deg) * (Math.PI / 180))
      return true
    }

    // Just committed: re-apply with the typed angle.
    if (this.lastCommit) {
      if (parsed.explicitUnit) return false
      const deg = unitlessValue(parsed.value)
      if (Math.abs(deg) < 1e-6 || Math.abs(deg) > 360) return false
      const prev = this.lastCommit
      const sign = deg < 0 ? -1 : prev.sweep < 0 ? -1 : 1
      const sweep = sign * Math.abs(deg) * (Math.PI / 180)
      const params = { ...prev, sweep }
      const ok = this.reapplyLastCommit(prev.historyRevision, this.pie ? 'Draw Pie' : 'Draw Arc', base => this.buildModel(base, params))
      if (!ok) return false
      this.lastCommit = { ...params, historyRevision: prev.historyRevision }
      useToolStore.getState().setMeasurement(formatAngle(sweep))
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

/**
 * PieTool — identical to the center-based Arc but commits the two radius
 * edges (center→start, center→end) as part of a closed loop so the wedge
 * fills with a face.
 */
export class PieTool extends CenterArcTool {
  readonly id: ToolId = 'pie'
  readonly name: string = 'Pie'
  readonly statusText: string = 'Pie: Click to place the center point.'
  protected readonly pie: boolean = true
}
