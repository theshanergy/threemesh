import type { ToolId, Edge } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { raycastModel, raycastGuides } from '@/core/InferenceEngine'
import { getInstanceBounds } from '@/core/GroupOperations'
import { GUIDE_EXTENT } from '@/core/GeometryModel'
import { vec3Add, vec3Scale } from '@/utils/math3d'
import { raycastSectionPlanes, sectionPlaneFrame, sectionPlaneCorners } from '@/core/SectionPlanes'
import { getAnnotations, hitTestAnnotations, dimensionLayout } from '@/core/Annotations'
import { useUIStore } from '@/store/uiStore'

/**
 * Eraser modifier modes (P2.11, SketchUp parity):
 * - none        → erase
 * - Ctrl        → soften + smooth edges
 * - Shift       → hide edges (Edge.hidden)
 * - Ctrl+Shift  → unsoften/unsmooth (also unhides — pragmatic extra so hidden
 *                 edges can be restored with the eraser; annotated in TODO)
 * Modifier modes act on EDGES only; faces/instances/guides are untouched.
 */
type EraseMode = 'erase' | 'soften' | 'hide' | 'unsoften'

const MODE_STATUS: Record<EraseMode, string> = {
  erase: 'Eraser: Click or drag over edges and faces to erase. Ctrl = soften/smooth, Shift = hide, Ctrl+Shift = unsoften.',
  soften: 'Eraser (Ctrl): Click or drag over edges to soften/smooth them.',
  hide: 'Eraser (Shift): Click or drag over edges to hide them.',
  unsoften: 'Eraser (Ctrl+Shift): Click or drag over edges to unsoften/unsmooth them.',
}

const MODE_HISTORY: Record<EraseMode, string> = {
  erase: 'Erase',
  soften: 'Soften Edges',
  hide: 'Hide Edges',
  unsoften: 'Unsoften Edges',
}

export class EraseTool extends BaseTool {
  readonly id: ToolId = 'eraser'
  readonly name = 'Eraser'
  readonly cursor = 'cell'
  readonly statusText = MODE_STATUS.erase

  private hoveredId: string | null = null
  private isErasing = false
  /** Whether the current drag stroke changed anything — one history entry per stroke. */
  private strokeChanged = false
  private mode: EraseMode = 'erase'

  private modeFor(ctrl: boolean, shift: boolean): EraseMode {
    if (ctrl && shift) return 'unsoften'
    if (ctrl) return 'soften'
    if (shift) return 'hide'
    return 'erase'
  }

  /** Update the modifier mode; flushes the stroke when it changes mid-drag. */
  private setMode(mode: EraseMode): void {
    if (this.mode === mode) return
    this.flushStroke()
    this.mode = mode
    useToolStore.getState().setStatusText(MODE_STATUS[mode])
  }

  onKeyDown(e: KeyboardEvent): void {
    this.setMode(this.modeFor(e.ctrlKey || e.metaKey, e.shiftKey))
    super.onKeyDown(e)
  }

  onKeyUp(e: KeyboardEvent): void {
    const ctrl = e.key === 'Control' || e.key === 'Meta' ? false : e.ctrlKey || e.metaKey
    const shift = e.key === 'Shift' ? false : e.shiftKey
    this.setMode(this.modeFor(ctrl, shift))
    super.onKeyUp(e)
  }

