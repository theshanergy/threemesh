/**
 * SnapshotBasedTool — base class for tools that preview transformations via a
 * saved model snapshot. Uses applyModel (not loadModel) so selection and
 * history are never cleared during drag operations.
 */

import type { SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { withEditContext } from '@/core/EditContext'
import type { CopySelectionResult } from '@/core/Operations'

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
    const snapshot = this.snapshot
    const preview = withEditContext(base, snapshot.path, transform)
    snapshot.preview = preview
    if (preview !== this.scene.model && !this.scene.applyModel(preview)) {
      // Editing a shared definition can exceed the whole-document placement
      // limit even if the selection fits in that definition by itself.
      snapshot.preview = base
      if (this.snapshot === snapshot && this.scene.model !== base) this.scene.applyModel(base)
    }
  }

  /** Capture the new selection only after the complete replacement succeeds. */
  protected reapplyCopy(
    revision: number,
    description: string,
    copy: (base: SceneModel) => CopySelectionResult,
  ): boolean {
    let ids: string[] = []
    const applied = this.reapplyLastCommit(revision, description, base => {
      const result = copy(base)
      if (result.error) this.tool.setStatusText(result.error)
      ids = result.newIds
      return ids.length && result.model !== base ? result.model : null
    }, () => ids)
    if (applied) this.tool.setStatusText(this.statusText)
    return applied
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
