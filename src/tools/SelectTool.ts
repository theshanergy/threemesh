import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { raycastModelAll, type RaycastHit } from '@/core/InferenceEngine'

export class SelectTool extends BaseTool {
  readonly id: ToolId = 'select'
  readonly name = 'Select'
  readonly cursor = 'default'
  readonly statusText = 'Select: Click to select. Shift+Click to add/remove. Drag to box-select.'

  // Rubber-band drag state
  private isRubberBanding = false
  private startX = 0
  private startY = 0

  // Multi-click tracking
  private clickCount = 0
  private lastClickTime = 0
  private lastClickX = 0
  private lastClickY = 0
  private lastHit: RaycastHit | null = null

  // Overlapping-face cycling: populated on every fresh click, cycled on slow
  // repeated clicks at the same screen position.
  private cycleHits: RaycastHit[] = []
  private cycleIndex = -1

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const pos = this.getCanvasPos(e)
    this.startX = pos.x
    this.startY = pos.y
    this.isRubberBanding = false
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (e.buttons === 1) {
      const dx = pos.x - this.startX
      const dy = pos.y - this.startY
      if (Math.sqrt(dx * dx + dy * dy) > 5) {
        this.isRubberBanding = true
        this.ctx.inferenceRenderer.clear()
        this.ctx.inferenceRenderer.renderRubberBand(this.startX, this.startY, pos.x, pos.y)
      }
    } else {
      this.ctx.inferenceRenderer.clear()
    }
  }

  onMouseUp(e: MouseEvent): void {
    if (e.button !== 0) return

    const pos = this.getCanvasPos(e)
    const { width, height } = this.ctx.getCanvasSize()

    if (this.isRubberBanding) {
      this.isRubberBanding = false
      this.clickCount = 0
      this.cycleHits = []
      this.cycleIndex = -1
      this.doRubberBandSelect(this.startX, this.startY, pos.x, pos.y, e.shiftKey)
      this.ctx.inferenceRenderer.clear()
      return
    }

    const now = Date.now()
    const dx = pos.x - this.lastClickX
    const dy = pos.y - this.lastClickY
    const isSamePosition = Math.sqrt(dx * dx + dy * dy) <= 5
    const isQuickRepeat = now - this.lastClickTime < 400 && isSamePosition

    if (isQuickRepeat) {
      this.clickCount++
    } else {
      this.clickCount = 1
    }
    this.lastClickTime = now
    this.lastClickX = pos.x
    this.lastClickY = pos.y

    if (this.clickCount >= 3) {
      this.clickCount = 0
      this.cycleHits = []
      this.cycleIndex = -1
      this.selectAllEntities()
    } else if (this.clickCount === 2) {
      this.cycleHits = []
      this.cycleIndex = -1
      this.doDoubleClickSelect(width, height)
    } else {
      // Single click: either a fresh pick or a slow repeated click at the same
      // position that cycles through overlapping faces.
      const isCycleClick = !isQuickRepeat && isSamePosition && this.cycleHits.length > 1
      if (isCycleClick) {
        this.lastHit = this.doCycleSelect(e.shiftKey)
      } else {
        this.lastHit = this.doClickSelect(pos.x, pos.y, e.shiftKey, width, height)
      }
    }

    this.ctx.inferenceRenderer.clear()
  }

  private doClickSelect(x: number, y: number, additive: boolean, width: number, height: number): RaycastHit | null {
    const model = useSceneStore.getState().model
    const ray = this.getRay(x, y, width, height)
    const allHits = raycastModelAll(model, ray, this.ctx.camera, width, height, x, y)

    // Collect all face hits for potential cycling on subsequent slow clicks.
    this.cycleHits = allHits.filter(h => h.type === 'face')
    // cycleIndex points to whichever face is currently "active". If the winning
    // hit is itself a face it will be cycleHits[0]; if it's an edge/vertex we
    // start at -1 so the first cycle advances to 0.
    const hit = allHits[0] ?? null
    this.cycleIndex = hit?.type === 'face' ? 0 : -1

    if (!hit) {
      if (!additive) useSceneStore.getState().clearSelection()
      return null
    }

    if (additive) {
      const { selection } = useSceneStore.getState()
      if (selection.ids.includes(hit.id)) {
        useSceneStore.getState().removeFromSelection([hit.id])
      } else {
        useSceneStore.getState().addToSelection([hit.id])
      }
    } else {
      useSceneStore.getState().setSelection([hit.id])
    }

    this.updateStatusForSelection()

    if (this.cycleHits.length > 1) {
      useToolStore.getState().setStatusText(
        `${this.cycleHits.length} overlapping faces — click again to cycle`,
      )
    }

    return hit
  }

  /** Advance to the next overlapping face in the cycle list. */
  private doCycleSelect(additive: boolean): RaycastHit | null {
    if (this.cycleHits.length === 0) return this.lastHit

    this.cycleIndex = (this.cycleIndex + 1) % this.cycleHits.length
    const hit = this.cycleHits[this.cycleIndex]

    if (additive) {
      const { selection } = useSceneStore.getState()
      if (selection.ids.includes(hit.id)) {
        useSceneStore.getState().removeFromSelection([hit.id])
      } else {
        useSceneStore.getState().addToSelection([hit.id])
      }
    } else {
      useSceneStore.getState().setSelection([hit.id])
    }

    this.updateStatusForSelection()

    const current = this.cycleIndex + 1
    const total = this.cycleHits.length
    useToolStore.getState().setStatusText(
      `Overlapping face ${current}/${total} — click again to cycle`,
    )

    return hit
  }

  private doDoubleClickSelect(width: number, height: number): void {
    // Use the hit from the preceding single click; re-raycast only if unavailable
    const { model } = useSceneStore.getState()
    const hit = this.lastHit ?? (raycastModelAll(
      model, this.getRay(this.lastClickX, this.lastClickY, width, height),
      this.ctx.camera, width, height, this.lastClickX, this.lastClickY,
    )[0] ?? null)

    if (!hit) {
      useSceneStore.getState().clearSelection()
      return
    }

    // Resolve to a face regardless of whether an edge/vertex was directly hit
    const faceId = this.resolveFace(model, hit)
    if (!faceId) {
      useSceneStore.getState().setSelection([hit.id])
      return
    }

    const faceVertices = new Set(model.faces[faceId].vertices)
    const ids = [faceId, ...Object.values(model.edges)
      .filter(e => faceVertices.has(e.v1) && faceVertices.has(e.v2))
      .map(e => e.id)]

    useSceneStore.getState().setSelection(ids)
    this.updateStatusForSelection()
  }

  /** Find the face that owns a hit entity (face → itself, edge/vertex → containing face). */
  private resolveFace(model: ReturnType<typeof useSceneStore.getState>['model'], hit: RaycastHit): string | null {
    if (hit.type === 'face') return hit.id
    if (hit.type === 'edge') {
      const { v1, v2 } = model.edges[hit.id] ?? {}
      return Object.values(model.faces).find(f => f.vertices.includes(v1) && f.vertices.includes(v2))?.id ?? null
    }
    // vertex
    return Object.values(model.faces).find(f => f.vertices.includes(hit.id))?.id ?? null
  }

  private selectAllEntities(): void {
    const { model } = useSceneStore.getState()
    useSceneStore.getState().setSelection([...Object.keys(model.faces), ...Object.keys(model.edges)])
    this.updateStatusForSelection()
  }

  private doRubberBandSelect(x1: number, y1: number, x2: number, y2: number, additive: boolean): void {
    const model = useSceneStore.getState().model
    const { width, height } = this.ctx.getCanvasSize()

    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2)
    const minY = Math.min(y1, y2), maxY = Math.max(y1, y2)

    const selectedIds: string[] = []

    // Check all faces
    for (const face of Object.values(model.faces)) {
      for (const vId of face.vertices) {
        const v = model.vertices[vId]
        if (!v) continue
        const screen = this.worldToScreen([v.x, v.y, v.z], width, height)
        if (screen[0] >= minX && screen[0] <= maxX && screen[1] >= minY && screen[1] <= maxY) {
          selectedIds.push(face.id)
          break
        }
      }
    }

    // Check edges
    for (const edge of Object.values(model.edges)) {
      const v1 = model.vertices[edge.v1]
      const v2 = model.vertices[edge.v2]
      if (!v1 || !v2) continue
      const s1 = this.worldToScreen([v1.x, v1.y, v1.z], width, height)
      const s2 = this.worldToScreen([v2.x, v2.y, v2.z], width, height)
      if (
        (s1[0] >= minX && s1[0] <= maxX && s1[1] >= minY && s1[1] <= maxY) &&
        (s2[0] >= minX && s2[0] <= maxX && s2[1] >= minY && s2[1] <= maxY)
      ) {
        selectedIds.push(edge.id)
      }
    }

    if (additive) {
      useSceneStore.getState().addToSelection(selectedIds)
    } else {
      useSceneStore.getState().setSelection(selectedIds)
    }

    this.updateStatusForSelection()
  }

  private updateStatusForSelection(): void {
    const { selection, model } = useSceneStore.getState()
    const count = selection.ids.length
    if (count === 0) {
      useToolStore.getState().setStatusText(this.statusText)
    } else {
      useToolStore.getState().setStatusText(
        `${count} entit${count === 1 ? 'y' : 'ies'} selected. Press Delete to remove.`,
      )
    }
  }

  onKeyDown(e: KeyboardEvent): void {
    super.onKeyDown(e)
    const store = useSceneStore.getState()

    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (store.selection.ids.length > 0) {
        store.pushToHistory('Delete')
        store.removeEntitiesAction(store.selection.ids)
        store.clearSelection()
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
      e.preventDefault()
      this.selectAllEntities()
    }
  }
}
