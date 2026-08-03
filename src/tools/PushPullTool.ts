import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import { formatLength, vec3Dot, vec3Sub, vec3Scale, vec3Add, vec3Centroid } from '@/utils/math3d'
import { getFaceVertexPositions } from '@/core/GeometryModel'
import { pushPullFace } from '@/core/Operations'
import { raycastModel, computeConstrainedSnap } from '@/core/InferenceEngine'

interface PushPullState {
  hoveredFaceId: string | null
  isActive: boolean
  isClickMode: boolean
  activeFaceId: string | null
  activeFaceVertexIds: Set<string>
  startMouseX: number
  startMouseY: number
  /** The face centroid at activation (before any push/pull) */
  faceOrigin: Vec3 | null
  /** The face normal at activation */
  faceNormal: Vec3 | null
  /** The initial distance along the normal at mousedown (so drag starts from zero) */
  startAxisDistance: number
}

export class PushPullTool extends SnapshotBasedTool {
  readonly id: ToolId = 'pushpull'
  readonly name = 'Push/Pull'
  readonly cursor = 'ns-resize'
  readonly statusText = 'Push/Pull: Click a face to activate, then move mouse and click to confirm. Or hold and drag.'

  private state: PushPullState = {
    hoveredFaceId: null,
    isActive: false,
    isClickMode: false,
    activeFaceId: null,
    activeFaceVertexIds: new Set(),
    startMouseX: 0,
    startMouseY: 0,
    faceOrigin: null,
    faceNormal: null,
    startAxisDistance: 0,
  }

  deactivate(): void {
    if (this.state.isActive) {
      this.commitOperation()
    }
    super.deactivate()
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (this.state.isActive && this.state.activeFaceId) {
      const { width, height } = this.ctx.getCanvasSize()
      const ray = this.getRay(pos.x, pos.y, width, height)
      let distance = this.projectOntoNormalAxis(ray) - this.state.startAxisDistance

      // Check for constrained snaps (screen proximity + distance) against snapshot geometry
      const snap = this.modelSnapshot
        ? computeConstrainedSnap({
            startPoint: this.state.faceOrigin!,
            axis: this.state.faceNormal!,
            currentDistance: distance,
            model: this.modelSnapshot,
            excludeFaceId: this.state.activeFaceId!,
            excludeVertexIds: this.state.activeFaceVertexIds,
            camera: this.ctx.camera,
            canvasWidth: width,
            canvasHeight: height,
            mouseX: pos.x,
            mouseY: pos.y,
            screenSnapRadius: 20,
            worldSnapThreshold: 0.25,
          })
        : null

      if (snap) distance = snap.distance

      // Apply push/pull from snapshot without clearing selection or history
      const faceId = this.state.activeFaceId!
      this.previewFromSnapshot(m => pushPullFace(m, faceId, distance).model)
      useToolStore.getState().setMeasurement(formatLength(Math.abs(distance)), true)

      // Render — clear first, then layer everything without intermediate clears
      this.ctx.inferenceRenderer.clear()
      this.ctx.sceneSync.clearTemp()

      if (this.state.faceOrigin && this.state.faceNormal) {
        const snapPt = vec3Add(this.state.faceOrigin, vec3Scale(this.state.faceNormal, distance))

        // Blue dashed axis line from face origin to current position
        this.ctx.inferenceRenderer.renderGizmoLine(
          this.state.faceOrigin, snapPt, 'rgba(26, 115, 232, 0.5)', true,
        )

        if (snap) {
          // Highlight the reference face (from snapshot) in magenta
          if (snap.guideEntityType === 'face' && snap.guideEntityId && this.modelSnapshot) {
            const refFace = this.modelSnapshot.faces[snap.guideEntityId]
            if (refFace) {
              const pts = getFaceVertexPositions(this.modelSnapshot, refFace)
              this.ctx.sceneSync.addTempPolygon(pts as Vec3[], 0xcc00cc, 0.25)
            }
          }

          // Magenta guide line + snap dot (autoClear=false — axis line already drawn)
          this.ctx.inferenceRenderer.render(
            {
              type: 'onFace',
              position: snapPt,
              description: snap.label,
              guideSource: snap.guideSource,
              guideEntityType: snap.guideEntityType,
            },
            pos.x, pos.y,
            undefined,
            false, // don't clear — preserve axis line
          )
        }
      }
      return
    }

    // Hover detection (only when not active)
    const { width, height } = this.ctx.getCanvasSize()
    const model = this.scene.model
    const ray = this.getRay(pos.x, pos.y, width, height)
    const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()

    this.state.hoveredFaceId = hit && hit.type === 'face' ? hit.id : null

    if (this.state.hoveredFaceId) {
      // Highlight hovered face
      const face = model.faces[this.state.hoveredFaceId]
      if (face) {
        const points = getFaceVertexPositions(model, face)
        this.ctx.sceneSync.addTempPolygon(points as Vec3[], 0x1a73e8, 0.25)
      }
      useToolStore.getState().setCursor('ns-resize')
    } else {
      useToolStore.getState().setCursor('default')
    }
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return

    // If already in click mode, commit on the next click
    if (this.state.isClickMode) {
      this.commitOperation()
      return
    }

    if (!this.state.hoveredFaceId) return

    const pos = this.getCanvasPos(e)
    this.activateFace(this.state.hoveredFaceId, pos.x, pos.y)
    // Will determine hold-drag vs click on mouseup
  }

