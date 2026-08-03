import type { ToolId, InferenceResult, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength } from '@/utils/math3d'
import { getOrCreateVertex, addEdge, splitAllEdgesAtVertex } from '@/core/GeometryModel'
import { runFaceDetection } from '@/core/FaceDetection'

interface LineState {
  isDrawing: boolean
  startPoint: Vec3 | null
  startInference: InferenceResult | null
  currentPoint: Vec3 | null
}

export class LineTool extends BaseTool {
  readonly id: ToolId = 'line'
  readonly name = 'Line'
  readonly cursor = 'crosshair'
  readonly statusText = 'Line: Click to set start point.'

  private state: LineState = { isDrawing: false, startPoint: null, startInference: null, currentPoint: null }

  deactivate(): void {
    super.deactivate()
    this.state = { isDrawing: false, startPoint: null, startInference: null, currentPoint: null }
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.state.startPoint ?? undefined)

    if (inference.type !== 'none') {
      this.state.currentPoint = inference.position
    }

    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    if (this.state.isDrawing && this.state.startPoint && this.state.currentPoint) {
      // Draw preview line
      this.ctx.sceneSync.addTempLine(this.state.startPoint, this.state.currentPoint)
      // Show start and end points
      this.ctx.sceneSync.addTempPoint(this.state.startPoint, 0x00cc44)
      this.ctx.sceneSync.addTempPoint(this.state.currentPoint, 0x1a73e8)

      const dist = vec3Distance(this.state.startPoint, this.state.currentPoint)
      useToolStore.getState().setMeasurement(formatLength(dist), true)
    }

    this.ctx.inferenceRenderer.render(
      inference,
      pos.x,
      pos.y,
      this.state.startPoint ?? undefined,
    )
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.state.startPoint ?? undefined)
    if (inference.type === 'none') return

    const clickPoint = inference.position

    if (!this.state.isDrawing) {
      // Set start point — also remember the inference so we can split edges
      this.state.startPoint = clickPoint
      this.state.startInference = inference
      this.state.isDrawing = true
      useToolStore.getState().setStatusText('Line: Click to set end point. Press Escape to cancel.')
    } else {
      // Draw the line
      this.commitLine(clickPoint, inference)
    }
  }

  onMouseDblClick(e: MouseEvent): void {
    if (!this.state.isDrawing) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y, this.state.startPoint ?? undefined)
    if (inference.type !== 'none') {
      this.commitLine(inference.position, inference)
    }
    this.finishLine()
  }

  private commitLine(endPoint: Vec3, endInference: InferenceResult): void {
    const start = this.state.startPoint!
    if (vec3Distance(start, endPoint) < 1e-4) return

    const store = useSceneStore.getState()

    let m = store.model

    // Create / find start and end vertices
    const [m1, v1id] = getOrCreateVertex(m, start)
    m = m1
    const [m2, v2id] = getOrCreateVertex(m, endPoint)
    m = m2

    // Split every existing edge that geometrically contains v1 or v2.
    // This is inference-agnostic: it doesn't matter whether the snap was
    // 'onEdge', 'endpoint', 'onFace', etc.  If the vertex lies on an edge
    // segment, that edge will be split and all affected faces updated.
    m = splitAllEdgesAtVertex(m, v1id)
    m = splitAllEdgesAtVertex(m, v2id)

    // Add the new edge
    const [m3] = addEdge(m, v1id, v2id, { layerId: m.activeLayerId })
    m = m3

    // Face detection (including split-face check)
    m = runFaceDetection(m, v1id, v2id)

    // Push history after model is fully built so the snapshot is valid
    store.pushToHistory('Draw Line')
    store.applyModel(m)

    // Continue from the end point (chain lines)
    this.state.startPoint = endPoint
    this.state.startInference = endInference
    this.state.currentPoint = endPoint
    this.axisLock = 'none'
    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText('Line: Click to continue line or press Escape to finish.')
  }

  private finishLine(): void {
    this.state = { isDrawing: false, startPoint: null, startInference: null, currentPoint: null }
    this.ctx.sceneSync.clearTemp()
    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.finishLine()
    }
  }
}
