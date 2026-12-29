/**
 * CameraController — SketchUp-style orbit/pan/zoom camera controls.
 *
 * Controls (managed via ToolManager):
 * - Middle drag:       Orbit
 * - Shift+Middle drag: Pan
 * - Scroll:            Zoom (dolly toward cursor)
 * - Two-finger touch:  Pan (midpoint) + pinch zoom (P4.3, via touchPinchPan)
 * - Double-click:      Zoom to point
 * - Right-click:       Context menu
 *
 * P4.3: all bindings are POINTER events (pointerdown/move/up/cancel) — the
 * old MouseEvent bindings are gone. Synthetic test harnesses must dispatch
 * PointerEvents ('pointermove' etc.); MouseEvent('mousemove') no longer
 * reaches the controller.
 */

import * as THREE from 'three'

// Names of scene objects that are decorative helpers and should never
// contribute to bounding-box calculations (e.g. zoom extents). Must match the
// actual object names set in ViewportRenderer/SceneSync ('temp' holds
// transient tool previews, which shouldn't skew zoom extents either).
const SCENE_HELPER_NAMES = new Set([
	'axes', 'groundPlane', 'groundColorPlane',
	'horizonBackground', 'ambient', 'sun', 'fill', 'sectionPlanes', 'temp',
	'editContextBoundary', 'guides', 'annotations',
])

export class CameraController {
	camera: THREE.PerspectiveCamera
	canvas: HTMLCanvasElement
	scene: THREE.Scene

	// Orbit target
	target = new THREE.Vector3(0, 0, 0)

	// State
	private isOrbiting = false
	private isPanning = false
	private lastMouseX = 0
	private lastMouseY = 0
	// Pointer that started the current orbit/pan drag. When set, only that
	// pointer's moves drive the drag — a second touch landing mid-drag must
	// not jerk the deltas. null accepts any pointer (programmatic starts).
	private navPointerId: number | null = null

	// Orbit lock — enabled for axis-aligned views (top, front, etc.)
	isLocked = false

	// Settings
	orbitSpeed = 0.005
	zoomSpeed = 0.12
	minDistance = 0.1
	maxDistance = 5000

	/**
	 * Called whenever the USER moves the camera (orbit/pan/zoom/named view) —
	 * not during programmatic tweens. Used to clear the active-scene highlight.
	 */
	onUserCameraMove: (() => void) | null = null

	// Scene-transition tween state. Preallocated vectors keep update() (called
	// every frame by the render loop) allocation-free.
	private _tweenActive = false
	private _tweenStart = 0
	private _tweenDuration = 0
	private readonly _tweenFromPos = new THREE.Vector3()
	private readonly _tweenToPos = new THREE.Vector3()
	private readonly _tweenFromTarget = new THREE.Vector3()
	private readonly _tweenToTarget = new THREE.Vector3()
	private readonly _tweenFromUp = new THREE.Vector3()
	private readonly _tweenToUp = new THREE.Vector3()

	private _boundHandlers: Map<string, EventListener> = new Map()

	// P4.4c NaN watchdog — snapshot taken before each camera mutation so a
	// non-finite result can be rolled back instead of poisoning the camera.
	private readonly _guardPos = new THREE.Vector3()
	private readonly _guardTarget = new THREE.Vector3()
	private readonly _guardUp = new THREE.Vector3()
	private static _nanWarned = false

	constructor(camera: THREE.PerspectiveCamera, canvas: HTMLCanvasElement, scene: THREE.Scene) {
		this.camera = camera
		this.scene = scene
		this.canvas = canvas
		this.bindEvents()
	}

	private bindEvents(): void {
		// Navigation STARTS are handled by ToolManager (startOrbit/startPan) —
		// only move/up/cancel and wheel are bound here.
		const onPointerMove = (e: PointerEvent) => this.onPointerMove(e)
		const onPointerUp = (e: PointerEvent) => this.onPointerUp(e)
		const onWheel = (e: WheelEvent) => this.onWheel(e)
		window.addEventListener('pointermove', onPointerMove)
		window.addEventListener('pointerup', onPointerUp)
		window.addEventListener('pointercancel', onPointerUp)
		this.canvas.addEventListener('wheel', onWheel, { passive: false })

		this._boundHandlers.set('pointermove', onPointerMove as EventListener)
		this._boundHandlers.set('pointerup', onPointerUp as EventListener)
		this._boundHandlers.set('wheel', onWheel as EventListener)
	}

	onPointerMove(e: PointerEvent): void {
		if (!this.isOrbiting && !this.isPanning) return
		if (this.navPointerId !== null && e.pointerId !== this.navPointerId) return

		const dx = e.clientX - this.lastMouseX
		const dy = e.clientY - this.lastMouseY
		this.lastMouseX = e.clientX
		this.lastMouseY = e.clientY

		if (this.isOrbiting) {
			this.orbit(dx, dy)
		} else if (this.isPanning) {
			this.pan(dx, dy)
		}
	}

