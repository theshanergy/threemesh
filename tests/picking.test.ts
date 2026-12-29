import * as THREE from 'three'
import { afterEach, expect, test } from 'vitest'
import {
  clearInferenceMemory, computeConstrainedSnap, computeInference, raycastGuides, raycastModelAll,
  setHiddenGeometryPickable, setPickingSectionCuts,
} from '@/core/InferenceEngine'
import { setSpatialIndexingEnabled } from '@/core/SpatialIndex'
import { commitLoop } from '@/core/CommitGeometry'
import { surfaceFaceIds } from '@/core/Connectivity'
import { createEmptyModel, findEdge, moveVertices, removeFace } from '@/core/GeometryModel'
import { duplicateInstance, makeGroup, scaleInstances, translateInstances } from '@/core/GroupOperations'
import { buildExportGroup } from '@/core/modelMeshes'
import { addSectionPlane } from '@/core/SectionPlanes'
import { rayFromCamera, screenToNDC, worldToScreen } from '@/utils/math3d'
import type { SceneModel, Vec3 } from '@/types'

afterEach(() => {
  clearInferenceMemory()
  setHiddenGeometryPickable(false)
  setSpatialIndexingEnabled(true)
  setPickingSectionCuts(true)
})

const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100)
camera.position.set(0, 0, 20)
camera.updateMatrixWorld()

function at(model: SceneModel, point: Vec3, view: THREE.Camera = camera, radius = 2) {
  const [mouseX, mouseY] = worldToScreen(point, view, 800, 800)
  const ray = rayFromCamera(...screenToNDC(mouseX, mouseY, 800, 800), view)
  const opts = { model, camera: view, mouseX, mouseY, canvasWidth: 800, canvasHeight: 800 }
  return {
    guide: () => raycastGuides(model, ray, view, 800, 800, mouseX, mouseY, radius),
    hits: () => raycastModelAll(model, ray, view, 800, 800, mouseX, mouseY, radius),
    infer: () => computeInference({ ...opts, axisLock: 'none', snapRadius: radius }),
    snap: () => computeConstrainedSnap({
      ...opts, axis: [0,0,1], startPoint: [2,2,-2], currentDistance: 3.1, screenSnapRadius: radius,
    }),
  }
}

function square(z = 1, model = createEmptyModel()) {
  return commitLoop(model, [[1,1,z], [9,1,z], [9,9,z], [1,9,z]])
}

test('clicks and snaps respect concave arms, notches, cutouts and backfaces', () => {
  const l = commitLoop(createEmptyModel(), [[1,1,1], [1,9,1], [3,9,1], [3,3,1], [9,3,1], [9,1,1]])
  const island = commitLoop(l.model, [[4,1.5,1], [5,1.5,1], [5,2.5,1], [4,2.5,1]])
  const model = removeFace(island.model, island.loopFaceId!)
  for (const pos of [[2,8,1], [8,2,1]] as Vec3[]) {
    const cursor = at(model, pos)
    expect(cursor.hits().map(hit => hit.id)).toEqual([l.loopFaceId])
    expect(cursor.infer()).toMatchObject({ type: 'onFace', entityId: l.loopFaceId })
  }
  expect(at(model, [4.5,2,1]).hits()).toEqual([])
  expect(at(model, [5,5,1]).hits()).toEqual([])
  const grouped = makeGroup(model, [l.loopFaceId!])!
  expect(at(grouped.model, [2,8,1]).hits()[0]).toMatchObject({ type: 'instance', id: grouped.instanceId })
  expect(at(grouped.model, [4.5,2,1]).hits()).toEqual([])
})

test('nearest wins across placements, selection cycles through overlaps and a section exposes the next face', () => {
  const lower = square()
  const upper = square(4, lower.model)
  const grouped = makeGroup(upper.model, [upper.loopFaceId!])!
  const cursor = at(grouped.model, [3,3,4])
  expect(cursor.hits().map(hit => hit.id)).toEqual([grouped.instanceId, lower.loopFaceId])
  expect(cursor.infer().entityId).toBe(grouped.instanceId)
  expect(cursor.snap()).toMatchObject({ distance: 6, guideEntityId: grouped.instanceId })
  const [cut] = addSectionPlane(grouped.model, [0,0,2], [0,0,1])
  const clipped = at(cut, [3,3,4])
  expect(clipped.hits().map(hit => hit.id)).toEqual([lower.loopFaceId])
  expect(clipped.infer().entityId).toBe(lower.loopFaceId)
  expect(clipped.snap()?.distance).toBe(3)
  setPickingSectionCuts(false)
  expect(clipped.infer().entityId).toBe(grouped.instanceId)
})

