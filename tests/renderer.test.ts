import * as THREE from 'three'
import { expect, test, vi } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel, moveVertices } from '@/core/GeometryModel'
import { addSectionPlane } from '@/core/SectionPlanes'
import { CameraController } from '@/renderer/CameraController'
import { detachChildren } from '@/renderer/detachChildren'
import { SceneSync } from '@/renderer/SceneSync'

test('moving just a hole updates both sides of the host face and leaves unrelated material batches intact', () => {
  const outer = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,0,10], [0,0,10]]).model
  const island = commitLoop(outer, [[2,0,2], [4,0,2], [4,0,4], [2,0,4]]).model
  const model = commitLoop(island, [[20,0,0], [21,0,0], [21,0,1]]).model
  const host = Object.values(model.faces).find(face => face.holes?.length)!
  const otherId = Object.keys(model.faces).find(id => !(id in island.faces))!
  model.faces[otherId].materialId = 'color-blue'
  const sync = new SceneSync(new THREE.Scene())
  sync.sync(model, new Set())
  const mesh = sync.getFaceMeshById(host.id)!
  const original = mesh.geometry
  const other = sync.getFaceMeshById(otherId)!.geometry
  const disposed = vi.fn()
  original.addEventListener('dispose', disposed)
  const moved = moveVertices(model, new Map([[host.holes![0][0], [2.5,0,2]]]))
  expect(moved.faces[host.id]).toBe(host)
  sync.sync(moved, new Set())
  expect(mesh.geometry).not.toBe(original)
  expect(mesh.geometry.getAttribute('position').getX(host.vertices.length)).toBe(2.5)
  expect((mesh.children[0] as THREE.Mesh).geometry).toBe(mesh.geometry)
  expect(disposed).toHaveBeenCalledOnce()
  expect(sync.getFaceMeshById(otherId)!.geometry).toBe(other)
  sync.dispose()
})

test('selection restyles the changed faces and section frame without rebuilding geometry', () => {
  const sketch = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,0,10], [0,0,10]]).model
  const [model, planeId] = addSectionPlane(sketch, [0,0,0], [1,0,0])
  const faceId = Object.keys(model.faces)[0]
  const sync = new SceneSync(new THREE.Scene())
  sync.sync(model, new Set())
  const mesh = sync.getFaceMeshById(faceId)!
  const material = mesh.material
  const frame = sync.sectionGroup.children.find(obj => obj instanceof THREE.LineLoop) as THREE.LineLoop
  const frameMaterial = frame.material
  sync.updateSelection(new Set([faceId, planeId]), model)
  expect(mesh.material).not.toBe(material)
  expect(frame.material).not.toBe(frameMaterial)
  sync.updateSelection(new Set(), model)
  expect(mesh.material).toBe(material)
  expect(frame.material).toBe(frameMaterial)
  expect(frame.parent).toBe(sync.sectionGroup)
  sync.dispose()
})

test('fit encloses visible edge-only sketches in world coordinates, excluding helpers and hidden groups', () => {
  const scene = new THREE.Scene()
  const camera = new CameraController(new THREE.PerspectiveCamera(), new EventTarget() as HTMLCanvasElement, scene)
  const sync = new SceneSync(scene)
  const model = createEmptyModel()
  model.vertices.a = { id: 'a', x: 1, y: 2, z: 3 }
  model.vertices.b = { id: 'b', x: 4, y: 5, z: 6 }
  model.edges.line = { id: 'line', v1: 'a', v2: 'b', hidden: false, soft: false, smooth: false, layerId: model.activeLayerId }
  model.guides.origin = { id: 'origin', type: 'line', origin: [0,0,0], direction: [1,0,0] }
  sync.sync(model, new Set())
  sync.addTempLine([-100,-100,-100], [100,100,100])
  sync.edgeGroup.position.x = 10
  const bounds = camera.computeSceneBounds()!
  expect(bounds.min.toArray()).toEqual([11,2,3])
  expect(bounds.max.toArray()).toEqual([14,5,6])
  sync.setEdgesVisible(false)
  expect(camera.computeSceneBounds()).toBeNull()
  camera.dispose()
  sync.dispose()
})

test('tool previews release both geometry and material, including at unmount', () => {
  const scene = new THREE.Scene()
  const sync = new SceneSync(scene)
  const disposeGeometry = vi.fn()
  const disposeMaterial = vi.fn()
  for (let i = 0; i < 2; i++) {
    const line = sync.addTempLine([0,0,0], [1,0,0])
    line.geometry.addEventListener('dispose', disposeGeometry)
    ;(line.material as THREE.Material).addEventListener('dispose', disposeMaterial)
    if (i === 0) sync.clearTemp()
  }
  sync.dispose()
  expect(disposeGeometry).toHaveBeenCalledTimes(2)
  expect(disposeMaterial).toHaveBeenCalledTimes(2)
  expect(scene.children).toHaveLength(0)
})

test('hover previews keep cutouts open', () => {
  const sync = new SceneSync(new THREE.Scene())
  const mesh = sync.addTempPolygon(
    [[0,0,0], [10,0,0], [10,0,10], [0,0,10]], 0xffaa00, 0.3,
    [[[2,0,2], [4,0,2], [4,0,4], [2,0,4]]],
  )
  const ray = new THREE.Raycaster(new THREE.Vector3(3, 5, 3), new THREE.Vector3(0, -1, 0))
  expect(ray.intersectObject(mesh)).toHaveLength(0)
  ray.ray.origin.set(1, 5, 3)
  expect(ray.intersectObject(mesh).length).toBeGreaterThan(0)
  sync.dispose()
})

test('bulk detach keeps child order and emits Three removal events exactly once', () => {
  const group = new THREE.Group()
  const [a, b, c, d] = Array.from({ length: 4 }, () => new THREE.Object3D())
  group.add(a, b, c, d)
  const removed: THREE.Object3D[] = []
  group.addEventListener('childremoved', event => removed.push(event.child))
  const childEvent = vi.fn()
  b.addEventListener('removed', childEvent)
  detachChildren(group, new Set([b, d]))
  expect(group.children).toEqual([a, c])
  expect(removed).toEqual([b, d])
  expect(b.parent).toBeNull()
  expect(c.parent).toBe(group)
  detachChildren(group)
  expect(group.children).toHaveLength(0)
  expect(removed).toEqual([b, d, a, c])
  expect(childEvent).toHaveBeenCalledOnce()
})
