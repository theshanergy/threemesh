import * as THREE from 'three'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { CameraController } from '@/renderer/CameraController'
import { ViewportRenderer } from '@/renderer/ViewportRenderer'

afterEach(() => vi.restoreAllMocks())

/** Exercise the viewport's actual projection switch without a GPU or animation loop. */
function viewport(): ViewportRenderer {
  const canvas = Object.assign(new EventTarget(), {
    clientHeight: 600,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }),
  }) as HTMLCanvasElement
  const camera = new THREE.PerspectiveCamera(35, 4 / 3, 0.01, 10000)
  const cameraController = new CameraController(camera, canvas, new THREE.Scene())
  onTestFinished(() => cameraController.dispose())
  return Object.assign(Object.create(ViewportRenderer.prototype) as ViewportRenderer, {
    camera, cameraController, orthoCamera: new THREE.OrthographicCamera(),
  })
}

test('empty named views retain exact vertical axes, their orbit locks and a finite projection before resize', () => {
  const view = viewport()
  for (const name of ['top', 'bottom'] as const) {
    view.setView(name)
    const direction = view.activeCamera.getWorldDirection(new THREE.Vector3())
    expect(direction.distanceTo(new THREE.Vector3(0, name === 'top' ? -1 : 1, 0))).toBeLessThan(1e-12)
    expect(view.activeCamera.projectionMatrix.elements.every(Number.isFinite)).toBe(true)
    expect(view.cameraController.isLocked).toBe(true)
    expect(view.useOrtho).toBe(true)
  }
  view.setView('isometric')
  expect(view.cameraController.isLocked).toBe(false)
  expect(view.useOrtho).toBe(false)
})

test.each(['isometric', 'front', 'top', 'bottom'] as const)('%s keeps an off-center cursor fixed across zoom and pan', name => {
  const view = viewport()
  const cc = view.cameraController
  view.setView(name)
  const mode = view.useOrtho ? 'orthographic' : 'perspective'
  const start = view.camera.position.clone()
  const ndc = new THREE.Vector2(0.6, 0.4)
  const ray = new THREE.Raycaster()
  ray.setFromCamera(ndc, view.activeCamera)
  const point = ray.ray.at(40, new THREE.Vector3())
  const project = () => {
    view.setCameraMode(mode)
    view.activeCamera.updateMatrixWorld()
    return point.clone().project(view.activeCamera)
  }
  cc.zoomToward(740, 230, 0.5)
  expect(view.camera.position.distanceTo(cc.target)).toBeCloseTo(start.length() / 2, 10)
  expect(project().x).toBeCloseTo(ndc.x, 10)
  expect(project().y).toBeCloseTo(ndc.y, 10)
  cc.zoomToward(740, 230, 2)
  expect(view.camera.position.distanceTo(start)).toBeLessThan(1e-12)
  expect(cc.target.length()).toBeLessThan(1e-12)
  if (view.useOrtho) {
    cc.pan(40, 60)
    expect(project().x).toBeCloseTo(ndc.x + 0.1, 10)
    expect(project().y).toBeCloseTo(ndc.y - 0.2, 10)
  }
})

test('zoom to selection preserves orientation and fits all corners in a narrow, zoomed perspective view', () => {
  const view = viewport()
  const { camera, cameraController: cc } = view
  camera.aspect = 0.45
  camera.zoom = 1.2
  camera.updateProjectionMatrix()
  view.setView('isometric')
  const previous = camera.quaternion.clone()
  cc.zoomSelection([8000, -2500, 100], [18000, 2500, 200])
  camera.updateMatrixWorld()
  expect(camera.quaternion.equals(previous)).toBe(true)
  expect(cc.target.toArray()).toEqual([13000, 0, 150])
  for (const x of [8000, 18000]) for (const y of [-2500, 2500]) for (const z of [100, 200]) {
    const corner = new THREE.Vector3(x, y, z).project(camera)
    expect(Math.max(Math.abs(corner.x), Math.abs(corner.y))).toBeLessThan(0.91)
    expect(Math.abs(corner.z)).toBeLessThan(1)
  }
  view.setCameraMode('orthographic')
  expect(view.orthoCamera.far).toBe(camera.far)
  const previousDistance = camera.position.distanceTo(cc.target)
  cc.zoomToward(500, 350, 1.1)
  expect(camera.position.distanceTo(cc.target)).toBeCloseTo(1.1 * previousDistance)
})

test('opposite saved views orbit the target at constant radius, including older scenes with collinear up vectors', () => {
  const view = viewport()
  const { camera, cameraController: cc } = view
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  view.setView('top')
  cc.tweenTo([0, -20, 0], [0, 0, 0], [0, 1, 0], 800)
  for (const t of [0, 200, 400, 600, 800]) {
    now.mockReturnValue(t)
    cc.update()
    view.setCameraMode('orthographic')
    expect(view.orthoCamera.top).toBeCloseTo(20 * cc.halfHeightRatio, 10)
    expect(camera.position.distanceTo(cc.target)).toBeCloseTo(20, 10)
    expect(camera.up.length()).toBeCloseTo(1, 10)
  }
  expect(camera.position.toArray()).toEqual([0, -20, 0])
  expect(camera.up.toArray()).toEqual([0, 0, 1])
  expect(cc.isTweening).toBe(false)
  cc.tweenTo([0, 0, 0], [0, 0, 0], [0, 1, 0])
  expect(cc.isTweening).toBe(false)
})

test('document framing centers distant geometry and restores a usable scale on New', () => {
  const view = viewport()
  const cc = view.cameraController
  view.setView('front')
  const object = new THREE.Mesh(new THREE.BoxGeometry(90, 50, 180), new THREE.MeshBasicMaterial())
  object.position.set(350000, -55000, 780)
  cc.scene.add(object)
  cc.frameDocument()
  expect(cc.target.toArray()).toEqual(object.position.toArray())
  cc.scene.remove(object)
  object.geometry.dispose()
  object.material.dispose()
  cc.frameDocument()
  expect(cc.target.length()).toBe(0)
  expect(cc.camera.position.length()).toBeCloseTo(Math.hypot(15, 10, 15))
  expect(cc.isLocked).toBe(true)
})