test('invisible layers remove all hits and inference, locked layers still attract snaps', () => {
  const { model, vertexIds } = square()
  const layer = model.layers[model.activeLayerId]
  function on(visible: boolean, locked: boolean) {
    return { ...model, layers: { [layer.id]: { ...layer, visible, locked } } }
  }
  for (const point of [[1,1,1], [5,1,1], [2,2,1]] as Vec3[]) {
    const hidden = at(on(false, false), point)
    expect(hidden.hits()).toEqual([])
    expect(hidden.infer().entityId).toBeUndefined()
    expect(hidden.snap()).toBeNull()
    const locked = at(on(true, true), point)
    expect(locked.hits()).toEqual([])
    expect(locked.infer().entityId).toBeDefined()
  }
  expect(at(on(true, true), [1,1,1]).infer().entityId).toBe(vertexIds[0])
})

test('changing visibility or locks invalidates a soft surface flood even with identical topology', () => {
  const { model, vertexIds, loopFaceId } = square()
  const other = commitLoop(model, [[9,1,1], [10,1,1], [10,9,1], [9,9,1]])
  const joined = other.model
  const common = findEdge(joined, vertexIds[1], vertexIds[2])!
  joined.edges[common.id] = { ...common, soft: true }
  joined.faces[other.loopFaceId!] = { ...joined.faces[other.loopFaceId!], layerId: 'other', hidden: true }
  const seed = loopFaceId!
  expect(surfaceFaceIds(joined, seed)).toEqual([seed])
  setHiddenGeometryPickable(true)
  expect(surfaceFaceIds(joined, seed)).toHaveLength(2)
  const layer = { ...model.layers[model.activeLayerId], id: 'other', locked: true }
  const locked = { ...joined, layers: { ...joined.layers, other: layer } }
  expect(surfaceFaceIds(locked, seed)).toEqual([seed])
  expect(surfaceFaceIds(locked, other.loopFaceId!)).toEqual([])
})

test('perspective picks reject mirrored geometry behind the eye and clip crossing segments', () => {
  const view = new THREE.PerspectiveCamera(60, 1, 0.1, 100)
  view.updateMatrixWorld()
  const { model } = square()
  expect(at(model, [-1,-1,-1], view).hits()).toEqual([])
  const line = createEmptyModel()
  line.vertices.a = { id: 'a', x: 1, y: 0, z: 4 }
  line.vertices.b = { id: 'b', x: 1, y: 0, z: -4 }
  line.edges.ab = { id: 'ab', v1: 'a', v2: 'b', layerId: line.activeLayerId, hidden: false, soft: false, smooth: false }
  expect(at(line, [-1,0,-8], view).hits()).toEqual([])
  expect(at(line, [1,0,-3], view).hits()[0].id).toBe('ab')
})

// More than FULL_SCAN_LIMIT independent primitives of each kind. Compare
// accelerated and exact paths on identical immutable geometry and camera poses.
function largeGrid() {
  const model = createEmptyModel()
  for (let i = 0; i < 576; i++) {
    const x = i % 24 - 12, y = Math.floor(i / 24) - 12
    const ids = ['a', 'b', 'c'].map(letter => letter + i)
    const z = i % 3
    const coords = [[x, y], [x + 1, y], [x, y + 1]]
    ids.forEach((id, j) => {
      model.vertices[id] = { id, x: coords[j][0], y: coords[j][1], z }
      model.edges['e' + id] = {
        id: 'e' + id, v1: id, v2: ids[(j + 1) % 3], soft: false, smooth: false,
        hidden: false, layerId: model.activeLayerId,
      }
    })
    const id = 'f' + i
    model.faces[id] = { id, vertices: ids, normal: [0,0,1], hidden: false, layerId: model.activeLayerId, materialId: null, reversed: false }
  }
  return model
}