  onMouseUp(e: MouseEvent): void {
    if (!this.state.isActive || this.state.isClickMode) return

    const pos = this.getCanvasPos(e)
    const dx = pos.x - this.state.startMouseX
    const dy = pos.y - this.state.startMouseY
    const movedPx = Math.sqrt(dx * dx + dy * dy)

    if (movedPx < 4) {
      // Treat as a click — enter click mode (no commit yet)
      this.state.isClickMode = true
      useToolStore.getState().setStatusText('Push/Pull: Move mouse to set distance, then click to confirm.')
    } else {
      // Hold-drag release — commit immediately
      this.commitOperation()
    }
  }

  private activateFace(faceId: string, mouseX: number, mouseY: number): void {
    const model = this.scene.model
    const face = model.faces[faceId]

    // Compute the face centroid and normal
    let faceOrigin: Vec3 = [0, 0, 0]
    let faceNormal: Vec3 = [0, 1, 0]

    if (face) {
      const [nx, ny, nz] = face.normal as Vec3
      faceNormal = [nx, ny, nz]
      const facePoints = getFaceVertexPositions(model, face)
      faceOrigin = vec3Centroid(facePoints)
    }

    // Save snapshot before modifying
    this.saveSnapshot()

    this.state.isActive = true
    this.state.activeFaceId = faceId
    this.state.activeFaceVertexIds = face ? new Set(face.vertices) : new Set()
    this.state.startMouseX = mouseX
    this.state.startMouseY = mouseY
    this.state.faceOrigin = faceOrigin
    this.state.faceNormal = faceNormal

    // Compute starting axis distance so drag starts from zero
    const { width, height } = this.ctx.getCanvasSize()
    const ray = this.getRay(mouseX, mouseY, width, height)
    this.state.startAxisDistance = this.projectOntoNormalAxis(ray)

    this.scene.pushToHistory('Push/Pull')
    useToolStore.getState().setStatusText('Push/Pull: Drag to set distance.')
  }

  private commitOperation(): void {
    this.state.isActive = false
    this.state.isClickMode = false
    this.state.activeFaceId = null
    this.state.activeFaceVertexIds = new Set()
    this.state.faceOrigin = null
    this.state.faceNormal = null
    this.clearSnapshot()

    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
    this.ctx.sceneSync.clearTemp()
    this.ctx.inferenceRenderer.clear()
  }

  /**
   * Project a camera ray onto the push/pull normal axis (ray vs ray closest point).
   * Returns the parameter t along the face normal from faceOrigin.
   */
  private projectOntoNormalAxis(ray: { origin: Vec3; direction: Vec3 }): number {
    const origin = this.state.faceOrigin!
    const axis = this.state.faceNormal!

    // Closest point on the axis line to the camera ray
    const w0 = vec3Sub(origin, ray.origin)
    const b = vec3Dot(axis, ray.direction)
    const d = vec3Dot(axis, w0)
    const e = vec3Dot(ray.direction, w0)
    const denom = 1 - b * b  // a=1 (unit axis), c=1 (unit ray dir)

    if (Math.abs(denom) < 1e-8) {
      // Ray is parallel to axis — no unique solution
      return 0
    }

    return (b * e - d) / denom
  }
}

