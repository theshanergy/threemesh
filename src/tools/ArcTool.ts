import type { ToolId, Vec3, SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import type { ParsedMeasurement } from '@/utils/measurement'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Add, vec3Distance, vec3Dot, vec3Scale, vec3Sub, formatLength, rayPlaneIntersect } from '@/utils/math3d'
import { commitChain } from '@/core/CommitGeometry'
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

/**
 * ArcTool — SketchUp's "2 Point Arc": click start, click end (chord),
 * then drag/click the bulge. The drawing plane is locked in on the first
 * click (face plane when clicking a face, ground plane otherwise) and all
 * arc math happens in that plane's 2D (u, v) coordinates.
 */
export class ArcTool extends BaseTool {
  readonly id: ToolId = 'arc'
  readonly name = '2 Point Arc'
  readonly cursor = 'crosshair'
  readonly statusText = '2 Point Arc: Click to set start point.'

  private phase: 'start' | 'end' | 'bulge' = 'start'
  private startPoint: Vec3 | null = null
  private endPoint: Vec3 | null = null
  private plane: DrawingPlane | null = null
  /** Sign of the last previewed sagitta — which side of the chord bulges. */
  private lastSagittaSign = 1
  /** Params retained after a commit so a typed radius can re-apply it. */
  private lastCommit: {
    plane: DrawingPlane
    start: Vec3
    end: Vec3
    sagittaSign: number
    historyRevision: number
  } | null = null

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision)
  }

  deactivate(): void {
    super.deactivate()
    this.reset()
    this.lastCommit = null
  }

  private reset(): void {
    this.phase = 'start'
    this.startPoint = null
    this.endPoint = null
    this.plane = null
    this.lastSagittaSign = 1
    this.axisLock = 'none'
  }

  /**
   * Intersect the mouse ray with the locked drawing plane. Used in the
   * bulge phase, where SketchUp does not re-infer onto other geometry —
   * the bulge point is constrained to the chord's perpendicular anyway.
   */
  private bulgeCursorOnPlane(x: number, y: number): Vec3 | null {
    if (!this.plane) return null
    const { width, height } = this.ctx.getCanvasSize()
    const ray = this.getRay(x, y, width, height)
    const hit = rayPlaneIntersect(ray, {
      normal: this.plane.normal,
      constant: -vec3Dot(this.plane.normal, this.plane.origin),
    })
    return hit ?? null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (this.phase === 'bulge' && this.startPoint && this.endPoint && this.plane) {
      const cursor = this.bulgeCursorOnPlane(pos.x, pos.y)
      if (!cursor) return
      this.ctx.sceneSync.clearTemp()
      this.ctx.inferenceRenderer.clear()

      const arc = this.computeArc(this.plane, this.startPoint, this.endPoint, cursor)
      if (Math.abs(arc.sagitta) > 1e-6) this.lastSagittaSign = Math.sign(arc.sagitta)
      for (let i = 0; i < arc.points.length - 1; i++) {
        this.ctx.sceneSync.addTempLine(arc.points[i], arc.points[i + 1])
      }
      this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
      this.ctx.sceneSync.addTempPoint(this.endPoint, 0x00cc44)
      useToolStore.getState().setMeasurement(arc.radius > 0 ? `r: ${formatLength(arc.radius)}` : '', true)
      return
    }

    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.phase === 'end' && this.startPoint && this.plane) {
      const current = projectToDrawingPlane(this.plane, inference.position)
      this.endPoint = current
      this.ctx.sceneSync.addTempLine(this.startPoint, current, 0x888888)
      this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
      useToolStore.getState().setMeasurement(formatLength(vec3Distance(this.startPoint, current)), true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.startPoint ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)

    if (this.phase === 'bulge') {
      if (!this.startPoint || !this.endPoint || !this.plane) return
      const cursor = this.bulgeCursorOnPlane(pos.x, pos.y)
      if (!cursor) return
      const arc = this.computeArc(this.plane, this.startPoint, this.endPoint, cursor)
      if (Math.abs(arc.sagitta) > 1e-6) this.lastSagittaSign = Math.sign(arc.sagitta)
      this.commitArc(arc.points)
      this.reset()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
      return
    }

    const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
    if (inference.type === 'none') return

    if (this.phase === 'start') {
      this.lastCommit = null
      this.startPoint = inference.position
      this.plane = drawingPlaneFromInference(inference, this.getEditModel())
      this.phase = 'end'
      useToolStore.getState().setStatusText('2 Point Arc: Click to set end point.')
    } else if (this.phase === 'end' && this.startPoint && this.plane) {
      const end = projectToDrawingPlane(this.plane, inference.position)
      if (vec3Distance(this.startPoint, end) < 1e-4) return
      this.endPoint = end
      this.phase = 'bulge'
      this.tool.setMeasurement('', true)
      useToolStore.getState().setStatusText('2 Point Arc: Click to set arc bulge.')
    }
  }

  /**
   * Compute the arc through start and end whose apex is the bulge cursor's
   * perpendicular offset from the chord (SketchUp semantics: the bulge
   * point slides along the chord's perpendicular bisector).
   *
   * In plane coords with chord midpoint M, half-chord h and unit chord
   * perpendicular n̂, a signed sagitta s puts the apex at A = M + s·n̂.
   * The circle through S, E and A has its center on the bisector at
   * C = M + d·n̂ with |C−S|² = |C−A|²:
   *   h² + d² = (s − d)²  →  d = (s² − h²) / (2s),  r = (h² + s²) / (2|s|)
   */
  private computeArc(plane: DrawingPlane, start: Vec3, end: Vec3, bulgeCursor: Vec3): { points: Vec3[]; radius: number; sagitta: number } {
    const [su, sv] = toPlaneCoords(plane, start)
    const [eu, ev] = toPlaneCoords(plane, end)
    const [bu, bv] = toPlaneCoords(plane, projectToDrawingPlane(plane, bulgeCursor))

    // Chord midpoint, half-length and unit tangent/perpendicular (2D).
    const mu = (su + eu) / 2
    const mv = (sv + ev) / 2
    const chordLen = Math.hypot(eu - su, ev - sv)
    const h = chordLen / 2
    const tu = (eu - su) / chordLen
    const tv = (ev - sv) / chordLen
    const nu = -tv
    const nv = tu

    // Signed sagitta: perpendicular component of the bulge cursor only.
    const s = (bu - mu) * nu + (bv - mv) * nv

    if (Math.abs(s) < 1e-6 || h < 1e-6) {
      // No bulge (or degenerate chord) — straight segment.
      return { points: [start, end], radius: 0, sagitta: 0 }
    }

    const d = (s * s - h * h) / (2 * s)
    const r = (h * h + s * s) / (2 * Math.abs(s))
    const cu = mu + d * nu
    const cv = mv + d * nv

    // Apex the arc must pass through.
    const au = mu + s * nu
    const av = mv + s * nv

    // Sweep from start to end, in the direction that passes the apex.
    const a0 = Math.atan2(sv - cv, su - cu)
    const a1 = Math.atan2(ev - cv, eu - cu)
    const aApex = Math.atan2(av - cv, au - cu)
    const sweepCCW = wrapAngle(a1 - a0)
    const apexOffset = wrapAngle(aApex - a0)
    const sweep = apexOffset <= sweepCCW ? sweepCCW : sweepCCW - TWO_PI

    const points: Vec3[] = []
    for (let i = 0; i <= SEGMENTS; i++) {
      const angle = a0 + sweep * (i / SEGMENTS)
      points.push(fromPlaneCoords(plane, cu + Math.cos(angle) * r, cv + Math.sin(angle) * r))
    }
    // Snap endpoints exactly onto the clicked points.
    points[0] = start
    points[SEGMENTS] = end

    return { points, radius: r, sagitta: s }
  }

  /**
   * LineTool-style per-segment integration via the shared commitChain:
   * split existing edges at every new vertex, dedupe against existing
   * edges, run face detection per added segment so an arc closing a
   * region forms a face.
   */
  private static buildArcModel(model: SceneModel, points: Vec3[]): SceneModel | null {
    // curve (NOT soft): arc segments must render/pick as normal edges — the
    // renderer hides soft edges, so a standalone soft arc would be invisible.
    // The curve flag keeps SketchUp's smooth-wall behavior when a face
    // bounded by the arc is pushed/pulled.
    const res = commitChain(model, points, { curve: true })
    return res.changed ? res.model : null
  }

  private commitArc(points: Vec3[]): void {
    const store = useSceneStore.getState()
    let committed = false
    this.applyEdit(model => {
      const m = ArcTool.buildArcModel(model, points)
      if (!m) return model
      committed = true
      return m
    })
    if (!committed) return
    store.pushToHistory('Draw Arc')

    // Retain params so a typed radius can re-apply this commit
    if (this.plane && this.startPoint && this.endPoint) {
      this.lastCommit = {
        plane: this.plane,
        start: this.startPoint,
        end: this.endPoint,
        sagittaSign: this.lastSagittaSign,
        historyRevision: useSceneStore.getState().historyRevision,
      }
    }

    this.ctx.sceneSync.clearTemp()
  }

  /**
   * Build arc points for an exact radius: the minor arc through start/end
   * with sagitta s = r − sqrt(r² − h²) on the given side of the chord.
   * Returns null if the radius is smaller than half the chord.
   */
  private arcPointsForRadius(plane: DrawingPlane, start: Vec3, end: Vec3, radius: number, sagittaSign: number): Vec3[] | null {
    const [su, sv] = toPlaneCoords(plane, start)
    const [eu, ev] = toPlaneCoords(plane, end)
    const chordLen = Math.hypot(eu - su, ev - sv)
    const h = chordLen / 2
    if (h < 1e-6 || radius < h - 1e-9) return null

    const s = (radius - Math.sqrt(Math.max(0, radius * radius - h * h))) * (sagittaSign < 0 ? -1 : 1)
    if (Math.abs(s) < 1e-6) return null

    // Apex on the chord's perpendicular bisector at the sagitta offset —
    // feed it back through computeArc as the bulge cursor.
    const mu = (su + eu) / 2
    const mv = (sv + ev) / 2
    const tu = (eu - su) / chordLen
    const tv = (ev - sv) / chordLen
    const apex = fromPlaneCoords(plane, mu + s * -tv, mv + s * tu)
    return this.computeArc(plane, start, end, apex).points
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    if (parsed.kind !== 'length') return false
    if (this.phase === 'end' && this.startPoint && this.endPoint) {
      const length = vec3Distance(this.startPoint, this.endPoint)
      if (length < 1e-4 || Math.abs(parsed.value) < 1e-4) return false
      const chord = vec3Sub(this.endPoint, this.startPoint)
      this.endPoint = vec3Add(this.startPoint, vec3Scale(chord, parsed.value / length))
      this.phase = 'bulge'
      this.tool.setMeasurement('', true)
      this.tool.setStatusText('2 Point Arc: Click to set arc bulge.')
      return true
    }
    // Negative radius flips the bulge to the other side of the chord
    const radius = Math.abs(parsed.value)
    const flip = parsed.value < 0 ? -1 : 1
    if (radius < 1e-4) return false

    // Bulge phase: commit the arc at the typed radius, keeping the side the
    // cursor was bulging toward.
    if (this.phase === 'bulge' && this.plane && this.startPoint && this.endPoint) {
      const points = this.arcPointsForRadius(this.plane, this.startPoint, this.endPoint, radius, this.lastSagittaSign * flip)
      if (!points) return false
      this.commitArc(points)
      this.reset()
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
      useToolStore.getState().setStatusText(this.statusText)
      return true
    }

    // Just committed: re-apply with the typed radius
    if (this.lastCommit) {
      const { plane, start, end, sagittaSign, historyRevision } = this.lastCommit
      const points = this.arcPointsForRadius(plane, start, end, radius, sagittaSign * flip)
      if (!points) return false
      const ok = this.reapplyLastCommit(historyRevision, 'Draw Arc', base => ArcTool.buildArcModel(base, points))
      if (!ok) return false
      this.lastCommit = { plane, start, end, sagittaSign: sagittaSign * flip, historyRevision }
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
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
