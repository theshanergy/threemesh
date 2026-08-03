import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'
import { getOrCreateVertex, addEdge, addFace } from '@/core/GeometryModel'

export class PolygonTool extends BaseTool {
  readonly id: ToolId = 'polygon'
  readonly name = 'Polygon'
  readonly cursor = 'crosshair'
  readonly statusText = 'Polygon: Click to set center. (Default: 6 sides)'

  private sides = 6
  private center: Vec3 | null = null

  deactivate(): void {
    super.deactivate()
    this.center = null
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    const current = inference.position
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.center) {
      const radius = vec3Distance(this.center, current)
      const points = this.getPolygonPoints(this.center, radius, this.sides)
      for (let i = 0; i < points.length; i++) {
        this.ctx.sceneSync.addTempLine(points[i], points[(i + 1) % points.length])
      }
      this.ctx.sceneSync.addTempPolygon(points, 0x1a73e8, 0.1)
      this.ctx.sceneSync.addTempPoint(this.center, 0x00cc44)
      useToolStore.getState().setMeasurement(`r: ${formatLength(radius)}`)
    }

    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.center ?? undefined)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
    if (inference.type === 'none') return

    if (!this.center) {
      this.center = inference.position
      useToolStore.getState().setStatusText(`Polygon: Click to set radius. (${this.sides} sides)`)
    } else {
      const radius = vec3Distance(this.center, inference.position)
      if (radius > 1e-4) this.commitPolygon(this.center, radius)
      this.center = null
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }

  private getPolygonPoints(center: Vec3, radius: number, sides: number): Vec3[] {
    return Array.from({ length: sides }, (_, i) => {
      const angle = (i / sides) * Math.PI * 2
      return [center[0] + Math.cos(angle) * radius, center[1], center[2] + Math.sin(angle) * radius] as Vec3
    })
  }

  private commitPolygon(center: Vec3, radius: number): void {
    const store = useSceneStore.getState()
    store.pushToHistory('Draw Polygon')
    const points = this.getPolygonPoints(center, radius, this.sides)

    let m = store.model
    const ids: string[] = []
    for (const p of points) {
      const [nm, id] = getOrCreateVertex(m, p)
      m = nm; ids.push(id)
    }
    for (let i = 0; i < ids.length; i++) {
      const [nm] = addEdge(m, ids[i], ids[(i + 1) % ids.length], { soft: true })
      m = nm
    }
    const [nm] = addFace(m, ids)
    m = nm
    store.applyModel(m)
    this.ctx.sceneSync.clearTemp()
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.center = null
      this.ctx.sceneSync.clearTemp()
      useToolStore.getState().setMeasurement('')
      useToolStore.getState().setStatusText(this.statusText)
    }
  }
}
