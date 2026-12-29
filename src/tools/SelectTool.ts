import type { SceneModel, ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { isSceneCurrent } from '@/store/sceneRevision'
import { useToolStore } from '@/store/toolStore'
import { useUIStore } from '@/store/uiStore'
import { raycastModelAll, isEntitySelectable, type RaycastHit } from '@/core/InferenceEngine'
import { allConnectedIds, surfaceFaceIds, surfaceBoundaryEdgeIds } from '@/core/Connectivity'
import { findEdge } from '@/core/GeometryModel'
import { getInstanceWorldVertexPositions } from '@/core/GroupOperations'
import { raycastSectionPlanes, toggleSectionPlaneActive, type SectionPlaneHit } from '@/core/SectionPlanes'
import { annotationLabelText, getAnnotations, hitTestAnnotations, setDimensionText, updateAnnotation, type AnnotationHit } from '@/core/Annotations'
import { formatLength, vec3Distance } from '@/utils/math3d'
import { showPromptDialog } from '@/store/dialogStore'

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
  private lastModelVersion = -1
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
    // Layer changes and replacement documents invalidate cached picks.
    const { modelVersion } = useSceneStore.getState()
    const isSamePosition = this.lastModelVersion === modelVersion && Math.sqrt(dx * dx + dy * dy) <= 5
    this.lastModelVersion = modelVersion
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
      this.doTripleClickSelect(width, height)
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

  /**
   * Section plane widget picking (root context only, widgets visible). A
   * widget hit wins over face/instance hits only when it is CLOSER along the
   * pick ray; edge/vertex hits always keep priority (the quad is huge).
   */
  private pickSectionPlane(ray: { origin: Vec3; direction: Vec3 }, against: RaycastHit | null): SectionPlaneHit | null {
    const store = useSceneStore.getState()
    if (store.editingPath.length > 0) return null
    if (useUIStore.getState().viewOptions.sectionPlanes === false) return null
    const spHit = raycastSectionPlanes(store.model, ray)
    if (!spHit) return null
    if (!against) return spHit
    if (against.type === 'edge' || against.type === 'vertex') return null
    return spHit.distance < against.distance ? spHit : null
  }

  /**
   * Annotation picking (root context only) — screen-space hit on the label
   * pill or the dimension/leader lines. Label hits outrank everything (labels
   * draw on top of the scene); line hits lose to thin edge/vertex picks,
   * mirroring the guide priority rules.
   */
  private pickAnnotation(x: number, y: number, width: number, height: number, against: RaycastHit | null): AnnotationHit | null {
    const store = useSceneStore.getState()
    if (store.editingPath.length > 0) return null
    const annHit = hitTestAnnotations(store.model, this.ctx.camera, width, height, x, y)
    if (!annHit) return null
    if (annHit.part === 'label') return annHit
    if (against && (against.type === 'edge' || against.type === 'vertex')) return null
    return annHit
  }

  /**
   * SketchUp surfaces: a face joined to neighbors by SOFT edges picks as the
   * whole welded set — EXCEPT when View > Hidden Geometry is on, which lets
   * the user pick individual member faces (soft edges render dashed then).
   */
  private expandFaceToSurface(model: SceneModel, faceId: string): string[] {
    if (!isEntitySelectable(model, faceId)) return []
    if (useUIStore.getState().viewOptions.hiddenGeometry) return [faceId]
    return surfaceFaceIds(model, faceId)
  }

  /** Toggle-aware selection apply: additive clicks toggle the WHOLE id set
   *  in/out (a partially selected surface is completed, a fully selected one
   *  is removed — single-face behavior generalized). */
  private applyPick(ids: string[], additive: boolean): void {
    const store = useSceneStore.getState()
    if (additive) {
      const selected = new Set(store.selection.ids)
      if (ids.every(id => selected.has(id))) {
        store.removeFromSelection(ids)
      } else {
        store.addToSelection(ids)
      }
    } else {
      store.setSelection(ids)
    }
  }

  private doClickSelect(x: number, y: number, additive: boolean, width: number, height: number): RaycastHit | null {
    const model = this.getEditModel()
    const ray = this.getRay(x, y, width, height)
    const allHits = raycastModelAll(model, ray, this.ctx.camera, width, height, x, y)

    // Collect face hits for potential cycling on subsequent slow clicks.
    // Faces welded into one surface count as ONE cycle stop — keep only the
    // nearest hit of each surface.
    const seenSurfaceFaces = new Set<string>()
    this.cycleHits = []
    for (const h of allHits) {
      if (h.type !== 'face') continue
      if (seenSurfaceFaces.has(h.id)) continue
      for (const id of this.expandFaceToSurface(model, h.id)) seenSurfaceFaces.add(id)
      this.cycleHits.push(h)
    }
    // cycleIndex points to whichever face is currently "active". If the winning
    // hit is itself a face it will be cycleHits[0]; if it's an edge/vertex we
    // start at -1 so the first cycle advances to 0.
    const hit = allHits[0] ?? null
    this.cycleIndex = hit?.type === 'face' ? 0 : -1

    // Annotation under the cursor → select it (dimension/text, P2.6).
    const annHit = this.pickAnnotation(x, y, width, height, hit)
    if (annHit) {
      this.cycleHits = []
      this.cycleIndex = -1
      if (additive) {
        const { selection } = useSceneStore.getState()
        if (selection.ids.includes(annHit.id)) {
          useSceneStore.getState().removeFromSelection([annHit.id])
        } else {
          useSceneStore.getState().addToSelection([annHit.id])
        }
      } else {
        useSceneStore.getState().setSelection([annHit.id])
      }
      const ann = getAnnotations(useSceneStore.getState().model)[annHit.id]
      useToolStore.getState().setStatusText(
        ann?.kind === 'dimension'
          ? 'Dimension selected. Double-click to edit its text, Move to reposition, Delete to remove.'
          : 'Text selected. Double-click to edit, Move to reposition, Delete to remove.',
      )
      return null
    }

    // Section plane widget in front of the winning hit → select the plane.
    const spHit = this.pickSectionPlane(ray, hit)
    if (spHit) {
      this.cycleHits = []
      this.cycleIndex = -1
      if (additive) {
        const { selection } = useSceneStore.getState()
        if (selection.ids.includes(spHit.id)) {
          useSceneStore.getState().removeFromSelection([spHit.id])
        } else {
          useSceneStore.getState().addToSelection([spHit.id])
        }
      } else {
        useSceneStore.getState().setSelection([spHit.id])
      }
      useToolStore.getState().setStatusText(
        'Section plane selected. Move/Rotate to reposition, double-click to toggle the cut, Delete to remove.',
      )
      return null
    }

    if (!hit) {
      if (!additive) useSceneStore.getState().clearSelection()
      return null
    }

    // A face hit picks its whole surface (soft-edge-welded set).
    const ids = hit.type === 'face' ? this.expandFaceToSurface(model, hit.id) : [hit.id]
    this.applyPick(ids, additive)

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

    // Each cycle stop is a surface (or lone face) — pick the whole set.
    this.applyPick(this.expandFaceToSurface(this.getEditModel(), hit.id), additive)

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
    const model = this.getEditModel()
    const ray = this.getRay(this.lastClickX, this.lastClickY, width, height)
    const hit = this.lastHit ?? (raycastModelAll(
      model, ray,
      this.ctx.camera, width, height, this.lastClickX, this.lastClickY,
    )[0] ?? null)

    // Double-click on an annotation → prompt-edit its text (P2.6).
    const annHit = this.pickAnnotation(this.lastClickX, this.lastClickY, width, height, hit)
    if (annHit) {
      this.editAnnotationText(annHit.id)
      return
    }

    // Double-click on a section plane widget toggles its cut (SketchUp parity).
    const spHit = this.pickSectionPlane(ray, hit)
    if (spHit) {
      const store = useSceneStore.getState()
      const wasActive = !!store.model.sectionPlanes?.[spHit.id]?.active
      store.applyModel(toggleSectionPlaneActive(store.model, spHit.id))
      store.setSelection([spHit.id])
      store.pushToHistory(wasActive ? 'Deactivate Section Cut' : 'Activate Section Cut')
      useToolStore.getState().setStatusText(wasActive ? 'Section cut deactivated.' : 'Section cut activated.')
      return
    }

    if (!hit) {
      // Double-click on empty space closes the innermost edit context.
      const store = useSceneStore.getState()
      if (store.editingPath.length > 0) {
        store.closeEditContext()
        this.updateStatusForSelection()
      } else {
        store.clearSelection()
      }
      return
    }

    // Instances: double-click opens the instance for edit-in-place.
    if (hit.type === 'instance') {
      useSceneStore.getState().openEditContext(hit.id)
      this.updateStatusForSelection()
      return
    }

    // Resolve to a face regardless of whether an edge/vertex was directly hit
    const faceId = this.resolveFace(model, hit)
    if (!faceId) {
      useSceneStore.getState().setSelection([hit.id])
      return
    }

    // A visible face can border edges on a different, locked layer.
    // Follow actual boundary pairs, including cutouts and excluding chords.
    const surface = this.expandFaceToSurface(model, faceId)
    const ids = [...surface]
    if (surface.length > 1) {
      for (const id of surfaceBoundaryEdgeIds(model, surface)) ids.push(id)
    } else {
      const face = model.faces[faceId]
      for (const loop of [face.vertices, ...(face.holes ?? [])]) {
        for (let i = 0; i < loop.length; i++) {
          const edge = findEdge(model, loop[i], loop[(i + 1) % loop.length])
          if (edge && isEntitySelectable(model, edge.id)) ids.push(edge.id)
        }
      }
    }

    useSceneStore.getState().setSelection(ids)
    this.updateStatusForSelection()
  }

  /**
   * Dialog-edit an annotation's text (P3.10 modal prompt). Dimensions: empty
   * input clears the override (back to the measured length); Cancel leaves it
   * untouched. A reopened document may reuse the same annotation ids.
   */
  private editAnnotationText(id: string): void {
    const store = useSceneStore.getState()
    const ann = getAnnotations(store.model)[id]
    if (!ann) return

    if (ann.kind === 'dimension') {
      const measured = formatLength(vec3Distance(ann.a, ann.b))
      void showPromptDialog({
        title: 'Edit Dimension Text',
        label: `Empty = measured length (${measured})`,
        initial: annotationLabelText(ann),
        confirmLabel: 'Apply',
      }).then(input => {
        if (input === null || !isSceneCurrent(store)) return
        const trimmed = input.trim()
        const override = trimmed.length === 0 || trimmed === measured ? undefined : trimmed
        if (override === ann.text) return
        store.applyModel(setDimensionText(store.model, id, override))
        store.setSelection([id])
        store.pushToHistory('Edit Dimension Text')
      })
    } else {
      void showPromptDialog({
        title: 'Edit Text',
        label: 'Text',
        initial: ann.text,
        confirmLabel: 'Apply',
      }).then(input => {
        if (!input?.trim() || input.trim() === ann.text || !isSceneCurrent(store)) return
        store.applyModel(updateAnnotation(store.model, id, { text: input.trim() }))
        store.setSelection([id])
        store.pushToHistory('Edit Text')
      })
    }
  }

  /** Find the face that owns a hit entity (face → itself, edge/vertex → containing face). */
  private resolveFace(model: ReturnType<typeof useSceneStore.getState>['model'], hit: RaycastHit): string | null {
    if (hit.type === 'face') return isEntitySelectable(model, hit.id) ? hit.id : null
    const edge = model.edges[hit.id]
    for (const face of Object.values(model.faces)) {
      if (!isEntitySelectable(model, face.id)) continue
      for (const loop of [face.vertices, ...(face.holes ?? [])]) {
        if (hit.type === 'vertex' && loop.includes(hit.id)) return face.id
        if (!edge) continue
        const i = loop.indexOf(edge.v1)
        if (i >= 0 && (loop[(i + 1) % loop.length] === edge.v2 ||
          loop[(i + loop.length - 1) % loop.length] === edge.v2)) return face.id
      }
    }
    return null
  }

  /** Escape pops the innermost edit context (SketchUp behavior). */
  protected onEscape(): void {
    super.onEscape()
    const store = useSceneStore.getState()
    if (store.editingPath.length > 0) {
      store.closeEditContext()
      this.updateStatusForSelection()
    }
  }

  /**
   * Triple-click selects everything CONNECTED to the clicked entity — flood
   * across shared vertices, hole rings included (SketchUp parity) — NOT the
   * whole model. Re-raycasts in the CURRENT edit context because the
   * preceding double-click may have opened an instance for editing; in that
   * case the third click floods the connected geometry inside it (SketchUp
   * behavior for triple-clicking a group/component). Locked/hidden entities
   * are excluded by the raycast and the P3.4 guards in allConnectedIds.
   */
  private doTripleClickSelect(width: number, height: number): void {
    const model = this.getEditModel()
    const ray = this.getRay(this.lastClickX, this.lastClickY, width, height)
    const hit = raycastModelAll(
      model, ray,
      this.ctx.camera, width, height, this.lastClickX, this.lastClickY,
    )[0] ?? null

    // Empty space: clicks 1–2 already cleared the selection — nothing to do.
    if (!hit) return

    // Instance still under the cursor (e.g. the double-click could not open
    // it) → select just that instance.
    if (hit.type === 'instance') {
      if (isEntitySelectable(model, hit.id)) useSceneStore.getState().setSelection([hit.id])
      this.updateStatusForSelection()
      return
    }

    const ids = allConnectedIds(model, [hit.id])
    useSceneStore.getState().setSelection(ids.length > 0 ? ids : [hit.id])
    this.updateStatusForSelection()
  }

  private doRubberBandSelect(x1: number, y1: number, x2: number, y2: number, additive: boolean): void {
    const model = this.getEditModel()
    const { width, height } = this.ctx.getCanvasSize()

    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2)
    const minY = Math.min(y1, y2), maxY = Math.max(y1, y2)

    const selectedIds: string[] = []

    // Check all faces (hidden / invisible-layer / locked-tag entities are
    // excluded from rubber-band selection — P3.4).
    for (const face of Object.values(model.faces)) {
      if (!isEntitySelectable(model, face.id)) continue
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
      if (!isEntitySelectable(model, edge.id)) continue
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

    // Check component instances (all world-space vertices inside the band)
    for (const instanceId of Object.keys(model.componentInstances)) {
      if (!isEntitySelectable(model, instanceId)) continue
      const positions = getInstanceWorldVertexPositions(model, instanceId)
      if (positions.length === 0) continue
      const fullyInside = positions.every(p => {
        const s = this.worldToScreen(p, width, height)
        return s[0] >= minX && s[0] <= maxX && s[1] >= minY && s[1] <= maxY
      })
      if (fullyInside) selectedIds.push(instanceId)
    }

    if (additive) {
      useSceneStore.getState().addToSelection(selectedIds)
    } else {
      useSceneStore.getState().setSelection(selectedIds)
    }

    this.updateStatusForSelection()
  }

  private updateStatusForSelection(): void {
    const { selection } = useSceneStore.getState()
    const count = selection.ids.length
    if (count === 0) {
      useToolStore.getState().setStatusText(this.statusText)
    } else {
      useToolStore.getState().setStatusText(
        `${count} entit${count === 1 ? 'y' : 'ies'} selected. Press Delete to remove.`,
      )
    }
  }
}