  onMouseMove(e: MouseEvent): void {
    this.setMode(this.modeFor(e.ctrlKey || e.metaKey, e.shiftKey))
    const pos = this.getCanvasPos(e)
    const { width, height } = this.ctx.getCanvasSize()
    const model = this.getEditModel()

    const ray = this.getRay(pos.x, pos.y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

    this.ctx.sceneSync.clearTemp()

    // Modifier modes target EDGES only — skip guide/annotation/section-plane
    // handling entirely and highlight in blue instead of erase-red.
    if (this.mode !== 'erase') {
      if (hit && hit.type === 'edge') {
        this.hoveredId = hit.id
        const edge = model.edges[hit.id]
        if (edge) {
          const v1 = model.vertices[edge.v1]
          const v2 = model.vertices[edge.v2]
          if (v1 && v2) {
            this.ctx.sceneSync.addTempLine([v1.x, v1.y, v1.z], [v2.x, v2.y, v2.z], 0x1a73e8)
          }
        }
        if (this.isErasing) this.apply(hit.id)
      } else {
        this.hoveredId = null
      }
      return
    }

    // Guides are erasable (but not selectable). A guide hit wins over broad
    // face/instance hits underneath it; thin edge/vertex hits keep priority.
    const guideHit = raycastGuides(model, ray, this.ctx.camera, width, height, pos.x, pos.y)
    if (guideHit && (!hit || (hit.type !== 'edge' && hit.type !== 'vertex'))) {
      this.hoveredId = guideHit.id
      const guide = model.guides[guideHit.id]
      if (guide) {
        if (guide.type === 'line') {
          const a = vec3Add(guide.origin, vec3Scale(guide.direction, -GUIDE_EXTENT))
          const b = vec3Add(guide.origin, vec3Scale(guide.direction, GUIDE_EXTENT))
          this.ctx.sceneSync.addTempLine(a, b, 0xff2200)
        } else {
          this.ctx.sceneSync.addTempPoint([guide.x, guide.y, guide.z], 0xff2200)
        }
      }
      if (this.isErasing) this.apply(guideHit.id)
      return
    }

    // Annotations are erasable (root context only). Label hits win outright
    // (labels draw on top); line hits lose to thin edge/vertex picks.
    const sceneStore = useSceneStore.getState()
    if (sceneStore.editingPath.length === 0) {
      const annHit = hitTestAnnotations(sceneStore.model, this.ctx.camera, width, height, pos.x, pos.y)
      if (
        annHit &&
        (annHit.part === 'label' || !hit || (hit.type !== 'edge' && hit.type !== 'vertex'))
      ) {
        this.hoveredId = annHit.id
        const ann = getAnnotations(sceneStore.model)[annHit.id]
        if (ann) {
          if (ann.kind === 'dimension') {
            const layout = dimensionLayout(ann)
            this.ctx.sceneSync.addTempLine(layout.extA[0], layout.extA[1], 0xff2200)
            this.ctx.sceneSync.addTempLine(layout.extB[0], layout.extB[1], 0xff2200)
            this.ctx.sceneSync.addTempLine(layout.lineA, layout.lineB, 0xff2200)
          } else {
            this.ctx.sceneSync.addTempPoint(ann.anchor, 0xff2200)
          }
        }
        if (this.isErasing) this.apply(annHit.id)
        return
      }
    }

    // Section plane widgets are erasable (root context only, widgets visible).
    // Like guides: the widget loses to thin edge/vertex hits; against broad
    // face/instance hits the closer one wins.
    const store = useSceneStore.getState()
    if (store.editingPath.length === 0 && useUIStore.getState().viewOptions.sectionPlanes !== false) {
      const spHit = raycastSectionPlanes(store.model, ray)
      if (
        spHit &&
        (!hit || (hit.type !== 'edge' && hit.type !== 'vertex' && spHit.distance < hit.distance))
      ) {
        this.hoveredId = spHit.id
        const sp = store.model.sectionPlanes[spHit.id]
        if (sp) {
          const corners = sectionPlaneCorners(sectionPlaneFrame(store.model, sp))
          for (let i = 0; i < 4; i++) {
            this.ctx.sceneSync.addTempLine(corners[i], corners[(i + 1) % 4], 0xff2200)
          }
        }
        if (this.isErasing) this.apply(spHit.id)
        return
      }
    }

    if (hit) {
      this.hoveredId = hit.id
      // Highlight hovered entity
      if (hit.type === 'face') {
        const face = model.faces[hit.id]
        if (face) {
          const points = face.vertices.map(vid => {
            const v = model.vertices[vid]
            return [v.x, v.y, v.z] as [number, number, number]
          })
          this.ctx.sceneSync.addTempPolygon(points, 0xff2200, 0.3)
        }
      } else if (hit.type === 'edge') {
        const edge = model.edges[hit.id]
        if (edge) {
          const v1 = model.vertices[edge.v1]
          const v2 = model.vertices[edge.v2]
          this.ctx.sceneSync.addTempLine(
            [v1.x, v1.y, v1.z],
            [v2.x, v2.y, v2.z],
            0xff2200,
          )
        }
      } else if (hit.type === 'instance') {
        const bounds = getInstanceBounds(model, hit.id)
        if (bounds) this.ctx.sceneSync.addTempBox(bounds.min, bounds.max, 0xff2200)
      }

      if (this.isErasing) {
        this.apply(hit.id)
      }
    } else {
      this.hoveredId = null
    }
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    this.setMode(this.modeFor(e.ctrlKey || e.metaKey, e.shiftKey))
    this.isErasing = true
    this.strokeChanged = false
    if (this.hoveredId) this.apply(this.hoveredId)
  }

  onMouseUp(_e: MouseEvent): void {
    this.isErasing = false
    this.flushStroke()
  }

  deactivate(): void {
    this.isErasing = false
    this.flushStroke()
    super.deactivate()
  }

  /** Erase — or, in a modifier mode, update the edge's display flags. */
  private apply(id: string): void {
    const store = useSceneStore.getState()
    if (this.mode === 'erase') {
      store.removeEntitiesAction([id])
      this.strokeChanged = true
      this.hoveredId = null
      return
    }
    // Modifier modes only touch edges.
    const edge = this.getEditModel().edges[id]
    if (!edge) return
    const updates: Partial<Pick<Edge, 'soft' | 'smooth' | 'hidden'>> =
      this.mode === 'soften'
        ? { soft: true, smooth: true }
        : this.mode === 'hide'
          ? { hidden: true }
          : { soft: false, smooth: false, hidden: false }
    const before = store.modelVersion
    store.updateEdgesAction({ [id]: updates })
    if (useSceneStore.getState().modelVersion !== before) this.strokeChanged = true
    this.hoveredId = null
  }

  /** Push a single history entry covering everything changed in the stroke. */
  private flushStroke(): void {
    if (!this.strokeChanged) return
    this.strokeChanged = false
    useSceneStore.getState().pushToHistory(MODE_HISTORY[this.mode])
  }
}
