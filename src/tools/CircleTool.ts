import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'
import { commitLoop } from '@/core/CommitGeometry'
import { MAX_RING_SEGMENTS } from '@/core/geometryLimits'
import { drawingPlaneFromInference, projectToDrawingPlane, planeRingPoints, type DrawingPlane } from './drawingPlane'
import type { ParsedMeasurement } from '@/utils/measurement'

const DEFAULT_SEGMENTS = 24

/** Params retained after a commit so typed values can re-apply it. */
interface CircleCommit {
  plane: DrawingPlane
  center: Vec3
  radius: number
  historyRevision: number
}

export class CircleTool extends BaseTool {
  readonly id: ToolId = 'circle'
  readonly name = 'Circle'
  readonly cursor = 'crosshair'
  readonly statusText = 'Circle: Click to set center point.'

  /** Persistent segment-count default — `Ns` in the VCB updates it. */
  private segments = DEFAULT_SEGMENTS
  private center: Vec3 | null = null
  private plane: DrawingPlane | null = null
  private lastCommit: CircleCommit | null = null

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
      const ring = planeRingPoints(this.plane, this.center, radius, this.segments)
      for (let i = 0; i < ring.length; i++) {
        this.ctx.sceneSync.addTempLine(ring[i], ring[(i + 1) % ring.length])
      }
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      this.ctx.sceneSync.addTempLine(this.center, projected, 0x888888)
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
      useToolStore.getState().setStatusText('Circle: Click to set radius.')
    } else if (this.plane) {
      const projected = projectToDrawingPlane(this.plane, inference.position)
      const radius = vec3Distance(this.center, projected)
      if (radius > 1e-4) {
        this.commitCircle(this.plane, this.center, radius)
      }
      this.center = null
      this.plane = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private commitCircle(plane: DrawingPlane, center: Vec3, radius: number): void {
    const store = useSceneStore.getState()

    // Integrate with existing geometry: split crossed edges, dedupe edges,
    // subdivide/create faces via face detection. Perimeter edges are curve
    // segments (visible, but extrude with smooth walls).
    const points = planeRingPoints(plane, center, radius, this.segments)
    this.applyEdit(m => commitLoop(m, points, { curve: true }).model)
    store.pushToHistory('Draw Circle')

    // Retain params so a typed radius / segment count can re-apply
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
    // `Ns` — set segment count (persistent tool default)
    if (parsed.kind === 'segments') {
      if (!Number.isSafeInteger(parsed.n) || parsed.n < 3 || parsed.n > MAX_RING_SEGMENTS) {
        this.tool.setStatusText(`Choose a whole count from 3 to ${MAX_RING_SEGMENTS.toLocaleString()} segments.`)
        return false
      }
      this.segments = parsed.n
      // Mid-operation: the preview picks up the new count on next mousemove
      if (this.center) return true
      // Just committed: rebuild the circle with the new segment count
      if (this.lastCommit) {
        const { plane, center, radius, historyRevision } = this.lastCommit
        const points = planeRingPoints(plane, center, radius, this.segments)
        const ok = this.reapplyLastCommit(historyRevision, 'Draw Circle', base => commitLoop(base, points, { curve: true }).model)
        if (!ok) return false
      }
      return true
    }

    if (parsed.kind !== 'length') return false
    const radius = parsed.value
    if (radius < 1e-4) return false

    // Mid-operation: center placed — commit at the typed radius
    if (this.center && this.plane) {
      this.commitCircle(this.plane, this.center, radius)
      this.center = null
      this.plane = null
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
      useToolStore.getState().setStatusText(this.statusText)
      return true
    }

    // Just committed: re-apply with the typed radius
    if (this.lastCommit) {
      const { plane, center, historyRevision } = this.lastCommit
      const points = planeRingPoints(plane, center, radius, this.segments)
      const ok = this.reapplyLastCommit(historyRevision, 'Draw Circle', base => commitLoop(base, points, { curve: true }).model)
      if (!ok) return false
      this.lastCommit = { plane, center, radius, historyRevision }
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
      return true
    }

    return false
  }
}
