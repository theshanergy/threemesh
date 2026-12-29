/**
 * SnapshotBasedTool — base class for tools that preview transformations via a
 * saved model snapshot. Uses applyModel (not loadModel) so selection and
 * history are never cleared during drag operations.
 */

import type { SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { withEditContext } from '@/core/EditContext'

export abstract class SnapshotBasedTool extends BaseTool {
  private snapshot: { base: SceneModel; preview: SceneModel; path: string[] } | null = null

  protected get modelSnapshot(): SceneModel | null {
    if (!this.snapshot) return null
    const { model, editingPath } = this.scene
    // An undo, file replacement or context change invalidates this operation.
    // A late mouse move or Escape must never bring back the previous document.
    if (model !== this.snapshot.preview || editingPath !== this.snapshot.path) {
      this.clearSnapshot()
      return null
    }
    return this.snapshot.base
  }

  /** Capture current model state before starting an operation. */
  protected saveSnapshot(): void {
    const { model, editingPath } = this.scene
    this.snapshot = { base: model, preview: model, path: editingPath }
  }

  /**
   * Apply a transform to the snapshot and push the result to the store
   * without clearing selection or history. The transform runs against the
   * open edit context (identity passthrough at root).
   */
  protected previewFromSnapshot(transform: (model: SceneModel) => SceneModel): void {
    const base = this.modelSnapshot
    if (!base || !this.snapshot) return
    const preview = withEditContext(base, this.snapshot.path, transform)
    this.snapshot.preview = preview
    if (preview !== this.scene.model) this.scene.applyModel(preview)
  }

  /** Restore the snapshot on cancel (Escape). */
  protected restoreSnapshot(): void {
    const base = this.modelSnapshot
    if (base && this.scene.model !== base) this.scene.applyModel(base)
  }

  protected clearSnapshot(): void {
    this.snapshot = null
  }

  deactivate(): void {
    super.deactivate()
    this.clearSnapshot()
  }
}
