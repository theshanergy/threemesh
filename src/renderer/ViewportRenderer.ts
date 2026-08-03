/**
 * ViewportRenderer — Three.js WebGL renderer setup and animation loop.
 */

import * as THREE from 'three'
import type { RenderStyle } from '@/types'
import { CameraController } from './CameraController'
import { SceneSync } from './SceneSync'

// SketchUp-style two-tone horizon colors, matched to the dark UI theme.
const SKY_COLOR = 0x0e0e11 // Matches --color-app-bg
const GROUND_COLOR = 0x161618 // Matches --color-panel-bg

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

	private _useOrtho = false
	private _animFrameId: number | null = null
	private _width = 0
	private _height = 0
	private _disposed = false
	private _bgMat: THREE.ShaderMaterial | null = null
	private _invProjView = new THREE.Matrix4()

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

		// Scene
		this.scene = new THREE.Scene()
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
				new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest, depthWrite: false }),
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
		const groundPlane = new THREE.Mesh(new THREE.PlaneGeometry(1000, 1000), new THREE.ShadowMaterial({ opacity: 0.2 }))
		groundPlane.name = 'groundPlane'
		groundPlane.rotation.x = -Math.PI / 2
		groundPlane.receiveShadow = true
		groundPlane.renderOrder = -1
		this.scene.add(groundPlane)
		this.groundPlane = groundPlane
	}

	// ─── Resize ──────────────────────────────────────────────────────────────────

	resize(width: number, height: number): void {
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
	 * The camera is then zoomed to fit all scene geometry.
	 */
	setView(name: Parameters<CameraController['setView']>[0]): void {
		const locked = name !== 'isometric'
		// Snap the orbit target to the scene center first so setView orients
		// the camera in the correct direction before zoomExtents fits the distance.
		const bounds = this.cameraController.computeSceneBounds()
		if (bounds) {
			this.cameraController.target.addVectors(bounds.min, bounds.max).multiplyScalar(0.5)
		}
		this.cameraController.setView(name)
		if (locked) this.cameraController.lockOrbit()
		this.setCameraMode(locked ? 'orthographic' : 'perspective')
		this.cameraController.zoomExtents(null)
	}

	private _syncOrthoFromPerspective(): void {
		const dist = this.camera.position.distanceTo(this.cameraController.target)
		const halfH = Math.tan((this.camera.fov * Math.PI) / 360) * dist
		const halfW = halfH * (this._width / Math.max(this._height, 1))
		this.orthoCamera.left = -halfW
		this.orthoCamera.right = halfW
		this.orthoCamera.top = halfH
		this.orthoCamera.bottom = -halfH
		this.orthoCamera.position.copy(this.camera.position)
		this.orthoCamera.quaternion.copy(this.camera.quaternion)
		this.orthoCamera.updateProjectionMatrix()
	}

	// ─── Visibility toggles ──────────────────────────────────────────────────────

	setShowAxes(show: boolean): void {
		if (this.axisGroup) this.axisGroup.visible = show
	}
	setShowGrid(show: boolean): void {
		if (this.groundColorPlane) this.groundColorPlane.visible = show
	}
	setShowGroundPlane(show: boolean): void {
		if (this.groundPlane) this.groundPlane.visible = show
	}
	setRenderStyle(style: RenderStyle): void {
		this.sceneSync.setRenderStyle(style)
	}

	setShowEdges(show: boolean): void {
		this.sceneSync.setEdgesVisible(show)
	}

	setShowSky(show: boolean): void {
		const bg = this.scene.getObjectByName('horizonBackground')
		if (bg) bg.visible = show
	}

	setShadows(enabled: boolean): void {
		this.renderer.shadowMap.enabled = enabled
		const sun = this.scene.getObjectByName('sun') as THREE.DirectionalLight
		if (sun) sun.castShadow = enabled
	}

	// ─── Render loop ─────────────────────────────────────────────────────────────

	startRenderLoop(): void {
		const loop = () => {
			if (this._disposed) return
			this._animFrameId = requestAnimationFrame(loop)
			this.cameraController.update()
			if (this._useOrtho) this._syncOrthoFromPerspective()

			// Keep horizon shader aligned to the current camera.
			if (this._bgMat) {
				const cam = this.activeCamera
				cam.updateMatrixWorld()
				this._invProjView.copy(cam.projectionMatrix).multiply(cam.matrixWorldInverse).invert()
				this._bgMat.uniforms.invProjView.value.copy(this._invProjView)
			}

			this.renderer.render(this.scene, this.activeCamera)
		}
		this._animFrameId = requestAnimationFrame(loop)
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
