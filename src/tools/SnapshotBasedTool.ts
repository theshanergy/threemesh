/**
 * SnapshotBasedTool — base class for tools that preview transformations via a
 * saved model snapshot. Uses applyModel (not loadModel) so selection and
 * history are never cleared during drag operations.
 */

import type { SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { cloneModel } from '@/core/GeometryModel'
import { withEditContext } from '@/core/EditContext'

export abstract class SnapshotBasedTool extends BaseTool {
  protected modelSnapshot: SceneModel | null = null

  /** Capture current model state before starting an operation. */
  protected saveSnapshot(): void {
    this.modelSnapshot = cloneModel(this.scene.model)
  }

  /**
   * Apply a transform to the snapshot and push the result to the store
   * without clearing selection or history. The transform runs against the
   * open edit context (identity passthrough at root).
   */
  protected previewFromSnapshot(transform: (model: SceneModel) => SceneModel): void {
    if (!this.modelSnapshot) return
    const path = this.scene.editingPath
    this.scene.applyModel(withEditContext(this.modelSnapshot, path, transform))
  }

  /** Restore the snapshot on cancel (Escape). */
  protected restoreSnapshot(): void {
    if (!this.modelSnapshot) return
    this.scene.applyModel(this.modelSnapshot)
  }

  protected clearSnapshot(): void {
    this.modelSnapshot = null
  }

  deactivate(): void {
    super.deactivate()
    this.modelSnapshot = null
  }
}
