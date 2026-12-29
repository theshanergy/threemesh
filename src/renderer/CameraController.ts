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
	private _tweenFromDistance = 0
	private _tweenToDistance = 0
	private readonly _tweenFromRotation = new THREE.Quaternion()
	private readonly _tweenToRotation = new THREE.Quaternion()
	private readonly _tweenToPos = new THREE.Vector3()
	private readonly _tweenFromTarget = new THREE.Vector3()
	private readonly _tweenToTarget = new THREE.Vector3()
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
		if (!e.deltaY) return
		this.zoomToward(e.clientX, e.clientY, e.deltaY > 0 ? 1 + this.zoomSpeed : 1 - this.zoomSpeed)
	}

	/** Half the vertical span of the view at unit distance, shared by both projections. */
	get halfHeightRatio(): number {
		return Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2) / this.camera.zoom
	}

	/** Dolly along the cursor ray. A factor below one zooms in. */
	zoomToward(clientX: number, clientY: number, factor: number): void {
		const rect = this.canvas.getBoundingClientRect()
		if (!(rect.width > 0) || !(rect.height > 0) || !(factor > 0) || !Number.isFinite(factor)) return
		const distance = this.camera.position.distanceTo(this.target)
		const next = THREE.MathUtils.clamp(distance * factor, this.minDistance, Math.max(distance, this.maxDistance))
		if (next === distance) return
		const x = ((clientX - rect.left) / rect.width) * 2 - 1
		const y = 1 - ((clientY - rect.top) / rect.height) * 2
		if (!Number.isFinite(x + y)) return
		this.notifyUserMove()
		this.beginGuard()
		// The two projections agree at the orbit target's depth. Shifting that
		// plane keeps the cursor anchored even for rays parallel to the ground.
		const shift = new THREE.Vector3(x * this.camera.aspect, y, 0)
			.multiplyScalar((distance - next) * this.halfHeightRatio)
			.applyQuaternion(this.camera.quaternion)
		this.target.add(shift)
		this.camera.position.set(0, 0, next).applyQuaternion(this.camera.quaternion).add(this.target)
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
		this.camera.up.set(0, 1, 0)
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
		const worldPerPixel = (2 * distance * this.halfHeightRatio) / height
		const panOffset = new THREE.Vector3(-dx, dy, 0).multiplyScalar(worldPerPixel).applyQuaternion(this.camera.quaternion)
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
		// A world-Y up vector is collinear at the poles. Give lookAt an
		// explicit vertical screen axis to avoid its fallback tilt.
		if (name === 'top') this.camera.up.set(0, 0, -1)
		else if (name === 'bottom') this.camera.up.set(0, 0, 1)
		else this.camera.up.set(0, 1, 0)
		this.camera.lookAt(this.target)
	}

	/** Keep the current view direction, including named orthographic views.
	 * An empty document starts back at drawing scale around the origin. */
	frameDocument(): void {
		const bounds = this.computeSceneBounds()
		if (bounds) return this.zoomExtents(bounds)
		this.notifyUserMove()
		this.target.set(0, 0, 0)
		this.camera.position.set(0, 0, Math.hypot(15, 10, 15)).applyQuaternion(this.camera.quaternion)
	}

	zoomExtents(bbox: { min: THREE.Vector3; max: THREE.Vector3 } | null): void {
		const resolved = bbox ?? this.computeSceneBounds()
		if (!resolved) return

		const center = new THREE.Vector3().addVectors(resolved.min, resolved.max).multiplyScalar(0.5)
		const half = new THREE.Vector3().subVectors(resolved.max, center)
		const inverse = this.camera.quaternion.clone().invert()
		const corner = new THREE.Vector3()
		const height = this.halfHeightRatio
		const width = height * this.camera.aspect
		let distance = this.minDistance
		// Fit each corner in camera space with a 10% margin. Positive z is
		// nearer to the eye, so it needs additional perspective clearance.
		for (let i = 0; i < 8; i++) {
			corner.set(i & 1 ? half.x : -half.x, i & 2 ? half.y : -half.y, i & 4 ? half.z : -half.z).applyQuaternion(inverse)
			const span = Math.max(Math.abs(corner.x) / width, Math.abs(corner.y) / height)
			distance = Math.max(distance, corner.z + Math.max(this.camera.near * 2, span * 1.1))
		}
		if (!Number.isFinite(distance)) return
		this.notifyUserMove()
		this.ensureZoomRange(distance)
		this.target.copy(center)
		this.camera.position.set(0, 0, distance).applyQuaternion(this.camera.quaternion).add(center)
	}

	/** Leave room to zoom out after fitting or restoring a large model. */
	private ensureZoomRange(distance: number): void {
		this.maxDistance = Math.max(this.maxDistance, 2 * distance)
		if (this.camera.far >= 2 * this.maxDistance) return
		this.camera.far = 2 * this.maxDistance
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
		if (![...position, ...target, ...up, duration].every(Number.isFinite)) return
		const destination = new THREE.Vector3(...position)
		const center = new THREE.Vector3(...target)
		const distance = destination.distanceTo(center)
		if (!(distance > 0) || !Number.isFinite(distance)) return
		this.ensureZoomRange(distance)
		this._tweenFromDistance = this.camera.position.distanceTo(this.target)
		this._tweenToDistance = distance
		this._tweenFromRotation.copy(this.camera.quaternion)
		this._tweenFromTarget.copy(this.target)
		this._tweenToPos.copy(destination)
		this._tweenToTarget.copy(center)
		this._tweenToUp.set(...up).normalize()
		// Older saved top/bottom scenes used a world-Y up vector even at
		// the poles. Resolve that ambiguity just as setView does.
		const axis = new THREE.Vector3().subVectors(destination, center).normalize()
		if (!this._tweenToUp.lengthSq() || Math.abs(axis.dot(this._tweenToUp)) > 1 - 1e-12) {
			if (Math.abs(axis.y) > 1 - 1e-12) this._tweenToUp.set(0, 0, -Math.sign(axis.y))
			else this._tweenToUp.set(0, 1, 0)
		}
		this._tweenToRotation.setFromRotationMatrix(new THREE.Matrix4().lookAt(destination, center, this._tweenToUp))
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
		// Interpolate direction and distance separately so opposite views
		// sweep around the target without passing through it mid-flight.
		const distance = THREE.MathUtils.lerp(this._tweenFromDistance, this._tweenToDistance, e)
		this.target.lerpVectors(this._tweenFromTarget, this._tweenToTarget, e)
		this.camera.quaternion.slerpQuaternions(this._tweenFromRotation, this._tweenToRotation, e)
		this.camera.position.set(0, 0, distance).applyQuaternion(this.camera.quaternion).add(this.target)
		this.camera.up.set(0, 1, 0).applyQuaternion(this.camera.quaternion)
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
