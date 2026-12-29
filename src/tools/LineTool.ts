import type { ToolId, InferenceResult, Vec3, SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, formatLength, vec3Sub, vec3Add, vec3Scale, vec3Length, vec3Normalize } from '@/utils/math3d'
import { getOrCreateVertex, addEdge, splitAllEdgesAtVertex } from '@/core/GeometryModel'
import { runFaceDetection } from '@/core/FaceDetection'
import type { ParsedMeasurement } from '@/utils/measurement'

interface LineState {
  isDrawing: boolean
  startPoint: Vec3 | null
  startInference: InferenceResult | null
  currentPoint: Vec3 | null
}

/** Params retained after a commit so a typed length can re-apply it. */
interface LineCommit {
  start: Vec3
  dir: Vec3
  historyRevision: number
}

export class LineTool extends BaseTool {
  readonly id: ToolId = 'line'
  readonly name = 'Line'
  readonly cursor = 'crosshair'
  readonly statusText = 'Line: Click to set start point.'

  private state: LineState = { isDrawing: false, startPoint: null, startInference: null, currentPoint: null }
  private lastCommit: LineCommit | null = null

  deactivate(): void {
    super.deactivate()
    this.state = { isDrawing: false, startPoint: null, startInference: null, currentPoint: null }
    this.lastCommit = null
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

  /**
   * Pure geometry of a line commit: create/find vertices, split crossed
   * edges, add the edge, run face detection. Shared by the interactive
   * commit and the typed-measurement re-apply.
   */
  private static buildLineModel(model: SceneModel, start: Vec3, end: Vec3): SceneModel {
    let m = model

    // Create / find start and end vertices
    const [m1, v1id] = getOrCreateVertex(m, start)
    m = m1
    const [m2, v2id] = getOrCreateVertex(m, end)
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
    return runFaceDetection(m, v1id, v2id)
  }

  private commitLine(endPoint: Vec3, endInference: InferenceResult): void {
    const start = this.state.startPoint!
    if (vec3Distance(start, endPoint) < 1e-4) return

    const store = useSceneStore.getState()

    // Apply first, then push — history snapshots the post-operation state.
    // applyEdit routes the commit into the open edit context (root when none).
    this.applyEdit(m => LineTool.buildLineModel(m, start, endPoint))
    store.pushToHistory('Draw Line')

    // Retain segment params so a typed length can re-apply this commit
    this.lastCommit = {
      start,
      dir: vec3Normalize(vec3Sub(endPoint, start)),
      historyRevision: useSceneStore.getState().historyRevision,
    }

    // Continue from the end point (chain lines)
    this.state.startPoint = endPoint
    this.state.startInference = endInference
    this.state.currentPoint = endPoint
    this.axisLock = 'none'
    // Keep the just-committed segment editable from the VCB until the user
    // starts another operation or finishes the line chain.
    useToolStore.getState().setMeasurement(formatLength(vec3Distance(start, endPoint)), true)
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

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    if (parsed.kind !== 'length') return false
    const len = parsed.value
    if (Math.abs(len) < 1e-4) return false

    // Mid-operation: place the endpoint at the typed length along the
    // current rubber-band direction (negative reverses).
    if (this.state.isDrawing && this.state.startPoint && this.state.currentPoint) {
      const start = this.state.startPoint
      const dirVec = vec3Sub(this.state.currentPoint, start)
      if (vec3Length(dirVec) > 1e-6) {
        const end = vec3Add(start, vec3Scale(vec3Normalize(dirVec), len))
        this.commitLine(end, { type: 'endpoint', position: end })
        this.ctx.sceneSync.clearTemp()
        return true
      }
    }

    // Just committed: re-place the last segment's endpoint at the typed
    // length along its original direction.
    if (this.lastCommit) {
      const { start, dir, historyRevision } = this.lastCommit
      const end = vec3Add(start, vec3Scale(dir, len))
      if (vec3Distance(start, end) < 1e-4) return false
      const ok = this.reapplyLastCommit(historyRevision, 'Draw Line', base => LineTool.buildLineModel(base, start, end))
      if (!ok) return false
      // The chain continues from the re-placed endpoint
      if (this.state.isDrawing) {
        this.state.startPoint = end
        this.state.currentPoint = end
      }
      useToolStore.getState().setMeasurement(formatLength(Math.abs(len)), true)
      return true
    }

    return false
  }
}
