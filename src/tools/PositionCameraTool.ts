import * as THREE from 'three'
import type { ToolId, Vec3 } from '@/types'
import type { ToolContext } from './BaseTool'
import { BaseTool } from './BaseTool'
import { getToolManager } from '@/utils/globals'
import { forcePerspective, EYE_HEIGHT } from './cameraNav'

/** How far in front of the eye the new orbit target is placed (inches). */
const TARGET_DISTANCE = 100

/**
 * PositionCameraTool (P2.9) — click a point to stand there: the eye moves to
 * 66" (SketchUp default eye height) above the clicked point, keeping the
 * current view heading horizontally. Click-DRAG additionally sets the facing
 * direction from the drag vector. Either way the tool then auto-switches to
 * Look Around (SketchUp behavior).
 */
export class PositionCameraTool extends BaseTool {
	readonly id: ToolId = 'positioncamera'
	readonly name = 'Position Camera'
	readonly cursor = 'crosshair'
	readonly statusText = 'Position Camera: Click a point to place the camera at eye height (drag to set the facing direction).'

	private dragging = false
	private clickPoint: Vec3 | null = null
	private dragPoint: Vec3 | null = null
	private screenStartX = 0
	private screenStartY = 0

	activate(ctx: ToolContext): void {
		super.activate(ctx)
		// SketchUp forces perspective for first-person tools.
		forcePerspective()
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const pos = this.getCanvasPos(e)
		const inf = this.computeInferenceAt(pos.x, pos.y)
		if (inf.type === 'none') return
		this.clickPoint = inf.position
		this.dragPoint = null
		this.screenStartX = pos.x
		this.screenStartY = pos.y
		this.dragging = true
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		if (this.dragging && this.clickPoint && e.buttons & 1) {
			// Drag = choose the facing direction from click point to cursor.
			const inf = this.computeInferenceAt(pos.x, pos.y, this.clickPoint)
			this.dragPoint = inf.type === 'none' ? null : inf.position
			this.ctx.inferenceRenderer.clear()
			if (this.dragPoint) {
				this.ctx.inferenceRenderer.renderGizmoLine(this.clickPoint, this.dragPoint, '#528bff', true)
			}
			return
		}
		// Hover: show where the camera would be placed.
		const inf = this.computeInferenceAt(pos.x, pos.y)
		this.ctx.inferenceRenderer.render(inf, pos.x, pos.y)
	}

	onMouseUp(e: MouseEvent): void {
		if (e.button !== 0 || !this.dragging || !this.clickPoint) return
		this.dragging = false
		this.ctx.inferenceRenderer.clear()

		const pos = this.getCanvasPos(e)
		const dragDistPx = Math.hypot(pos.x - this.screenStartX, pos.y - this.screenStartY)

		const p = this.clickPoint
		const eye = new THREE.Vector3(p[0], p[1] + EYE_HEIGHT, p[2])

		// Facing: drag vector (horizontal) when dragged, else the current
		// camera heading projected to horizontal.
		const facing = new THREE.Vector3()
		if (dragDistPx > 8 && this.dragPoint) {
			facing.set(this.dragPoint[0] - p[0], 0, this.dragPoint[2] - p[2])
		}
		if (facing.lengthSq() < 1e-10) {
			const cc = this.ctx.cameraController
			cc.camera.getWorldDirection(facing)
			facing.y = 0
		}
		if (facing.lengthSq() < 1e-10) facing.set(0, 0, -1) // looking straight down — pick a default heading
		facing.normalize()

		const cc = this.ctx.cameraController
		const cam = cc.camera
		cam.position.copy(eye)
		// Horizontal heading: the target sits at eye height.
		cc.target.copy(eye).addScaledVector(facing, TARGET_DISTANCE)
		cam.up.set(0, 1, 0)
		cam.lookAt(cc.target)
		cc.notifyExternalMove()

		this.clickPoint = null
		this.dragPoint = null

		// SketchUp switches straight to Look Around after positioning.
		getToolManager()?.setActiveTool('lookaround')
	}

	deactivate(): void {
		this.dragging = false
		this.clickPoint = null
		this.dragPoint = null
		super.deactivate()
	}
}
