/**
 * CameraController — SketchUp-style orbit/pan/zoom camera controls.
 *
 * Controls (managed via ToolManager):
 * - Middle drag:       Orbit
 * - Shift+Middle drag: Pan
 * - Scroll:            Zoom (dolly toward cursor)
 * - Double-click:      Zoom to point
 * - Right-click:       Context menu
 */

import * as THREE from 'three'

type MouseButton = 0 | 1 | 2

// Names of scene objects that are decorative helpers and should never
// contribute to bounding-box calculations (e.g. zoom extents).
const SCENE_HELPER_NAMES = new Set([
	'sky', 'grid', 'axes', 'groundPlane', 'groundColorPlane',
	'horizonBackground', 'ambient', 'sun', 'fill',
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

	// Orbit lock — enabled for axis-aligned views (top, front, etc.)
	isLocked = false

	// Settings
	orbitSpeed = 0.005
	zoomSpeed = 0.12
	minDistance = 0.1
	maxDistance = 5000

	private _boundHandlers: Map<string, EventListener> = new Map()

	constructor(camera: THREE.PerspectiveCamera, canvas: HTMLCanvasElement, scene: THREE.Scene) {
		this.camera = camera
		this.scene = scene
		this.canvas = canvas
		this.bindEvents()
	}

	private bindEvents(): void {
		const onMouseDown = (e: MouseEvent) => this.onMouseDown(e)
		const onMouseMove = (e: MouseEvent) => this.onMouseMove(e)
		const onMouseUp = (e: MouseEvent) => this.onMouseUp(e)
		const onWheel = (e: WheelEvent) => this.onWheel(e)
		this.canvas.addEventListener('mousedown', onMouseDown)
		window.addEventListener('mousemove', onMouseMove)
		window.addEventListener('mouseup', onMouseUp)
		this.canvas.addEventListener('wheel', onWheel, { passive: false })

		this._boundHandlers.set('mousedown', onMouseDown as EventListener)
		this._boundHandlers.set('mousemove', onMouseMove as EventListener)
		this._boundHandlers.set('mouseup', onMouseUp as EventListener)
		this._boundHandlers.set('wheel', onWheel as EventListener)
	}

	onMouseDown(_e: MouseEvent): void {
		// Navigation is handled by ToolManager — this is now a no-op.
		// Use startOrbit() / startPan() for programmatic control.
	}

	onMouseMove(e: MouseEvent): void {
		if (!this.isOrbiting && !this.isPanning) return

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

	onMouseUp(_e: MouseEvent): void {
		this.isOrbiting = false
		this.isPanning = false
	}

	onWheel(e: WheelEvent): void {
		e.preventDefault()

		const rect = this.canvas.getBoundingClientRect()
		const mx = e.clientX - rect.left
		const my = e.clientY - rect.top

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
		const zoomAmount = e.deltaY > 0 ? 1 + this.zoomSpeed : 1 - this.zoomSpeed

		const newDistance = Math.max(this.minDistance, Math.min(this.maxDistance, distance * zoomAmount))
		const dirNorm = direction.normalize()

		this.camera.position.copy(zoomTarget.clone().sub(dirNorm.clone().multiplyScalar(newDistance)))

		// Keep orbit target at the same depth in front of the camera as before,
		// so orbiting after zooming doesn't snap to an unrelated ground-plane point.
		const prevTargetDistance = this.camera.position.distanceTo(this.target)
		const cameraDir = new THREE.Vector3()
		this.camera.getWorldDirection(cameraDir)
		this.target.copy(this.camera.position).addScaledVector(cameraDir, prevTargetDistance)
	}

	startOrbit(x: number, y: number): void {
		if (this.isLocked) return
		this.isOrbiting = true
		this.isPanning = false
		this.lastMouseX = x
		this.lastMouseY = y
	}

	startPan(x: number, y: number): void {
		this.isPanning = true
		this.isOrbiting = false
		this.lastMouseX = x
		this.lastMouseY = y
	}

	stopNavigation(): void {
		this.isOrbiting = false
		this.isPanning = false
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
	}

	pan(dx: number, dy: number): void {
		// Scale so 1px mouse movement = 1px world movement at the target distance.
		const distance = this.camera.position.distanceTo(this.target)
		const fovRad = THREE.MathUtils.degToRad(this.camera.fov)
		const worldPerPixel = (2 * distance * Math.tan(fovRad / 2)) / this.canvas.clientHeight

		const forward = new THREE.Vector3()
		this.camera.getWorldDirection(forward)
		const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize()
		const up = new THREE.Vector3().crossVectors(right, forward).normalize()

		const panOffset = right.multiplyScalar(-dx * worldPerPixel).add(up.multiplyScalar(dy * worldPerPixel))
		this.camera.position.add(panOffset)
		this.target.add(panOffset)
	}

	zoom(factor: number): void {
		const direction = this.target.clone().sub(this.camera.position)
		const distance = direction.length()
		const newDistance = Math.max(this.minDistance, Math.min(this.maxDistance, distance * factor))
		this.camera.position.copy(this.target.clone().sub(direction.normalize().multiplyScalar(newDistance)))
	}

	lookAt(point: THREE.Vector3): void {
		const distance = this.camera.position.distanceTo(point)
		const direction = this.camera.position.clone().sub(point).normalize()
		this.target.copy(point)
		this.camera.position.copy(point.clone().add(direction.multiplyScalar(distance)))
		this.camera.lookAt(this.target)
	}

	// ── Standard Views ──────────────────────────────────────────────────────────

	setView(name: 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right' | 'isometric', distance = 20): void {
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

	/** Compute the bounding box of all user geometry, excluding scene helpers. Returns null if the scene is empty. */
	computeSceneBounds(): { min: THREE.Vector3; max: THREE.Vector3 } | null {
		const box = new THREE.Box3()
		const walk = (obj: THREE.Object3D) => {
			if (SCENE_HELPER_NAMES.has(obj.name)) return
			if (obj instanceof THREE.Mesh && obj.geometry) {
				obj.geometry.computeBoundingBox()
				if (obj.geometry.boundingBox)
					box.union(obj.geometry.boundingBox.clone().applyMatrix4(obj.matrixWorld))
			}
			for (const child of obj.children) walk(child)
		}
		for (const child of this.scene.children) walk(child)
		return box.isEmpty() ? null : { min: box.min, max: box.max }
	}

	update(): void {
		// Called every frame — nothing needed for now (damping could be added here)
	}

	dispose(): void {
		this.canvas.removeEventListener('mousedown', this._boundHandlers.get('mousedown')!)
		window.removeEventListener('mousemove', this._boundHandlers.get('mousemove')!)
		window.removeEventListener('mouseup', this._boundHandlers.get('mouseup')!)
		this.canvas.removeEventListener('wheel', this._boundHandlers.get('wheel')!)
		this._boundHandlers.clear()
	}
}