	onPointerUp(e: PointerEvent): void {
		if (this.navPointerId !== null && e.pointerId !== this.navPointerId) return
		this.navPointerId = null
		this.isOrbiting = false
		this.isPanning = false
	}

	onWheel(e: WheelEvent): void {
		e.preventDefault()
		this.zoomToward(e.clientX, e.clientY, e.deltaY > 0 ? 1 + this.zoomSpeed : 1 - this.zoomSpeed)
	}

	/**
	 * Dolly the camera toward the point under (clientX, clientY) in client
	 * coordinates. factor multiplies the camera-to-point distance: < 1 zooms
	 * in, > 1 zooms out. Shared by wheel zoom and pinch zoom (P4.3).
	 */
	zoomToward(clientX: number, clientY: number, factor: number): void {
		const rect = this.canvas.getBoundingClientRect()
		if (!(rect.width > 0) || !(rect.height > 0) || !Number.isFinite(factor)) return
		this.notifyUserMove()
		this.beginGuard()
		const mx = clientX - rect.left
		const my = clientY - rect.top

		// Ray from camera through mouse position
		const ndcX = (mx / rect.width) * 2 - 1
		const ndcY = -(my / rect.height) * 2 + 1

		const raycaster = new THREE.Raycaster()
		raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera)

		// Find intersection with ground plane for zoom target
		const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
		const intersectPoint = new THREE.Vector3()
		raycaster.ray.intersectPlane(groundPlane, intersectPoint)

		const zoomTarget = intersectPoint.lengthSq() > 0 ? intersectPoint : this.target.clone()

		const direction = zoomTarget.clone().sub(this.camera.position)
		const distance = direction.length()

		const newDistance = Math.max(this.minDistance, Math.min(this.maxDistance, distance * factor))
		const dirNorm = direction.normalize()

		this.camera.position.copy(zoomTarget.clone().sub(dirNorm.clone().multiplyScalar(newDistance)))

