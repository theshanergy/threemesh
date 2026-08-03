import * as THREE from 'three'
import type { ToolId } from '@/types'
import type { ToolContext } from './BaseTool'
import { BaseTool } from './BaseTool'
import { forcePerspective } from './cameraNav'

const WORLD_UP = new THREE.Vector3(0, 1, 0)

// Speeds scale with drag distance from the anchor (px past the dead zone).
const WALK_SPEED = 2.0 // inches/sec per pixel of vertical drag
const TURN_SPEED = 0.004 // radians/sec per pixel of horizontal drag
const PAN_SPEED = 2.0 // inches/sec per pixel (Shift+drag)
const DEAD_ZONE = 4 // px around the anchor with no motion

/**
 * WalkTool (P2.9) — click-drag walks: vertical drag moves forward/back along
 * the horizontal view direction (speed scales with drag distance), horizontal
 * drag turns (yaw). Motion runs on a rAF loop while the button is held, like
 * SketchUp. Shift+drag pans vertically/sideways instead (SketchUp modifier).
 *
 * ANNOTATED: the eye height stays constant — no terrain following or
 * collision (SketchUp Web follows terrain; out of scope this pass).
 */
export class WalkTool extends BaseTool {
	readonly id: ToolId = 'walk'
	readonly name = 'Walk'
	readonly cursor = 'all-scroll'
	readonly statusText = 'Walk: Drag up/down to walk forward/back, sideways to turn. Shift+drag pans.'

	private walking = false
	private anchorX = 0
	private anchorY = 0
	private curX = 0
	private curY = 0
	private shiftHeld = false
	private rafId: number | null = null
	private lastTime = 0

	activate(ctx: ToolContext): void {
		super.activate(ctx)
		// SketchUp forces perspective for first-person tools.
		forcePerspective()
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		this.anchorX = e.clientX
		this.anchorY = e.clientY
		this.curX = e.clientX
		this.curY = e.clientY
		this.shiftHeld = e.shiftKey
		this.walking = true
		this.lastTime = performance.now()
		this.startLoop()
	}

	onMouseMove(e: MouseEvent): void {
		if (!this.walking) return
		if (!(e.buttons & 1)) {
			this.stopLoop()
			return
		}
		this.curX = e.clientX
		this.curY = e.clientY
		this.shiftHeld = e.shiftKey
	}

	onMouseUp(e: MouseEvent): void {
		if (e.button !== 0) return
		this.stopLoop()
	}

	onKeyDown(e: KeyboardEvent): void {
		if (e.key === 'Shift') this.shiftHeld = true
		super.onKeyDown(e)
	}

	onKeyUp(e: KeyboardEvent): void {
		if (e.key === 'Shift') this.shiftHeld = false
		super.onKeyUp(e)
	}

	deactivate(): void {
		this.stopLoop()
		super.deactivate()
	}

	private startLoop(): void {
		if (this.rafId !== null) return
		const tick = () => {
			if (!this.walking) {
				this.rafId = null
				return
			}
			this.step()
			this.rafId = requestAnimationFrame(tick)
		}
		this.rafId = requestAnimationFrame(tick)
	}

	private stopLoop(): void {
		this.walking = false
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId)
			this.rafId = null
		}
	}

	/** One rAF step — advance/turn (or pan) proportionally to the drag offset. */
	private step(): void {
		const now = performance.now()
		const dt = Math.min((now - this.lastTime) / 1000, 0.1)
		this.lastTime = now
		if (dt <= 0) return

		const deadzone = (v: number) => (Math.abs(v) <= DEAD_ZONE ? 0 : v - Math.sign(v) * DEAD_ZONE)
		const dx = deadzone(this.curX - this.anchorX)
		const dy = deadzone(this.anchorY - this.curY) // up = positive = forward
		if (dx === 0 && dy === 0) return

		const cc = this.ctx.cameraController
		const cam = cc.camera

		const viewDir = new THREE.Vector3()
		cam.getWorldDirection(viewDir)

		if (this.shiftHeld) {
			// Shift = pan sideways / vertically (eye height changes here on purpose).
			const right = new THREE.Vector3().crossVectors(viewDir, WORLD_UP)
			if (right.lengthSq() < 1e-10) right.set(1, 0, 0)
			right.normalize()
			const delta = right
				.multiplyScalar(dx * PAN_SPEED * dt)
				.addScaledVector(WORLD_UP, dy * PAN_SPEED * dt)
			cam.position.add(delta)
			cc.target.add(delta)
		} else {
			// Turn: yaw the target around the eye (world up axis).
			if (dx !== 0) {
				const offset = cc.target.clone().sub(cam.position)
				offset.applyAxisAngle(WORLD_UP, -dx * TURN_SPEED * dt)
				cc.target.copy(cam.position).add(offset)
			}
			// Walk: advance along the HORIZONTAL view direction — eye height constant.
			if (dy !== 0) {
				const heading = new THREE.Vector3(viewDir.x, 0, viewDir.z)
				if (heading.lengthSq() > 1e-10) {
					heading.normalize()
					const step = heading.multiplyScalar(dy * WALK_SPEED * dt)
					cam.position.add(step)
					cc.target.add(step)
				}
			}
		}

		cam.up.set(0, 1, 0)
		cam.lookAt(cc.target)
		cc.notifyExternalMove()
	}
}