test('tree queries match full scans through orbit, nested reflection, scale, translation and distance fallback', () => {
  const root = largeGrid()
  const model = createEmptyModel()
  model.componentDefinitions.grid = {
    id: 'grid', name: 'Grid', isGroup: false, description: '',
    geometry: { vertices: root.vertices, edges: root.edges, faces: root.faces },
  }
  model.componentInstances.first = {
    id: 'first', definitionId: 'grid', transform: new THREE.Matrix4().makeScale(-0.8, 1.1, 1).toArray(),
    name: '', hidden: false, locked: false, layerId: model.activeLayerId,
  }
  const group = makeGroup(model, ['first'])!
  const { model: two, instanceId: other } = duplicateInstance(group.model, group.instanceId)!
  const copies = translateInstances(two, [other], [7, 2, 3])
  const perspective = new THREE.PerspectiveCamera(48, 1, 0.1, 200)
  for (let i = 0; i < 30; i++) {
    perspective.position.set(Math.sin(i) * 12, 5, 28)
    perspective.lookAt(0, 0, 0)
    perspective.updateMatrixWorld()
    const view = i % 3 ? perspective : camera
    const point: Vec3 = [i % 5 === 0 ? 21 : (i * 13 % 17) - 8.2, i * 7 % 13 - 6.1, 1]
    for (const scene of [root, copies]) {
      const cursor = at(scene, point, view, i % 2 ? 12 : 3)
      function run(index: boolean) {
        setSpatialIndexingEnabled(index)
        clearInferenceMemory()
        return { hits: cursor.hits(), infer: cursor.infer(), snap: cursor.snap() }
      }
      expect(run(true)).toEqual(run(false))
    }
  }
})

test.each(['root', 'reflected', 'reflected warp'])('picking matches exported triangle depth and winding for %s', mode => {
  const original = square()
  let model = mode === 'reflected' ? original.model :
    moveVertices(original.model, new Map([[original.vertexIds[2], [9,9,9]]]))
  const x = mode === 'root' ? 7 : -7
  if (mode !== 'root') {
    const group = makeGroup(model, [original.loopFaceId!])!
    model = scaleInstances(group.model, [group.instanceId], [0,0,0], -1, 1, 1)
  }
  const mesh = buildExportGroup(model)
  const ray = new THREE.Raycaster(new THREE.Vector3(x, 2, 20), new THREE.Vector3(0,0,-1))
  const reference = ray.intersectObject(mesh)[0]
  const attr = (reference.object as THREE.Mesh).geometry.getAttribute('position')
  const world = (i: number) => new THREE.Vector3().fromBufferAttribute(attr, i).applyMatrix4(reference.object.matrixWorld)
  const { a, b, c } = reference.face!
  const normal = THREE.Triangle.getNormal(world(a), world(b), world(c), new THREE.Vector3())
  const [cut] = addSectionPlane(model, [0,0,2], [0,0,1])
  for (const scene of [model, cut]) {
    const cursor = at(scene, [x,2,1])
    expect(cursor.hits()[0].point[2]).toBeCloseTo(reference.point.z)
    expect(cursor.infer().position[2]).toBeCloseTo(reference.point.z)
    expect(new THREE.Vector3(...cursor.infer().planeNormal!).distanceTo(normal)).toBeLessThan(1e-9)
    expect(cursor.snap()?.distance).toBeCloseTo(reference.point.z + 2)
  }
})

test('crossing edges use cursor depth instead of midpoint depth', () => {
  const model = createEmptyModel()
  function line(id: string, a: Vec3, b: Vec3) {
    for (const [i, [x,y,z]] of [a,b].entries()) model.vertices[id+i] = { id: id+i, x,y,z }
    model.edges[id] = { id, v1: id+0, v2: id+1, soft: false, smooth: false, hidden: false, layerId: model.activeLayerId }
  }
  line('near', [-1,0,9], [9,0,-11])
  line('far', [0,-1,1], [0,1,1])
  const hits = at(model, [0,0,7]).hits()
  expect(hits.map(h => h.id)).toEqual(['near', 'far'])
  expect(hits[0].point[2]).toBeCloseTo(7)
})

test('guide inference and erasing share camera clipping, independent of section cuts', () => {
  const view = new THREE.PerspectiveCamera(60, 1, 0.1, 100)
  view.updateMatrixWorld()
  const [model] = addSectionPlane(createEmptyModel(), [0,0,-5], [0,0,1])
  model.guides = {
    point: { id: 'point', type: 'point', x: 1, y: 1, z: 4 },
    line: { id: 'line', type: 'line', origin: [1,1,4], direction: [0,1,0] },
    front: { id: 'front', type: 'point', x: 1, y: 1, z: -4 },
    crossing: { id: 'crossing', type: 'line', origin: [1,0,0], direction: [0,0,1] },
  }
  const behind = at(model, [-1,-1,-4], view)
  expect(behind.guide()).toBeNull()
  expect(behind.infer().entityId).toBeUndefined()
  const front = at(model, [1,1,-4], view)
  expect(front.guide()?.id).toBe('front')
  expect(front.infer().entityId).toBe('front')
  expect(at(model, [1,0,-4], view).guide()?.id).toBe('crossing')
})
