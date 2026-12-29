import type { SceneModel, ToolId } from '@/types'
import { BaseTool } from './BaseTool'
import { useUIStore } from '@/store/uiStore'
import { raycastModel } from '@/core/InferenceEngine'
import { surfaceFaceIds } from '@/core/Connectivity'
import { getPathInstances } from '@/core/EditContext'
import { setFacesMaterial } from '@/core/GeometryModel'

export class PaintTool extends BaseTool {
  readonly id: ToolId = 'paint'
  readonly name = 'Paint Bucket'
  readonly cursor = 'crosshair'
  readonly statusText = 'Paint Bucket: Click a face to apply the active material.'

  private activeMaterialId: string | null = null

  activate(ctx: Parameters<BaseTool['activate']>[0]): void {
    super.activate(ctx)
    // The palette can choose a material before the bucket is activated.
    const { materials } = this.scene.model
    if (!this.activeMaterialId || materials[this.activeMaterialId]?.id !== this.activeMaterialId) {
      this.activeMaterialId = Object.keys(materials)[0] ?? null
    }
  }

  setMaterial(materialId: string): void {
    this.activeMaterialId = materialId
  }

  private pickFace(model: SceneModel, e: MouseEvent): string | null {
    const pos = this.getCanvasPos(e)
    const { width, height } = this.ctx.getCanvasSize()
    const ray = this.getRay(pos.x, pos.y, width, height)
    // A dense triangle may have no pixels outside the ordinary edge snap
    // radius. Paint the closest surface, respecting closed components.
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y, 0)
    return hit?.type === 'face' ? hit.id : null
  }

  onMouseMove(e: MouseEvent): void {
    const model = this.getEditModel()
    const id = this.pickFace(model, e)
    this.ctx.sceneSync.clearTemp()
    if (id) this.highlightFace(model, id, 0xffaa00, 0.3)
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    this.ctx.sceneSync.clearTemp()
    const store = this.scene
    const { model, editingPath } = store
    const materialId = this.activeMaterialId
    if (!materialId || model.materials[materialId]?.id !== materialId) return

    const hidden = useUIStore.getState().viewOptions.hiddenGeometry
    const path = getPathInstances(model, editingPath)
    if (path.length !== editingPath.length || path.some(instance => {
      const layer = model.layers[instance.layerId]
      return instance.locked || layer?.locked || layer?.visible === false || (instance.hidden && !hidden)
    })) return

    // Pick again at the click. Camera, visibility, and edit context can all
    // change between pointer events, and touch may have no prior hover.
    const focus = this.getEditModel()
    const id = this.pickFace(focus, e)
    if (!id) return
    const ids = hidden ? [id] : surfaceFaceIds(focus, id)
    let next: SceneModel
    if (!path.length) {
      next = setFacesMaterial(model, ids, materialId)
    } else {
      const def = model.componentDefinitions[path[path.length - 1].definitionId]
      if (!def) return
      const geometry = setFacesMaterial(def.geometry, ids, materialId)
      if (geometry === def.geometry) return
      const componentDefinitions = { ...model.componentDefinitions, [def.id]: { ...def, geometry } }
      next = { ...model, componentDefinitions }
    }
    if (next !== model && store.applyModel(next)) store.pushToHistory('Paint')
  }
}
