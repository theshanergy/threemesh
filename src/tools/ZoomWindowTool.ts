import * as THREE from 'three'
import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { raycastModelAll } from '@/core/InferenceEngine'

/**
 * ZoomWindowTool (P2.8b) — drag a rectangle, release to fit the camera to the
 * enclosed world-space region. The view direction is kept; only distance and
 * target change (flown with the P1.8 tween).
 *
 * Depth resolution: the 4 corners + center are raycast against model geometry
 * and the ground plane; the average hit depth defines a view-perpendicular
 * plane whose intersection with the corner rays gives the world rectangle to
 * frame. With no hits at all, the scene bounds (then the current orbit
 * target) provide the depth. In orthographic mode the fit moves the master
 * perspective camera and the per-frame ortho mirror follows, adjusting the
 * frustum to the same region.
 */
export class ZoomWindowTool extends BaseTool {
	readonly id: ToolId = 'zoomwindow'
	readonly name = 'Zoom Window'
	readonly cursor = 'zoom-in'
	readonly statusText = 'Zoom Window: Drag a rectangle to zoom the camera to that region. Esc cancels.'

	private dragging = false
	private startX = 0
	private startY = 0

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const pos = this.getCanvasPos(e)
		this.startX = pos.x
		this.startY = pos.y
		this.dragging = true
	}

	onMouseMove(e: MouseEvent): void {
		if (!this.dragging) return
		if (!(e.buttons & 1)) {
			// Button released outside the viewport — abandon the drag.
			this.dragging = false
			this.ctx.inferenceRenderer.clear()
			return
		}
		const pos = this.getCanvasPos(e)
		this.ctx.inferenceRenderer.clear()
		this.ctx.inferenceRenderer.renderRubberBand(this.startX, this.startY, pos.x, pos.y)
	}

	onMouseUp(e: MouseEvent): void {
		if (e.button !== 0 || !this.dragging) return
		this.dragging = false
		this.ctx.inferenceRenderer.clear()

		const pos = this.getCanvasPos(e)
		// Ignore degenerate drags (a plain click).
		if (Math.abs(pos.x - this.startX) < 5 || Math.abs(pos.y - this.startY) < 5) return
		this.zoomToWindow(this.startX, this.startY, pos.x, pos.y)
	}

	protected onEscape(): void {
		// Escape cancels an in-progress drag; otherwise nothing (tool stays).
		this.dragging = false
		super.onEscape()
	}

	deactivate(): void {
		this.dragging = false
		super.deactivate()
	}

	// ─── Fit math ───────────────────────────────────────────────────────────────

	private zoomToWindow(ax: number, ay: number, bx: number, by: number): void {
		const { width, height } = this.ctx.getCanvasSize()
		const cc = this.ctx.cameraController
		const cam = cc.camera // master perspective camera (ortho mirrors it)

		const x1 = Math.min(ax, bx)
		const x2 = Math.max(ax, bx)
		const y1 = Math.min(ay, by)
		const y2 = Math.max(ay, by)
		const cx = (x1 + x2) / 2
		const cy = (y1 + y2) / 2

		const viewDir = new THREE.Vector3()
		cam.getWorldDirection(viewDir)
		const camPos = cam.position.clone()

		// 1) Sample geometry/ground depth at the 4 corners + center.
		const model = useSceneStore.getState().model
		const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
		const samples: Array<[number, number]> = [[x1, y1], [x2, y1], [x1, y2], [x2, y2], [cx, cy]]
		const depths: number[] = []
		for (const [sx, sy] of samples) {
			const ray = this.getRay(sx, sy, width, height)
			let best: number | null = null
			for (const hit of raycastModelAll(model, ray, this.ctx.camera, width, height, sx, sy, 4)) {
				const d =
					(hit.point[0] - camPos.x) * viewDir.x +
					(hit.point[1] - camPos.y) * viewDir.y +
					(hit.point[2] - camPos.z) * viewDir.z
				if (d > cc.minDistance && (best === null || d < best)) best = d
			}
			if (best === null) {
				// Ground plane fallback per-ray.
				const tRay = new THREE.Ray(new THREE.Vector3(...ray.origin), new THREE.Vector3(...ray.direction))
				const gp = tRay.intersectPlane(groundPlane, new THREE.Vector3())
				if (gp) {
					const d = gp.clone().sub(camPos).dot(viewDir)
					if (d > cc.minDistance) best = d
				}
			}
			if (best !== null) depths.push(best)
		}

		let depth: number
		if (depths.length > 0) {
			// Nearest sample depth: fitting the nearest geometry keeps everything
			// enclosed by the marquee inside the final view (far ground hits would
			// otherwise bias the fit plane behind the region of interest).
			depth = Math.min(...depths)
		} else {
			// Scene-bounds fallback, then the current orbit target.
			const bounds = cc.computeSceneBounds()
			if (bounds) {
				const center = new THREE.Vector3().addVectors(bounds.min, bounds.max).multiplyScalar(0.5)
				depth = Math.max(center.sub(camPos).dot(viewDir), cc.minDistance)
			} else {
				depth = Math.max(camPos.distanceTo(cc.target), cc.minDistance)
			}
		}

		// 2) Intersect the corner rays with the view-perpendicular depth plane.
		const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
			viewDir,
			camPos.clone().addScaledVector(viewDir, depth),
		)
		const worldCorners: THREE.Vector3[] = []
		for (const [sx, sy] of samples.slice(0, 4)) {
			const r = this.getRay(sx, sy, width, height)
			const tRay = new THREE.Ray(new THREE.Vector3(...r.origin), new THREE.Vector3(...r.direction))
			const p = tRay.intersectPlane(plane, new THREE.Vector3())
			if (!p) return
			worldCorners.push(p)
		}

		const center = new THREE.Vector3()
		for (const p of worldCorners) center.add(p)
		center.multiplyScalar(1 / worldCorners.length)

		// 3) Required distance so the rectangle fills the frustum (both axes).
		const right = new THREE.Vector3().crossVectors(viewDir, cam.up)
		if (right.lengthSq() < 1e-10) right.set(1, 0, 0)
		right.normalize()
		const upv = new THREE.Vector3().crossVectors(right, viewDir).normalize()
		let halfW = 0
		let halfH = 0
		const rel = new THREE.Vector3()
		for (const p of worldCorners) {
			rel.subVectors(p, center)
			halfW = Math.max(halfW, Math.abs(rel.dot(right)))
			halfH = Math.max(halfH, Math.abs(rel.dot(upv)))
		}
		if (halfW < 1e-6 || halfH < 1e-6) return

		const vFov = (cam.fov * Math.PI) / 180
		const hFov = 2 * Math.atan(Math.tan(vFov / 2) * cam.aspect)
		// 1.1 = small fit margin so geometry nearer than the depth plane still
		// lands inside the final view.
		const distance = Math.min(
			Math.max(Math.max(halfW / Math.tan(hFov / 2), halfH / Math.tan(vFov / 2)) * 1.1, cc.minDistance),
			cc.maxDistance,
		)

		const newPos = center.clone().addScaledVector(viewDir, -distance)
		const toVec3 = (v: THREE.Vector3): Vec3 => [v.x, v.y, v.z]
		// Leaving the previous view is a user camera move (clears the scene-tab
		// highlight); the flight itself is the P1.8 tween.
		cc.notifyExternalMove()
		cc.tweenTo(toVec3(newPos), toVec3(center), [cam.up.x, cam.up.y, cam.up.z], 400)
	}
}
