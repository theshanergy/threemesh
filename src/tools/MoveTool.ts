import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import { vec3Distance, vec3Sub, vec3Scale, formatLength } from '@/utils/math3d'
import { moveSelection, copyMoveSelection } from '@/core/Operations'
import { raycastModel } from '@/core/InferenceEngine'
import { findEdge } from '@/core/GeometryModel'
import type { ParsedMeasurement } from '@/utils/measurement'

interface MoveState {
  isActive: boolean
  startPoint: Vec3 | null
}

export class MoveTool extends SnapshotBasedTool {
  readonly id: ToolId = 'move'
  readonly name = 'Move'
  readonly cursor = 'move'
  readonly statusText = 'Move: Click an entity or selection and drag. Ctrl = copy.'

  private state: MoveState = {
    isActive: false,
    startPoint: null,
  }

  /** Ids being moved (captured at mousedown — includes picked-up entities). */
  private moveIds: string[] = []
  /** Ctrl held → the drag leaves the original and moves a copy. */
  private copyMode = false
  /** Distance of the last previewed move — used to skip empty history entries. */
  private lastDist = 0
  /** Full delta of the last previewed move. */
  private lastDelta: Vec3 | null = null
  /** Unit direction of the last previewed move (for typed distances). */
  private lastDir: Vec3 | null = null
  /** Ids of the copies created by the latest copy preview. */
  private lastCopyIds: string[] = []
  /** Params retained after a plain-move commit so a typed distance can re-apply it. */
  private lastCommit: { ids: string[]; dir: Vec3; historyRevision: number } | null = null
  /** Params retained after a copy-move commit for typed distances and Nx / N/ arrays. */
  private lastCopyCommit: { ids: string[]; delta: Vec3; historyRevision: number } | null = null

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision ?? this.lastCopyCommit?.historyRevision)
  }

  deactivate(): void {
    // Tool switch mid-drag cancels rather than committing half a move.
    if (this.state.isActive) {
      this.restoreSnapshot()
      this.resetDrag()
    }
    super.deactivate()
    this.lastDir = null
    this.lastCommit = null
    this.lastCopyCommit = null
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    const inference = this.computeInferenceAt(pos.x, pos.y)
    if (inference.type === 'none') return

    const store = this.scene
    let ids = store.selection.ids
    if (ids.length === 0) {
      // Pick-up-under-cursor: mousedown on an entity picks it up and moves it.
      const picked = this.pickUnderCursor(pos.x, pos.y)
      if (picked.length === 0) return
      store.setSelection(picked)
      ids = picked
    }

    this.moveIds = [...ids]
    this.lastCommit = null
    this.lastCopyCommit = null
    this.lastDir = null
    this.copyMode = e.ctrlKey
    this.state.isActive = true
    this.state.startPoint = inference.position
    this.lastDist = 0
    this.lastDelta = null
    this.lastCopyIds = []
    this.saveSnapshot()

    useToolStore.getState().setStatusText('Move: Drag to move. Ctrl toggles copy. Release to commit.')
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (!this.state.isActive || !this.state.startPoint || !this.modelSnapshot) {
      const inference = this.computeInferenceAt(pos.x, pos.y)
      this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
      return
    }

    // SketchUp-style: Ctrl state is re-read on every move so toggling
    // mid-drag switches between move and copy instantly.
    this.copyMode = e.ctrlKey

    const inference = this.computeInferenceAt(pos.x, pos.y, this.state.startPoint)
    const currentPoint = inference.position
    const delta = vec3Sub(currentPoint, this.state.startPoint)
    const dist = vec3Distance(this.state.startPoint, currentPoint)

    this.previewDelta(delta, dist)

    useToolStore.getState().setMeasurement(this.formatDelta(delta, dist), true)
    this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.state.startPoint)
  }

  onMouseUp(_e: MouseEvent): void {
    if (!this.state.isActive) return

    // Only record history if the drag actually moved something
    if (this.modelSnapshot && this.lastDist > 1e-6 && this.lastDelta) {
      if (this.copyMode) {
        this.scene.pushToHistory('Copy')
        // Selection follows the copy (SketchUp behavior)
        if (this.lastCopyIds.length > 0) this.scene.setSelection(this.lastCopyIds)
        this.lastCopyCommit = {
          ids: this.moveIds,
          delta: this.lastDelta,
          // Re-read state AFTER the push — this.scene snapshots are immutable.
          historyRevision: this.scene.historyRevision,
        }
        this.lastCommit = null
      } else {
        this.scene.pushToHistory('Move')
        if (this.lastDir) {
          this.lastCommit = {
            ids: this.moveIds,
            dir: this.lastDir,
            historyRevision: this.scene.historyRevision,
          }
        }
        this.lastCopyCommit = null
      }
    } else {
      this.restoreSnapshot()
    }

    this.resetDrag()
    this.clearSnapshot()

    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
    this.ctx.inferenceRenderer.clear()
  }

  onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Control' && this.state.isActive) {
      this.copyMode = true
      this.reapplyPreview()
      return
    }
    super.onKeyDown(e)
    if (e.key === 'Escape') {
      this.lastCommit = null
      this.lastCopyCommit = null
    }
    if (e.key === 'Escape' && this.state.isActive) {
      this.restoreSnapshot()
      this.clearSnapshot()
      this.resetDrag()
      useToolStore.getState().setMeasurement('')
    }
  }

  onKeyUp(e: KeyboardEvent): void {
    super.onKeyUp(e)
    if (e.key === 'Control' && this.state.isActive) {
      this.copyMode = false
      this.reapplyPreview()
    }
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    // Linear arrays: Nx repeats the committed copy-offset, N/ divides it.
    if (parsed.kind === 'repeat' || parsed.kind === 'divide') {
      return this.applyArray(parsed.kind, parsed.n)
    }

    if (parsed.kind !== 'length') return false
    const value = parsed.value
    if (Math.abs(value) < 1e-6) return false

    // Mid-drag: move exactly the typed distance along the drag direction
    // (negative reverses).
    if (this.state.isActive && this.state.startPoint && this.modelSnapshot && this.lastDir) {
      const dir = this.lastDir
      const ids = this.moveIds
      const delta = vec3Scale(dir, value)
      if (this.copyMode) {
        this.previewFromSnapshot(m => {
          const r = copyMoveSelection(m, ids, delta)
          this.lastCopyIds = r.newIds
          return r.model
        })
        this.scene.pushToHistory('Copy')
        if (this.lastCopyIds.length > 0) this.scene.setSelection(this.lastCopyIds)
        this.lastCopyCommit = { ids, delta, historyRevision: this.scene.historyRevision }
        this.lastCommit = null
      } else {
        this.previewFromSnapshot(m => moveSelection(m, ids, delta))
        this.scene.pushToHistory('Move')
        this.lastCommit = { ids, dir, historyRevision: this.scene.historyRevision }
        this.lastCopyCommit = null
      }

      this.resetDrag()
      this.clearSnapshot()
      useToolStore.getState().setMeasurement(formatLength(Math.abs(value)))
      useToolStore.getState().setStatusText(this.statusText)
      this.ctx.inferenceRenderer.clear()
      return true
    }

    // Just committed a copy: re-apply at the exact typed distance
    if (this.lastCopyCommit) {
      const { ids, delta, historyRevision } = this.lastCopyCommit
      const len = Math.sqrt(delta[0] ** 2 + delta[1] ** 2 + delta[2] ** 2)
      if (len < 1e-9) return false
      const newDelta = vec3Scale(delta, value / len)
      let copyIds: string[] = []
      const ok = this.reapplyLastCommit(historyRevision, 'Copy', base => {
        const r = copyMoveSelection(base, ids, newDelta)
        copyIds = r.newIds
        return r.model
      })
      if (!ok) return false
      if (copyIds.length > 0) this.scene.setSelection(copyIds)
      this.lastCopyCommit = { ids, delta: newDelta, historyRevision }
      useToolStore.getState().setMeasurement(formatLength(Math.abs(value)))
      return true
    }

    // Just committed a plain move: re-apply at the exact typed distance
    if (this.lastCommit) {
      const { ids, dir, historyRevision } = this.lastCommit
      const delta = vec3Scale(dir, value)
      const ok = this.reapplyLastCommit(historyRevision, 'Move', base => moveSelection(base, ids, delta))
      if (!ok) return false
      useToolStore.getState().setMeasurement(formatLength(Math.abs(value)))
      return true
    }

    return false
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  /**
   * Nx: n copies at 1..n multiples of the committed offset.
   * N/: n copies dividing the offset — at k*delta/n for k = 1..n.
   * Re-applies over the pre-commit model, replacing the top history entry.
   */
  private applyArray(kind: 'repeat' | 'divide', n: number): boolean {
    if (!this.lastCopyCommit || n < 1) return false
    const { ids, delta, historyRevision } = this.lastCopyCommit
    let copyIds: string[] = []
    const ok = this.reapplyLastCommit(historyRevision, kind === 'repeat' ? 'Move Array' : 'Move Divide', base => {
      let m = base
      copyIds = []
      for (let k = 1; k <= n; k++) {
        const step: Vec3 = kind === 'repeat' ? vec3Scale(delta, k) : vec3Scale(delta, k / n)
        const r = copyMoveSelection(m, ids, step)
        m = r.model
        copyIds.push(...r.newIds)
      }
      return m
    })
    if (!ok) return false
    if (copyIds.length > 0) this.scene.setSelection(copyIds)
    useToolStore.getState().setMeasurement(kind === 'repeat' ? `${n}x` : `/${n}`)
    return true
  }

  /** Preview the drag at the given delta, in copy or plain mode. */
  private previewDelta(delta: Vec3, dist: number): void {
    const ids = this.moveIds
    if (dist > 1e-6) {
      if (this.copyMode) {
        this.previewFromSnapshot(m => {
          const r = copyMoveSelection(m, ids, delta)
          this.lastCopyIds = r.newIds
          return r.model
        })
      } else {
        this.previewFromSnapshot(m => moveSelection(m, ids, delta))
      }
      this.lastDir = vec3Scale(delta, 1 / dist)
    } else {
      this.previewFromSnapshot(m => m)
    }
    this.lastDelta = delta
    this.lastDist = dist
  }

  /** Re-run the last preview (after a mid-drag Ctrl toggle). */
  private reapplyPreview(): void {
    if (!this.state.isActive || !this.lastDelta) return
    this.previewDelta(this.lastDelta, this.lastDist)
  }

  /**
   * Per-axis readout: single length when the move is axis-aligned (or an
   * axis lock is active), axis-decomposed "x, y, z" otherwise.
   */
  private formatDelta(delta: Vec3, dist: number): string {
    const nonZero = delta.filter(c => Math.abs(c) > 1e-4).length
    if (this.axisLock !== 'none' || nonZero <= 1) return formatLength(dist)
    return `${formatLength(delta[0])}, ${formatLength(delta[1])}, ${formatLength(delta[2])}`
  }

  /**
   * Pick the entity under the cursor for an unselected move. SketchUp
   * semantics: a face brings its bounding edges, an edge brings its vertices.
   */
  private pickUnderCursor(x: number, y: number): string[] {
    const { width, height } = this.ctx.getCanvasSize()
    const model = this.getEditModel()
    const ray = this.getRay(x, y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, x, y)
    if (!hit) return []

    if (hit.type === 'face') {
      const face = model.faces[hit.id]
      if (!face) return [hit.id]
      const ids = [hit.id]
      for (let i = 0; i < face.vertices.length; i++) {
        const edge = findEdge(model, face.vertices[i], face.vertices[(i + 1) % face.vertices.length])
        if (edge) ids.push(edge.id)
      }
      return ids
    }
    if (hit.type === 'edge') {
      const edge = model.edges[hit.id]
      return edge ? [hit.id, edge.v1, edge.v2] : [hit.id]
    }
    return [hit.id] // vertex or instance
  }

  private resetDrag(): void {
    this.state.isActive = false
    this.state.startPoint = null
    this.lastDist = 0
    this.lastDelta = null
    this.lastCopyIds = []
    this.copyMode = false
  }
}
