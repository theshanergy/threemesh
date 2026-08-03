/**
 * FollowMeTool — SketchUp-style Follow Me (pre-selected path flow).
 *
 * Workflow: select a connected chain of edges (the path) with the Select
 * tool, activate Follow Me, then click the profile face — it is extruded
 * along the entire path in one shot (core/SweepOperations.followMe).
 *
 * The secondary SketchUp flow (click a face, then drag the cursor along
 * surface edges while the profile follows) is intentionally NOT implemented —
 * it needs incremental path tracing over surface topology with live preview
 * re-sweeps per mousemove; the pre-selected-path flow is the reliable
 * workhorse and the only flow SketchUp Web users are guided toward.
 */

import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useToolStore } from '@/store/toolStore'
import { getFaceVertexPositions, getVertexPos } from '@/core/GeometryModel'
import { raycastModel } from '@/core/InferenceEngine'
import { followMe } from '@/core/SweepOperations'

export class FollowMeTool extends BaseTool {
  readonly id: ToolId = 'followme'
  readonly name = 'Follow Me'
  readonly cursor = 'crosshair'
  readonly statusText = 'Follow Me: Select a path of edges, then click the face to extrude.'

  private hoveredFaceId: string | null = null

  activate(ctx: Parameters<BaseTool['activate']>[0]): void {
    super.activate(ctx)
    this.updateStatus()
    this.highlightPath()
  }

  deactivate(): void {
    this.hoveredFaceId = null
    super.deactivate()
  }

  /** Edge ids from the current selection, valid in the open edit context. */
  private getPathEdgeIds(): string[] {
    const model = this.getEditModel()
    return this.scene.selection.ids.filter(id => model.edges[id])
  }

  private updateStatus(): void {
    const n = this.getPathEdgeIds().length
    useToolStore.getState().setStatusText(
      n > 0
        ? `Follow Me: Click the face to extrude along the selected path (${n} edge${n === 1 ? '' : 's'}).`
        : 'Follow Me: No path selected — use the Select tool to select a chain of edges first, then click a face.',
    )
  }

  /** Re-draw temp visuals: selected path edges + hovered face highlight. */
  private highlightPath(): void {
    this.ctx.sceneSync.clearTemp()
    const model = this.getEditModel()
    for (const eid of this.getPathEdgeIds()) {
      const e = model.edges[eid]
      if (!e) continue
      this.ctx.sceneSync.addTempLine(getVertexPos(model, e.v1), getVertexPos(model, e.v2), 0xcc00cc)
    }
    if (this.hoveredFaceId) {
      const face = model.faces[this.hoveredFaceId]
      if (face) {
        const points = getFaceVertexPositions(model, face)
        this.ctx.sceneSync.addTempPolygon(points as Vec3[], 0x1a73e8, 0.25)
      }
    }
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)
    const { width, height } = this.ctx.getCanvasSize()
    const model = this.getEditModel()
    const ray = this.getRay(pos.x, pos.y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

    this.hoveredFaceId = hit && hit.type === 'face' ? hit.id : null
    this.highlightPath()
    useToolStore.getState().setCursor(this.hoveredFaceId ? 'crosshair' : 'default')
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return

    const pos = this.getCanvasPos(e)
    // Hover is only set by mousemove — raycast directly on a cold click.
    if (!this.hoveredFaceId) {
      const { width, height } = this.ctx.getCanvasSize()
      const ray = this.getRay(pos.x, pos.y, width, height)
      const hit = raycastModel(this.getEditModel(), ray, this.ctx.camera, width, height, pos.x, pos.y)
      if (hit && hit.type === 'face') this.hoveredFaceId = hit.id
    }
    if (!this.hoveredFaceId) return

    const pathEdgeIds = this.getPathEdgeIds()
    if (pathEdgeIds.length === 0) {
      this.updateStatus()
      return
    }

    const faceId = this.hoveredFaceId
    try {
      // followMe throws on invalid paths BEFORE applyModel runs (all geometry
      // helpers are immutable), so a rejection leaves the model untouched.
      this.applyEdit(m => followMe(m, faceId, pathEdgeIds).model)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      useToolStore.getState().setStatusText(`Follow Me: ${msg}`)
      return
    }

    this.scene.clearSelection()
    this.scene.pushToHistory('Follow Me')
    this.hoveredFaceId = null
    this.ctx.sceneSync.clearTemp()
    useToolStore.getState().setStatusText('Follow Me: Done. Select a new path to sweep again.')
  }

  protected onEscape(): void {
    this.hoveredFaceId = null
    super.onEscape()
    this.updateStatus()
  }
}
