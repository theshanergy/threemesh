import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, vec3Add, vec3Scale, vec3Normalize, vec3Sub, formatLength } from '@/utils/math3d'
import { getOrCreateVertex, addEdge } from '@/core/GeometryModel'

const SEGMENTS = 16

export class ArcTool extends BaseTool {
  readonly id: ToolId = 'arc'
  readonly name = 'Arc'
  readonly cursor = 'crosshair'
  readonly statusText = 'Arc: Click to set start point.'

  private phase: 'start' | 'end' | 'bulge' = 'start'
  private startPoint: Vec3 | null = null
  private endPoint: Vec3 | null = null

  deactivate(): void {
    super.deactivate()
    this.phase = 'start'
    this.startPoint = null
    this.endPoint = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const current = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.phase === 'end' && this.startPoint) {
      this.ctx.sceneSync.addTempLine(this.startPoint, current, 0x888888)
      this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
      useToolStore.getState().setMeasurement(formatLength(vec3Distance(this.startPoint, current)))
    } else if (this.phase === 'bulge' && this.startPoint && this.endPoint) {
      const arcPoints = this.computeArc(this.startPoint, this.endPoint, current)
      for (let i = 0; i < arcPoints.length - 1; i++) {
        this.ctx.sceneSync.addTempLine(arcPoints[i], arcPoints[i + 1])
      }
      this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
      this.ctx.sceneSync.addTempPoint(this.endPoint, 0x00cc44)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const p = inference.position

    if (this.phase === 'start') {
      this.startPoint = p
      this.phase = 'end'
      useToolStore.getState().setStatusText('Arc: Click to set end point.')
    } else if (this.phase === 'end') {
      this.endPoint = p
      this.phase = 'bulge'
      useToolStore.getState().setStatusText('Arc: Click to set arc bulge.')
    } else if (this.phase === 'bulge' && this.startPoint && this.endPoint) {
      const arcPoints = this.computeArc(this.startPoint, this.endPoint, p)
      this.commitArc(arcPoints)
      this.phase = 'start'
      this.startPoint = null
      this.endPoint = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private computeArc(start: Vec3, end: Vec3, bulgePoint: Vec3): Vec3[] {
    // Compute arc through start, end with bulge defined by a mid-point
    const midLine: Vec3 = [
      (start[0] + end[0]) / 2,
      (start[1] + end[1]) / 2,
      (start[2] + end[2]) / 2,
    ]

    const chordDir = vec3Normalize(vec3Sub(end, start))
    const perpDir: Vec3 = [-chordDir[2], chordDir[1], chordDir[0]]

    const bulgeDist = vec3Sub(bulgePoint, midLine)
    const bulge = vec3Scale(perpDir, (bulgeDist[0] * perpDir[0] + bulgeDist[2] * perpDir[2]))

    const center = vec3Add(midLine, bulge)
    const radius = vec3Distance(center, start)

    const startAngle = Math.atan2(start[2] - center[2], start[0] - center[0])
    const endAngle = Math.atan2(end[2] - center[2], end[0] - center[0])

    const points: Vec3[] = []
    for (let i = 0; i <= SEGMENTS; i++) {
      const t = i / SEGMENTS
      const angle = startAngle + (endAngle - startAngle) * t
      points.push([
        center[0] + Math.cos(angle) * radius,
        start[1],
        center[2] + Math.sin(angle) * radius,
      ])
    }

    return points
  }

  private commitArc(points: Vec3[]): void {
    const store = useSceneStore.getState()
    store.pushToHistory('Draw Arc')

    let m = store.model
    const vertexIds: string[] = []

    for (const p of points) {
      const [newModel, vid] = getOrCreateVertex(m, p)
      m = newModel
      vertexIds.push(vid)
    }

    for (let i = 0; i < vertexIds.length - 1; i++) {
      const [newModel] = addEdge(m, vertexIds[i], vertexIds[i + 1], { soft: true })
      m = newModel
    }

    store.applyModel(m)
    this.ctx.sceneSync.clearTemp()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.phase = 'start'
      this.startPoint = null
      this.endPoint = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
