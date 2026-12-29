/**
 * ViewportRenderer — Three.js WebGL renderer setup and animation loop.
 */

import * as THREE from 'three'
import type { RenderStyle, Vec3 } from '@/types'
import { CameraController } from './CameraController'
import { SceneSync } from './SceneSync'

// Construction-time fallback colors. Viewport applies the selected light,
// dark, or system defaults (plus user overrides) via the color setters.
const SKY_COLOR = 0x0e0e11 // Matches --color-app-bg
const GROUND_COLOR = 0x161618 // Matches --color-panel-bg

// Distance of the repositionable sun light from the origin (P3.8 sun sliders).
const SUN_DISTANCE = 110
const DEG = Math.PI / 180

// Axis tube dimensions
const AXIS_LENGTH = 4900 // reaches to near the far plane (10000)
const AXIS_NEG_LENGTH = 200 // short stub for negative direction
const AXIS_RADIUS = 0.01 // fine-line feel at normal viewing distances

export class ViewportRenderer {
	canvas: HTMLCanvasElement
	renderer: THREE.WebGLRenderer
	scene: THREE.Scene
	camera: THREE.PerspectiveCamera
	orthoCamera: THREE.OrthographicCamera
	cameraController: CameraController
	sceneSync: SceneSync

	// Toggleable scene helpers
	groundColorPlane: THREE.Mesh | null = null
	axisGroup: THREE.Group | null = null
	groundPlane: THREE.Mesh | null = null

	/**
	 * Called once per rendered frame after the WebGL draw. Used by the
	 * annotation label overlay (P2.6) so labels re-project on every camera
	 * change without any React involvement.
	 */
	onAfterRender: (() => void) | null = null

	private _useOrtho = false
	private _animFrameId: number | null = null
	// P4.1 on-demand rendering: render only when something changed. The rAF
	// loop keeps running (cheap idle tick) but skips renderer.render + the
	// annotation overlay redraw while clean. Scene mutations funnel through
	// SceneSync.onDirty / markDirty(); camera motion (orbit, tweens, walk
	// tool, ortho mirror) is detected by comparing the active camera's world
	// + projection matrices against the last rendered state, which covers
	// every camera-driving code path without instrumenting each one.
	private _renderNeeded = true
	private _lastCamState = new Float64Array(33)
	private _width = 0
	private _height = 0
	private _disposed = false
	private _bgMat: THREE.ShaderMaterial | null = null
	private _invProjView = new THREE.Matrix4()
	// Current sky color (P3.8) — fog color follows it so the horizon blends.
	private _skyColor = new THREE.Color(SKY_COLOR)

