import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'
import { commitLoop } from '@/core/CommitGeometry'
import { MAX_RING_SEGMENTS } from '@/core/geometryLimits'
import { drawingPlaneFromInference, projectToDrawingPlane, planeRingPoints, type DrawingPlane } from './drawingPlane'
import type { ParsedMeasurement } from '@/utils/measurement'

/** Params retained after a commit so typed values can re-apply it. */
interface PolygonCommit {
  plane: DrawingPlane
  center: Vec3
  radius: number
  historyRevision: number
}

export class PolygonTool extends BaseTool {
  readonly id: ToolId = 'polygon'
  readonly name = 'Polygon'
  readonly cursor = 'crosshair'
  readonly statusText = 'Polygon: Click to set center. (Default: 6 sides — type Ns to change)'

  /** Persistent side-count default — `Ns` in the VCB updates it. */
  private sides = 6
  private center: Vec3 | null = null
  private plane: DrawingPlane | null = null
  private lastCommit: PolygonCommit | null = null

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision)
  }

  deactivate(): void {
    super.deactivate()
    this.center = null
    this.plane = null
    this.lastCommit = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    const current = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.center && this.plane) {
      const projected = projectToDrawingPlane(this.plane, current)
      const radius = vec3Distance(this.center, projected)
      const points = planeRingPoints(this.plane, this.center, radius, this.sides)
      for (let i = 0; i < points.length; i++) {
        this.ctx.sceneSync.addTempLine(points[i], points[(i + 1) % points.length])
      }
      this.ctx.sceneSync.addTempPolygon(points, 0x1a73e8, 0.1)
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`, true)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.center ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    if (!this.center) {
      this.lastCommit = null
      this.tool.setMeasurement('', true)
      this.center = inference.position
      this.plane = drawingPlaneFromInference(inference, this.getEditModel())
      useToolStore.getState().setStatusText(`Polygon: Click to set radius. (${this.sides} sides)`)
    } else if (this.plane) {
      const projected = projectToDrawingPlane(this.plane, inference.position)
      const radius = vec3Distance(this.center, projected)
      if (radius > 1e-4) this.commitPolygon(this.plane, this.center, radius)
      this.center = null
      this.plane = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private commitPolygon(plane: DrawingPlane, center: Vec3, radius: number): void {
    const store = useSceneStore.getState()
    const points = planeRingPoints(plane, center, radius, this.sides)

    // Integrate with existing geometry: split crossed edges, dedupe edges,
    // subdivide/create faces via face detection. Perimeter edges are curve
    // segments (visible, but extrude with smooth walls).
    this.applyEdit(m => commitLoop(m, points, { curve: true }).model)
    store.pushToHistory('Draw Polygon')

    // Retain params so a typed radius / side count can re-apply
    this.lastCommit = { plane, center, radius, historyRevision: useSceneStore.getState().historyRevision }

    this.ctx.sceneSync.clearTemp()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.lastCommit = null
      this.center = null
      this.plane = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    // `Ns` — set side count (persistent tool default)
    if (parsed.kind === 'segments') {
      if (!Number.isSafeInteger(parsed.n) || parsed.n < 3 || parsed.n > MAX_RING_SEGMENTS) {
        this.tool.setStatusText(`Choose a whole count from 3 to ${MAX_RING_SEGMENTS.toLocaleString()} segments.`)
        return false
      }
      this.sides = parsed.n
      // Mid-operation: the preview picks up the new count on next mousemove
      if (this.center) {
        useToolStore.getState().setStatusText(`Polygon: Click to set radius. (${this.sides} sides)`)
        return true
      }
      // Just committed: rebuild the polygon with the new side count
      if (this.lastCommit) {
        const { plane, center, radius, historyRevision } = this.lastCommit
        const points = planeRingPoints(plane, center, radius, this.sides)
        const ok = this.reapplyLastCommit(historyRevision, 'Draw Polygon', base => commitLoop(base, points, { curve: true }).model)
        if (!ok) return false
      }
      return true
    }

    if (parsed.kind !== 'length') return false
    const radius = parsed.value
    if (radius < 1e-4) return false

    // Mid-operation: center placed — commit at the typed radius
    if (this.center && this.plane) {
      this.commitPolygon(this.plane, this.center, radius)
      this.center = null
      this.plane = null
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
      useToolStore.getState().setStatusText(this.statusText)
      return true
    }

    // Just committed: re-apply with the typed radius
    if (this.lastCommit) {
      const { plane, center, historyRevision } = this.lastCommit
      const points = planeRingPoints(plane, center, radius, this.sides)
      const ok = this.reapplyLastCommit(historyRevision, 'Draw Polygon', base => commitLoop(base, points, { curve: true }).model)
      if (!ok) return false
      this.lastCommit = { plane, center, radius, historyRevision }
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
      return true
    }

    return false
  }
}