		// Keep orbit target at the same depth in front of the camera as before,
		// so orbiting after zooming doesn't snap to an unrelated ground-plane point.
		const prevTargetDistance = this.camera.position.distanceTo(this.target)
		const cameraDir = new THREE.Vector3()
		this.camera.getWorldDirection(cameraDir)
		this.target.copy(this.camera.position).addScaledVector(cameraDir, prevTargetDistance)
		this.endGuard('zoomToward')
	}

	startOrbit(x: number, y: number, pointerId: number | null = null): void {
		if (this.isLocked) return
		this.isOrbiting = true
		this.isPanning = false
		this.lastMouseX = x
		this.lastMouseY = y
		this.navPointerId = pointerId
	}

	startPan(x: number, y: number, pointerId: number | null = null): void {
		this.isPanning = true
		this.isOrbiting = false
		this.lastMouseX = x
		this.lastMouseY = y
		this.navPointerId = pointerId
	}

	stopNavigation(): void {
		this.isOrbiting = false
		this.isPanning = false
		this.navPointerId = null
	}

	/**
	 * P4.3 two-finger touch gesture: translation of the finger MIDPOINT pans,
	 * pinch DISTANCE ratio dollies toward the midpoint (the wheel-zoom-toward-
	 * cursor math via zoomToward). Both apply simultaneously — no pan/zoom
	 * mode classifier.
	 *
	 * ANNOTATED DECISION (deviation from SketchUp Web, which maps two-finger
	 * drag to ORBIT): two fingers here always pan+zoom; orbiting on touch is
	 * done with one finger via the Orbit tool. To switch to SketchUp Web's
	 * mapping, replace the pan() call below with orbit(dx, dy) and drop the
	 * midpoint pan. Twist-to-rotate is skipped entirely.
	 */
	touchPinchPan(prevMidX: number, prevMidY: number, prevDist: number, midX: number, midY: number, dist: number): void {
		const dx = midX - prevMidX
		const dy = midY - prevMidY
		if (dx !== 0 || dy !== 0) this.pan(dx, dy)
		// Ignore degenerate finger distances (overlapping touches) and
		// sub-pixel noise so the camera never gets a wild dolly factor.
		if (prevDist > 4 && dist > 4) {
			const factor = prevDist / dist
			if (Math.abs(factor - 1) > 1e-4) this.zoomToward(midX, midY, factor)
		}
	}

	lockOrbit(): void {
		this.isLocked = true
		this.isOrbiting = false
	}

	unlockOrbit(): void {
		this.isLocked = false
	}

	orbit(dx: number, dy: number): void {
		if (this.isLocked) return
		this.notifyUserMove()
		this.beginGuard()
		const spherical = new THREE.Spherical()
		const offset = this.camera.position.clone().sub(this.target)
		spherical.setFromVector3(offset)

		spherical.theta -= dx * this.orbitSpeed
		spherical.phi -= dy * this.orbitSpeed
		spherical.phi = Math.max(0.05, Math.min(Math.PI - 0.05, spherical.phi))
		spherical.makeSafe()

		offset.setFromSpherical(spherical)
		this.camera.position.copy(this.target).add(offset)
		this.camera.lookAt(this.target)
		this.endGuard('orbit')
	}

	pan(dx: number, dy: number): void {
		// P4.4c: a hidden/not-yet-laid-out canvas reports clientHeight 0 — the
		// division below would NaN-poison the camera position and target.
		const height = this.canvas.clientHeight
		if (!Number.isFinite(height) || height <= 0) return
		this.notifyUserMove()
		this.beginGuard()
		// Scale so 1px mouse movement = 1px world movement at the target distance.
		const distance = this.camera.position.distanceTo(this.target)
		const fovRad = THREE.MathUtils.degToRad(this.camera.fov)
		const worldPerPixel = (2 * distance * Math.tan(fovRad / 2)) / height

		const forward = new THREE.Vector3()
		this.camera.getWorldDirection(forward)
		const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize()
		const up = new THREE.Vector3().crossVectors(right, forward).normalize()

		const panOffset = right.multiplyScalar(-dx * worldPerPixel).add(up.multiplyScalar(dy * worldPerPixel))
		this.camera.position.add(panOffset)
		this.target.add(panOffset)
		this.endGuard('pan')
	}

	// ── Standard Views ──────────────────────────────────────────────────────────

	setView(name: 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right' | 'isometric', distance = 20): void {
		this.notifyUserMove()
		const t = this.target
		switch (name) {
			case 'top':      this.camera.position.set(t.x,            t.y + distance, t.z           ); break
			case 'bottom':   this.camera.position.set(t.x,            t.y - distance, t.z           ); break
			case 'front':    this.camera.position.set(t.x,            t.y,            t.z + distance); break
			case 'back':     this.camera.position.set(t.x,            t.y,            t.z - distance); break
			case 'right':    this.camera.position.set(t.x + distance, t.y,            t.z           ); break
			case 'left':     this.camera.position.set(t.x - distance, t.y,            t.z           ); break
			case 'isometric':
			default:         this.camera.position.set(t.x + distance * 0.7, t.y + distance * 0.7, t.z + distance * 0.7); break
		}
		this.camera.lookAt(this.target)
		// lookAt bakes orientation into the matrix — reset up so subsequent
		// orbit/pan spherical math stays correct.
		this.camera.up.set(0, 1, 0)
		this.camera.updateProjectionMatrix()
	}

	zoomExtents(bbox: { min: THREE.Vector3; max: THREE.Vector3 } | null): void {
		this.notifyUserMove()
		const resolved = bbox ?? this.computeSceneBounds()
		if (!resolved) { this.setView('isometric', 20); return }

		const center = new THREE.Vector3().addVectors(resolved.min, resolved.max).multiplyScalar(0.5)
		const maxDim = Math.max(resolved.max.x - resolved.min.x, resolved.max.y - resolved.min.y, resolved.max.z - resolved.min.z, 1)

		// Use whichever FOV axis (vertical or horizontal) requires the greater distance.
		const vFov = (this.camera.fov * Math.PI) / 180
		const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect)
		const distance = Math.max(maxDim / (2 * Math.tan(vFov / 2)), maxDim / (2 * Math.tan(hFov / 2))) * 1.5

		const direction = this.camera.position.clone().sub(center)
		if (direction.length() < 0.01) direction.set(1, 1, 1)

		this.target.copy(center)
		this.camera.position.copy(center).addScaledVector(direction.normalize(), distance)
		this.camera.up.set(0, 1, 0)
		this.camera.lookAt(center)
		this.camera.updateProjectionMatrix()
	}

	/** Zoom to fit a selection bounding box (Vec3 arrays) */
	zoomSelection(min: [number, number, number], max: [number, number, number]): void {
		this.zoomExtents({ min: new THREE.Vector3(...min), max: new THREE.Vector3(...max) })
	}

	/** Fit visible model geometry, including sketches that consist only of lines. */
	computeSceneBounds(): { min: THREE.Vector3; max: THREE.Vector3 } | null {
		const box = new THREE.Box3()
		const transformed = new THREE.Box3()
		const walk = (obj: THREE.Object3D) => {
			if (!obj.visible || SCENE_HELPER_NAMES.has(obj.name)) return
			// Front and back share the same geometry and transform. A named
			// view can be requested before the first frame after a model edit.
			if (obj.userData.type === 'face_back' || obj.userData.type === 'instance_face_back') return
			obj.updateWorldMatrix(false, false, true)
			if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
				const geometry = obj.geometry
				if (!geometry.boundingBox) geometry.computeBoundingBox()
				if (geometry.boundingBox) box.union(transformed.copy(geometry.boundingBox).applyMatrix4(obj.matrixWorld))
			}
			for (const child of obj.children) walk(child)
		}
		walk(this.scene)
		return box.isEmpty() ? null : { min: box.min, max: box.max }
	}

	// ── Scene transition tween ──────────────────────────────────────────────────

	/**
	 * Smoothly fly the camera to a new position/target/up. Driven by update()
	 * from the render loop. Calling again mid-tween retargets smoothly (the
	 * current interpolated state becomes the new start).
	 */
	tweenTo(
		position: [number, number, number],
		target: [number, number, number],
		up: [number, number, number],
		duration = 800,
	): void {
		this._tweenFromPos.copy(this.camera.position)
		this._tweenFromTarget.copy(this.target)
		this._tweenFromUp.copy(this.camera.up)
		this._tweenToPos.set(position[0], position[1], position[2])
		this._tweenToTarget.set(target[0], target[1], target[2])
		this._tweenToUp.set(up[0], up[1], up[2]).normalize()
		if (this._tweenToUp.lengthSq() < 1e-8) this._tweenToUp.set(0, 1, 0)
		this._tweenStart = performance.now()
		this._tweenDuration = Math.max(1, duration)
		this._tweenActive = true
	}

	get isTweening(): boolean {
		return this._tweenActive
	}

	cancelTween(): void {
		this._tweenActive = false
	}

	/**
	 * Camera tools that drive the camera directly (Walk / Look Around /
	 * Position Camera / Zoom Window) report their moves here so an in-flight
	 * tween is cancelled and the active-scene highlight clears, exactly like
	 * a manual orbit/pan/zoom.
	 */
	notifyExternalMove(): void {
		this.notifyUserMove()
	}

	/** Any manual camera move cancels an in-flight tween and notifies listeners. */
	private notifyUserMove(): void {
		this._tweenActive = false
		this.onUserCameraMove?.()
	}

	// ── P4.4c NaN watchdog ──────────────────────────────────────────────────────

	/** Snapshot the camera state before a mutation so it can be rolled back. */
	private beginGuard(): void {
		this._guardPos.copy(this.camera.position)
		this._guardTarget.copy(this.target)
		this._guardUp.copy(this.camera.up)
	}

	/**
	 * Belt-and-braces: if a camera mutation produced a non-finite position,
	 * target or up vector (degenerate layout, bad input, math blow-up), roll it
	 * back instead of poisoning the camera. Returns true when the state is OK.
	 */
	private endGuard(label: string): boolean {
		const p = this.camera.position
		const t = this.target
		const u = this.camera.up
		// NaN/Infinity propagate through the sum — one finite check covers all 9.
		if (Number.isFinite(p.x + p.y + p.z + t.x + t.y + t.z + u.x + u.y + u.z)) return true
		if (!CameraController._nanWarned) {
			CameraController._nanWarned = true
			console.warn(`CameraController: non-finite camera state from ${label} — update aborted.`)
		}
		p.copy(this._guardPos)
		t.copy(this._guardTarget)
		u.copy(this._guardUp)
		this.camera.lookAt(this.target)
		return false
	}

	update(): void {
		// Called every frame by the render loop — advances the scene tween.
		if (!this._tweenActive) return
		this.beginGuard()
		const t = Math.min(1, (performance.now() - this._tweenStart) / this._tweenDuration)
		const e = t * t * (3 - 2 * t) // smoothstep ease in-out
		this.camera.position.lerpVectors(this._tweenFromPos, this._tweenToPos, e)
		this.target.lerpVectors(this._tweenFromTarget, this._tweenToTarget, e)
		this.camera.up.lerpVectors(this._tweenFromUp, this._tweenToUp, e).normalize()
		this.camera.lookAt(this.target)
		if (!this.endGuard('tween')) {
			// A non-finite tween endpoint can never recover — abort the tween.
			this._tweenActive = false
			return
		}
		if (t >= 1) {
			this._tweenActive = false
			this.camera.position.copy(this._tweenToPos)
			this.target.copy(this._tweenToTarget)
			this.camera.up.copy(this._tweenToUp)
			this.camera.lookAt(this.target)
		}
	}

	dispose(): void {
		window.removeEventListener('pointermove', this._boundHandlers.get('pointermove')!)
		window.removeEventListener('pointerup', this._boundHandlers.get('pointerup')!)
		window.removeEventListener('pointercancel', this._boundHandlers.get('pointerup')!)
		this.canvas.removeEventListener('wheel', this._boundHandlers.get('wheel')!)
		this._boundHandlers.clear()
	}
}