	constructor(canvas: HTMLCanvasElement) {
		this.canvas = canvas

		// Renderer
		this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false })
		this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
		this.renderer.shadowMap.enabled = true
		this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
		this.renderer.outputColorSpace = THREE.SRGBColorSpace
		this.renderer.toneMapping = THREE.ACESFilmicToneMapping
		this.renderer.toneMappingExposure = 1.0
		// Section cuts (P2.5) use per-material clippingPlanes.
		this.renderer.localClippingEnabled = true

		// Scene
		this.scene = new THREE.Scene()
		// The world origin never moves. Re-composing this identity matrix
		// forces every descendant's world transform to refresh on each orbit.
		this.scene.matrixAutoUpdate = false
		this.setupBackground()
		this.setupLights()

		// Cameras
		this.camera = new THREE.PerspectiveCamera(35, 1, 0.01, 10000)
		this.camera.position.set(15, 10, 15)
		this.camera.lookAt(0, 0, 0)
		this.orthoCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.01, 10000)

		// Controllers
		this.cameraController = new CameraController(this.camera, canvas, this.scene)
		this.sceneSync = new SceneSync(this.scene)
		this.sceneSync.onDirty = () => this.markDirty()

		this.setupHelpers()
		this.startRenderLoop()
	}

	// ─── Background ─────────────────────────────────────────────────────────────

	private setupBackground(): void {
		// Full-screen quad that reconstructs a world-space ray per fragment and
		// smoothly splits sky/ground at the true horizon. Rendered at max depth
		// (-9999) so everything draws on top of it. The uniform is updated each
		// frame in the render loop.
		const bgMat = new THREE.ShaderMaterial({
			uniforms: {
				skyColor: { value: new THREE.Color(SKY_COLOR) },
				groundColor: { value: new THREE.Color(GROUND_COLOR) },
				invProjView: { value: new THREE.Matrix4() },
			},
			vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 1.0, 1.0); // max depth
        }
      `,
			fragmentShader: `
        uniform vec3  skyColor;
        uniform vec3  groundColor;
        uniform mat4  invProjView;
        varying vec2  vUv;
        void main() {
          vec4  clip    = vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
          vec4  world   = invProjView * clip;
          float horizon = world.y / abs(world.w);
          float t       = smoothstep(-0.008, 0.008, horizon);
          gl_FragColor  = vec4(mix(groundColor, skyColor, t), 1.0);
        }
      `,
			depthTest: false,
			depthWrite: false,
			// ShaderMaterial defaults fog to false — verified: the horizon quad is
			// never affected by scene fog (P3.8). Kept explicit for clarity.
			fog: false,
		})
		const bgMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bgMat)
		bgMesh.name = 'horizonBackground'
		bgMesh.renderOrder = -9999
		bgMesh.frustumCulled = false
		this.scene.add(bgMesh)
		this._bgMat = bgMat

		// Clear color matches sky for the rare frames before the quad renders.
		this.scene.background = null
		this.renderer.setClearColor(SKY_COLOR, 1)
	}

	// ─── Lights ──────────────────────────────────────────────────────────────────

	private setupLights(): void {
		const ambient = new THREE.AmbientLight(0xf0f4ff, 0.75)
		ambient.name = 'ambient'
		this.scene.add(ambient)

		const sun = new THREE.DirectionalLight(0xfff8f0, 1.2)
		sun.name = 'sun'
		sun.position.set(50, 100, 50)
		sun.castShadow = true
		sun.shadow.mapSize.set(2048, 2048)
		sun.shadow.camera.near = 0.1
		sun.shadow.camera.far = 500
		sun.shadow.camera.left = -100
		sun.shadow.camera.right = 100
		sun.shadow.camera.top = 100
		sun.shadow.camera.bottom = -100
		sun.shadow.bias = -0.0001
		this.scene.add(sun)

		// Cool fill from the opposite side adds subtle depth separation.
		const fill = new THREE.DirectionalLight(0xc8d8ff, 0.4)
		fill.name = 'fill'
		fill.position.set(-30, 20, -30)
		this.scene.add(fill)
	}

	// ─── Helpers ─────────────────────────────────────────────────────────────────

	private setupHelpers(): void {
		// Ground color plane — renderOrder -2, depthWrite false.
		// Not writing to the depth buffer is critical: it means the axis tubes
		// above it (renderOrder 1/2, depthTest true) are only occluded by real
		// scene geometry, never by the ground plane itself, eliminating z-fighting.
		const groundColorPlane = new THREE.Mesh(new THREE.PlaneGeometry(10000, 10000), new THREE.MeshBasicMaterial({ color: GROUND_COLOR, depthWrite: false }))
		groundColorPlane.name = 'groundColorPlane'
		groundColorPlane.rotation.x = -Math.PI / 2
		groundColorPlane.renderOrder = -2
		this.scene.add(groundColorPlane)
		this.groundColorPlane = groundColorPlane

		// Axis tubes — CylinderGeometry instead of THREE.Line because line primitives
		// collapse to 0px when viewed end-on; cylinders always retain screen-space area.
		// Each axis is drawn twice:
		//   renderOrder 2, depthTest true  → solid, occluded by real geometry
		//   renderOrder 1, depthTest false → faint ghost visible through geometry
		this.axisGroup = new THREE.Group()
		this.axisGroup.name = 'axes'

		const makeTube = (color: number, opacity: number, depthTest: boolean, order: number): THREE.Mesh => {
			const mesh = new THREE.Mesh(
				new THREE.CylinderGeometry(AXIS_RADIUS, AXIS_RADIUS, 1, 8, 1),
				// fog: false — helper axes must stay crisp when scene fog is on (P3.8).
				new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest, depthWrite: false, fog: false }),
			)
			mesh.renderOrder = order
			mesh.frustumCulled = false
			return mesh
		}

		const addAxis = (dir: THREE.Vector3, color: number, len: number, solidOpacity: number, ghostOpacity: number) => {
			const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir)
			const offset = dir.clone().multiplyScalar(len / 2)
			for (const [opacity, depthTest, order] of [[solidOpacity, true, 2] as const, [ghostOpacity, false, 1] as const]) {
				const mesh = makeTube(color, opacity, depthTest, order)
				mesh.scale.y = len
				mesh.quaternion.copy(q)
				mesh.position.copy(offset)
				this.axisGroup!.add(mesh)
			}
		}

		addAxis(new THREE.Vector3(1, 0, 0), 0xcc3311, AXIS_LENGTH, 0.85, 0.08)
		addAxis(new THREE.Vector3(0, 1, 0), 0x22bb55, AXIS_LENGTH, 0.85, 0.08)
		addAxis(new THREE.Vector3(0, 0, 1), 0x3366dd, AXIS_LENGTH, 0.85, 0.08)
		addAxis(new THREE.Vector3(-1, 0, 0), 0xcc3311, AXIS_NEG_LENGTH, 0.28, 0.05)
		addAxis(new THREE.Vector3(0, -1, 0), 0x22bb55, AXIS_NEG_LENGTH, 0.28, 0.05)
		addAxis(new THREE.Vector3(0, 0, -1), 0x3366dd, AXIS_NEG_LENGTH, 0.28, 0.05)

		this.scene.add(this.axisGroup)

		// Invisible plane that receives shadows from scene geometry.
		// fog: false — a fogged ShadowMaterial would tint shadows toward the fog
		// color at distance (P3.8).
		const groundPlane = new THREE.Mesh(new THREE.PlaneGeometry(1000, 1000), new THREE.ShadowMaterial({ opacity: 0.2, fog: false }))
		groundPlane.name = 'groundPlane'
		groundPlane.rotation.x = -Math.PI / 2
		groundPlane.receiveShadow = true
		groundPlane.renderOrder = -1
		this.scene.add(groundPlane)
		this.groundPlane = groundPlane
	}

	// ─── Resize ──────────────────────────────────────────────────────────────────

	/** P4.1 — request a render on the next rAF tick. */
	markDirty(): void {
		this._renderNeeded = true
	}

	resize(width: number, height: number): void {
		// A hidden or not-yet-laid-out container reports 0×0; resizing then would
		// set camera.aspect = 0/0 = NaN and permanently poison the projection matrix.
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
		this.markDirty()
		this._width = width
		this._height = height
		this.renderer.setSize(width, height, false)
		this.camera.aspect = width / height
		this.camera.updateProjectionMatrix()
		if (this._useOrtho) this._syncOrthoFromPerspective()
	}

	// ─── Camera ──────────────────────────────────────────────────────────────────

	get activeCamera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
		return this._useOrtho ? this.orthoCamera : this.camera
	}

	get useOrtho(): boolean {
		return this._useOrtho
	}

	/**
	 * Whether a canvas-space point lies inside the projected silhouette of the
	 * open edit-context enclosure. Returns true when there is no usable box so
	 * callers never close a context merely because it contains no renderable
	 * geometry or the camera is currently inside/clipping through it.
	 */
	isPointInsideEditBoundary(x: number, y: number): boolean {
		const corners = this.sceneSync.getEditBoundaryCorners()
		if (!corners || corners.length < 8 || this._width <= 0 || this._height <= 0) return true

		const camera = this.activeCamera
		camera.updateMatrixWorld()
		const projected: Array<{ x: number; y: number }> = []
		for (const corner of corners) {
			const cameraPoint = corner.clone().applyMatrix4(camera.matrixWorldInverse)
			// A box crossing/behind the camera does not have a reliable bounded
			// screen silhouette. Keep editing until the user moves the camera out.
			if (cameraPoint.z >= -camera.near) return true
			const ndc = corner.clone().project(camera)
			if (!Number.isFinite(ndc.x) || !Number.isFinite(ndc.y)) return true
			projected.push({
				x: ((ndc.x + 1) / 2) * this._width,
				y: ((-ndc.y + 1) / 2) * this._height,
			})
		}

		const hull = convexHull2D(projected)
		return hull.length >= 3 && pointInConvexPolygon({ x, y }, hull, 3)
	}

	setCameraMode(mode: 'perspective' | 'orthographic'): void {
		const ortho = mode === 'orthographic'
		this._useOrtho = ortho
		if (ortho) {
			this._syncOrthoFromPerspective()
		} else {
			// Switching back to perspective always unlocks orbit.
			this.cameraController.unlockOrbit()
		}
	}

	/**
	 * Switch to a named view. Axis-aligned views (top/bottom/front/back/left/right)
	 * automatically switch to orthographic projection and lock orbit so the
	 * orientation stays fixed. Isometric restores perspective and re-enables orbit.
	 * The fitted camera is mirrored before returning so picks use the new frustum.
	 */
	setView(name: Parameters<CameraController['setView']>[0]): void {
		const locked = name !== 'isometric'
		this.cameraController.setView(name)
		this.cameraController.zoomExtents(null)
		if (locked) this.cameraController.lockOrbit()
		this.setCameraMode(locked ? 'orthographic' : 'perspective')
		this.activeCamera.updateMatrixWorld()
	}

	private _syncOrthoFromPerspective(): void {
		const { camera, cameraController, orthoCamera } = this
		const distance = camera.position.distanceTo(cameraController.target)
		const halfH = (distance || cameraController.minDistance) * cameraController.halfHeightRatio
		const halfW = halfH * camera.aspect
		orthoCamera.position.copy(camera.position)
		orthoCamera.quaternion.copy(camera.quaternion)
		orthoCamera.up.copy(camera.up)
		if (orthoCamera.top === halfH && orthoCamera.right === halfW &&
			orthoCamera.near === camera.near && orthoCamera.far === camera.far) return
		orthoCamera.left = -halfW
		orthoCamera.right = halfW
		orthoCamera.top = halfH
		orthoCamera.bottom = -halfH
		orthoCamera.near = camera.near
		orthoCamera.far = camera.far
		orthoCamera.updateProjectionMatrix()
	}

	// ─── Visibility toggles ──────────────────────────────────────────────────────

	setShowAxes(show: boolean): void {
		if (this.axisGroup) this.axisGroup.visible = show
		this.markDirty()
	}

	/**
	 * Move/orient the axes helper to the model's custom drawing axes (P2.10).
	 * Pass null (or the world default) to restore the identity transform.
	 * The tubes are built along local +X/+Y/+Z, so a basis rotation maps
	 * red→xDir, green→yDir, blue→zDir.
	 */
	setAxesTransform(axes: { origin: Vec3; xDir: Vec3; yDir: Vec3; zDir: Vec3 } | null): void {
		if (!this.axisGroup) return
		this.markDirty()
		if (!axes) {
			this.axisGroup.position.set(0, 0, 0)
			this.axisGroup.quaternion.identity()
			return
		}
		this.axisGroup.position.set(axes.origin[0], axes.origin[1], axes.origin[2])
		const basis = new THREE.Matrix4().makeBasis(
			new THREE.Vector3(...axes.xDir),
			new THREE.Vector3(...axes.yDir),
			new THREE.Vector3(...axes.zDir),
		)
		this.axisGroup.quaternion.setFromRotationMatrix(basis)
	}
	setShowGrid(show: boolean): void {
		if (this.groundColorPlane) this.groundColorPlane.visible = show
		this.markDirty()
	}
	setRenderStyle(style: RenderStyle): void {
		this.sceneSync.setRenderStyle(style)
	}

	setShowEdges(show: boolean): void {
		this.sceneSync.setEdgesVisible(show)
	}

	/** View → Hidden Geometry (P2.11): dashed soft/hidden edges. */
	setHiddenGeometry(show: boolean): void {
		this.sceneSync.setHiddenGeometry(show)
	}

	/** View → Section Planes: show/hide all section plane widgets. */
	setShowSectionPlanes(show: boolean): void {
		this.sceneSync.setSectionPlanesVisible(show)
	}

	/** View → Section Cuts: enable/disable the active section cut globally. */
	setSectionCuts(enabled: boolean): void {
		this.sceneSync.setSectionCutsEnabled(enabled)
	}

	setShowSky(show: boolean): void {
		const bg = this.scene.getObjectByName('horizonBackground')
		if (bg) bg.visible = show
		this.markDirty()
	}

	setShadows(enabled: boolean): void {
		this.markDirty()
		this.renderer.shadowMap.enabled = enabled
		const sun = this.scene.getObjectByName('sun') as THREE.DirectionalLight
		if (sun) sun.castShadow = enabled
	}

	// ─── Display style setters (P3.8 Styles panel) ───────────────────────────────

	/** Sky color: horizon shader uniform + renderer clear color + fog color. */
	setSkyColor(hex: string): void {
		this.markDirty()
		this._skyColor.set(hex)
		if (this._bgMat) (this._bgMat.uniforms.skyColor.value as THREE.Color).copy(this._skyColor)
		this.renderer.setClearColor(this._skyColor, 1)
		// Fog is sky-matched so the horizon blends seamlessly.
		if (this.scene.fog instanceof THREE.FogExp2) this.scene.fog.color.copy(this._skyColor)
	}

	/** Ground color: horizon shader uniform + ground color plane material. */
	setGroundColor(hex: string): void {
		this.markDirty()
		if (this._bgMat) (this._bgMat.uniforms.groundColor.value as THREE.Color).set(hex)
		if (this.groundColorPlane) (this.groundColorPlane.material as THREE.MeshBasicMaterial).color.set(hex)
	}

	/**
	 * Scene fog (THREE.FogExp2), color-matched to the current sky color. The
	 * horizon quad (ShaderMaterial, fog: false) and helper/overlay materials
	 * (fog: false) are unaffected; only real scene geometry fogs. three.js
	 * tracks fog presence per material and recompiles automatically on the
	 * null ↔ FogExp2 transition.
	 */
	setFog(enabled: boolean, density: number): void {
		this.markDirty()
		if (enabled) {
			if (this.scene.fog instanceof THREE.FogExp2) {
				this.scene.fog.density = density
				this.scene.fog.color.copy(this._skyColor)
			} else {
				this.scene.fog = new THREE.FogExp2(this._skyColor.getHex(), density)
			}
		} else if (this.scene.fog) {
			this.scene.fog = null
		}
	}

	/**
	 * Reposition the sun light (P3.8 sliders). Azimuth in degrees from +X
	 * toward +Z (0–360), altitude in degrees above the horizon (5–90), at a
	 * constant SUN_DISTANCE from the origin. The shadow camera is attached to
	 * the light (target stays at the origin), so shadows follow automatically.
	 */
	setSunPosition(azimuthDeg: number, altitudeDeg: number): void {
		const sun = this.scene.getObjectByName('sun') as THREE.DirectionalLight | null
		if (!sun) return
		this.markDirty()
		const az = azimuthDeg * DEG
		const alt = altitudeDeg * DEG
		sun.position.set(
			SUN_DISTANCE * Math.cos(alt) * Math.cos(az),
			SUN_DISTANCE * Math.sin(alt),
			SUN_DISTANCE * Math.cos(alt) * Math.sin(az),
		)
	}

	/** Edge line color override (SceneSync edge material). */
	setEdgeColor(hex: string): void {
		this.sceneSync.setEdgeColor(hex)
	}

	// ─── Render loop ─────────────────────────────────────────────────────────────

	startRenderLoop(): void {
		const loop = () => {
			if (this._disposed) return
			this._animFrameId = requestAnimationFrame(loop)
			// Self-heal if the layout size changed without a ResizeObserver delivery
			// (e.g. the app mounted in a hidden container).
			const cw = this.canvas.clientWidth
			const ch = this.canvas.clientHeight
			if ((cw !== this._width || ch !== this._height) && cw > 0 && ch > 0) {
				this.resize(cw, ch)
			}
			this.cameraController.update()
			if (this._useOrtho) this._syncOrthoFromPerspective()

			// P4.1: detect camera motion (any source — user orbit/pan/zoom,
			// scene tweens, walk/look-around tools) via matrix comparison.
			const cam = this.activeCamera
			cam.updateMatrixWorld()
			if (this._cameraChanged(cam)) this._renderNeeded = true
			if (!this._renderNeeded) return // idle tick — skip render + overlays
			this._renderNeeded = false

			// Keep horizon shader aligned to the current camera.
			if (this._bgMat) {
				this._invProjView.copy(cam.projectionMatrix).multiply(cam.matrixWorldInverse).invert()
				this._bgMat.uniforms.invProjView.value.copy(this._invProjView)
			}

			this.renderer.render(this.scene, this.activeCamera)
			this.onAfterRender?.()
		}
		this._animFrameId = requestAnimationFrame(loop)
	}

	/**
	 * Compare the active camera's matrixWorld + projectionMatrix (+ which
	 * camera is active) against the last rendered state. Updates the stored
	 * state when changed.
	 */
	private _cameraChanged(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): boolean {
		const st = this._lastCamState
		const w = cam.matrixWorld.elements
		const p = cam.projectionMatrix.elements
		const flag = this._useOrtho ? 1 : 0
		let changed = st[32] !== flag
		if (!changed) {
			for (let i = 0; i < 16; i++) {
				if (st[i] !== w[i] || st[16 + i] !== p[i]) {
					changed = true
					break
				}
			}
		}
		if (changed) {
			for (let i = 0; i < 16; i++) {
				st[i] = w[i]
				st[16 + i] = p[i]
			}
			st[32] = flag
		}
		return changed
	}

	stopRenderLoop(): void {
		if (this._animFrameId !== null) {
			cancelAnimationFrame(this._animFrameId)
			this._animFrameId = null
		}
	}

	dispose(): void {
		this._disposed = true
		this.stopRenderLoop()
		this.sceneSync.dispose()
		this.cameraController.dispose()
		this.renderer.dispose()
	}

	get domElement(): HTMLCanvasElement {
		return this.renderer.domElement
	}
}

interface ScreenPoint { x: number; y: number }

/** Monotonic-chain convex hull of the eight projected enclosure corners. */
function convexHull2D(points: ScreenPoint[]): ScreenPoint[] {
	const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y)
	if (sorted.length <= 1) return sorted
	const cross = (o: ScreenPoint, a: ScreenPoint, b: ScreenPoint) =>
		(a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
	const lower: ScreenPoint[] = []
	for (const point of sorted) {
		while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop()
		lower.push(point)
	}
	const upper: ScreenPoint[] = []
	for (let i = sorted.length - 1; i >= 0; i--) {
		const point = sorted[i]
		while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop()
		upper.push(point)
	}
	lower.pop()
	upper.pop()
	return lower.concat(upper)
}

/** Convex-polygon containment with a small screen-pixel boundary tolerance. */
function pointInConvexPolygon(point: ScreenPoint, polygon: ScreenPoint[], tolerance: number): boolean {
	let sign = 0
	for (let i = 0; i < polygon.length; i++) {
		const a = polygon[i]
		const b = polygon[(i + 1) % polygon.length]
		const dx = b.x - a.x
		const dy = b.y - a.y
		const cross = dx * (point.y - a.y) - dy * (point.x - a.x)
		const allowed = tolerance * Math.hypot(dx, dy)
		if (Math.abs(cross) <= allowed) continue
		const current = Math.sign(cross)
		if (sign !== 0 && current !== sign) return false
		sign = current
	}
	return true
}
