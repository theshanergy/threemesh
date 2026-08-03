import * as THREE from 'three'
import type { ToolId } from '@/types'
import type { ToolContext } from './BaseTool'
import { BaseTool } from './BaseTool'
import { useToolStore } from '@/store/toolStore'
import { formatLength } from '@/utils/math3d'
import type { ParsedMeasurement } from '@/utils/measurement'
import { forcePerspective, MAX_PITCH } from './cameraNav'

const LOOK_SPEED = 0.003 // radians per pixel
const WORLD_UP = new THREE.Vector3(0, 1, 0)

/**
 * LookAroundTool (P2.9) — drag turns the camera in place: yaw around the
 * world-up axis through the eye, pitch clamped to ±89°. The eye never moves;
 * the orbit target swings around it (at its current distance) so subsequent
 * orbit/pan behave sensibly. Wheel zoom is unchanged (CameraController).
 * The VCB shows the eye height; typing a length sets the eye height above
 * the ground plane (view direction preserved).
 */
export class LookAroundTool extends BaseTool {
	readonly id: ToolId = 'lookaround'
	readonly name = 'Look Around'
	readonly cursor = 'grab'
	readonly statusText = 'Look Around: Drag to turn the camera in place. Type a value to set the eye height.'

	private dragging = false
	private lastX = 0
	private lastY = 0

	activate(ctx: ToolContext): void {
		super.activate(ctx)
		// SketchUp forces perspective for first-person tools.
		forcePerspective()
		this.showEyeHeight()
	}

	private showEyeHeight(): void {
		const eyeY = this.ctx.cameraController.camera.position.y
		useToolStore.getState().setMeasurement(formatLength(eyeY), true)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		this.dragging = true
		this.lastX = e.clientX
		this.lastY = e.clientY
		useToolStore.getState().setCursor('grabbing')
	}

	onMouseMove(e: MouseEvent): void {
		if (!this.dragging) return
		if (!(e.buttons & 1)) {
			this.dragging = false
			useToolStore.getState().setCursor(this.cursor)
			return
		}
		const dx = e.clientX - this.lastX
		const dy = e.clientY - this.lastY
		this.lastX = e.clientX
		this.lastY = e.clientY
		this.look(dx, dy)
	}

	onMouseUp(e: MouseEvent): void {
		if (e.button !== 0) return
		this.dragging = false
		useToolStore.getState().setCursor(this.cursor)
	}

	deactivate(): void {
		this.dragging = false
		super.deactivate()
	}

	/** Rotate the view direction about the fixed eye point. */
	private look(dx: number, dy: number): void {
		const cc = this.ctx.cameraController
		const cam = cc.camera
		const eye = cam.position

		const offset = cc.target.clone().sub(eye)
		const dist = Math.max(offset.length(), 1e-6)
		const dir = offset.multiplyScalar(1 / dist)

		let pitch = Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1))
		const heading = new THREE.Vector3(dir.x, 0, dir.z)
		if (heading.lengthSq() < 1e-12) {
			heading.set(0, 0, -1)
		} else {
			heading.normalize()
		}

		// Drag right = turn right (clockwise from above = negative around +Y);
		// drag down = look down.
		heading.applyAxisAngle(WORLD_UP, -dx * LOOK_SPEED)
		pitch = THREE.MathUtils.clamp(pitch - dy * LOOK_SPEED, -MAX_PITCH, MAX_PITCH)

		const newDir = heading.multiplyScalar(Math.cos(pitch))
		newDir.y = Math.sin(pitch)

		cc.target.copy(eye).addScaledVector(newDir, dist)
		cam.up.set(0, 1, 0)
		cam.lookAt(cc.target)
		cc.notifyExternalMove()
	}

	/** Typed length = eye height above the ground plane (SketchUp VCB). */
	applyMeasurement(parsed: ParsedMeasurement): boolean {
		if (parsed.kind !== 'length' || !Number.isFinite(parsed.value)) return false
		const cc = this.ctx.cameraController
		const cam = cc.camera
		const delta = parsed.value - cam.position.y
		cam.position.y = parsed.value
		cc.target.y += delta // keep the view direction unchanged
		cam.up.set(0, 1, 0)
		cam.lookAt(cc.target)
		cc.notifyExternalMove()
		this.showEyeHeight()
		return true
	}
}
