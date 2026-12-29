import * as THREE from 'three'
import { expect, test, vi } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { buildFaceBatches, transparentPages } from '@/core/FaceBatches'
import { createEmptyModel, moveVertices, updateLayer, updateMaterial } from '@/core/GeometryModel'
import { addSectionPlane } from '@/core/SectionPlanes'
import { CameraController } from '@/renderer/CameraController'
import { SceneSync } from '@/renderer/SceneSync'
import type { DefinitionGeometry } from '@/types'

function fixture(faceCount = 4, copies = 1) {
  const model = createEmptyModel()
  const layerId = model.activeLayerId
  const geometry: DefinitionGeometry = { vertices: {}, edges: {}, faces: {} }
  model.componentDefinitions.part = { id: 'part', name: 'Part', description: '', isGroup: false, geometry }
  for (let i = 0; i < faceCount; i++) {
    const id = 'face' + i
    const vertices = [[2 * i, 0], [2 * i + 1, 0], [2 * i, 2]].map(([x, y], j) => {
      const vertexId = id + '-' + j
      geometry.vertices[vertexId] = { id: vertexId, x, y, z: 0 }
      return vertexId
    })
    geometry.faces[id] = { id, layerId, vertices, normal: [0,0,1], reversed: false, hidden: false, materialId: 'color-red' }
    const edge = 'edge' + i
    geometry.edges[edge] = { id: edge, v1: vertices[0], v2: vertices[1], layerId, soft: false, smooth: false, hidden: false }
  }
  for (let i = 0; i < copies; i++) {
    const id = 'copy' + i
    const transform = new THREE.Matrix4().makeTranslation(100 * i, 0, 0).toArray()
    model.componentInstances[id] = { id, layerId, definitionId: 'part', name: '', transform, hidden: false, locked: false }
  }
  return { model, geometry, sync: new SceneSync(new THREE.Scene()) }
}

function fronts(sync: SceneSync, instanceId = 'copy0') {
  const meshes: THREE.Mesh[] = []
  sync.instanceGroup.traverseVisible(child => {
    if (child instanceof THREE.Mesh && child.userData.instanceId === instanceId && child.userData.type === 'instance_face') meshes.push(child)
  })
  return meshes
}

function visibleLines(sync: SceneSync) {
  const lines: THREE.LineSegments[] = []
  sync.instanceGroup.traverseVisible(child => {
    if (child instanceof THREE.LineSegments) lines.push(child)
  })
  return lines
}

test('opaque faces share indexed batches across copies, preserving UV seams, clipping and shadow flags', () => {
  const { model, geometry, sync } = fixture(500, 2)
  geometry.faces.face499.materialId = 'color-blue'
  const [cut] = addSectionPlane(model, [10,0,0], [1,0,0])
  sync.sync(cut, new Set())
  const first = fronts(sync)
  const second = fronts(sync, 'copy1')
  expect(first).toHaveLength(2)
  expect(second).toHaveLength(2)
  expect(first[0].geometry).toBe(second[0].geometry)
  expect(first[0].geometry.index!.count).toBe(499 * 3)
  expect(first[1].geometry.index!.count).toBe(3)
  expect(first[0].geometry.getAttribute('uv').getX(4)).toBeCloseTo(-3 / 12)
  expect(first[0].geometry.getAttribute('normal').getZ(4)).toBe(1)
  expect(first[0].castShadow && first[0].receiveShadow).toBe(true)
  const back = first[0].children[0] as THREE.Mesh
  expect(back.geometry).toBe(first[0].geometry)
  expect((back.material as THREE.Material).side).toBe(THREE.BackSide)
  const material = first[0].material as THREE.Material
  expect(material.clippingPlanes).toHaveLength(1)
  sync.setSectionCutsEnabled(false)
  expect(material.clippingPlanes).toHaveLength(0)
  sync.updateSelection(new Set(['copy0']), cut)
  expect(first[0].material).not.toBe(material)
  expect(second[0].material).toBe(material)
  sync.updateSelection(new Set(), cut)
  expect(first[0].material).toBe(material)
  const dispose = vi.fn()
  first[0].geometry.addEventListener('dispose', dispose)
  sync.dispose()
  expect(dispose).toHaveBeenCalledOnce()
})

test('partial selection partitions only the open copy and releases its private buffers', () => {
  const { model, sync } = fixture(4, 2)
  sync.sync(model, new Set())
  const shared = fronts(sync)[0].geometry
  const disposeShared = vi.fn()
  shared.addEventListener('dispose', disposeShared)
  sync.setEditingPath(['copy0'])
  sync.sync(model, new Set(['face0', 'face2', 'edge0']))
  const mesh = fronts(sync)[0]
  expect(mesh.geometry).not.toBe(shared)
  expect(mesh.geometry.groups).toEqual([
    { start: 0, count: 6, materialIndex: 0 },
    { start: 6, count: 6, materialIndex: 1 },
  ])
  expect([...mesh.geometry.index!.array]).toEqual([3,4,5,9,10,11,0,1,2,6,7,8])
  expect([...shared.index!.array]).toEqual([0,1,2,3,4,5,6,7,8,9,10,11])
  const [base, highlight] = mesh.material as THREE.Material[]
  expect(base).not.toBe(highlight)
  expect((mesh.children[0] as THREE.Mesh).material).toHaveLength(2)
  expect(visibleLines(sync).some(line => line.name === 'instance_edges_selected')).toBe(true)
  const sibling = fronts(sync, 'copy1')
  expect(sibling).toHaveLength(4)
  expect((sibling[0].material as THREE.Material).transparent).toBe(true)
  const disposePrivate = vi.fn()
  mesh.geometry.addEventListener('dispose', disposePrivate)
  sync.updateSelection(new Set(['face0', 'face1', 'face2', 'face3']), model)
  expect(disposePrivate).toHaveBeenCalledOnce()
  expect(fronts(sync)[0].geometry).toBe(shared)
  expect(fronts(sync)[0].material).toBe(highlight)
  expect(fronts(sync, 'copy1')[0]).toBe(sibling[0])
  sync.setEditingPath([])
  sync.sync(model, new Set())
  expect(fronts(sync, 'copy1')[0].geometry).toBe(shared)
  expect(disposeShared).not.toHaveBeenCalled()
  sync.dispose()
  expect(disposeShared).toHaveBeenCalledOnce()
})

test('stationary sorted faces retain composed world matrices until an instance moves', () => {
  const { model, sync } = fixture(4, 2)
  sync.scene.matrixAutoUpdate = false // ViewportRenderer keeps a fixed world origin
  sync.setRenderStyle('xray')
  sync.sync(model, new Set())
  const mesh = fronts(sync, 'copy1')[0]
  // Query independently of the WebGL render loop to exercise initial transforms.
  expect(new THREE.Box3().setFromObject(sync.instanceGroup).max.x).toBe(107)
  const first = mesh.matrixWorld.clone()
  expect(first.elements[12]).toBe(100)
  expect(mesh.children[0].matrixWorld.equals(first)).toBe(true)
  sync.scene.updateMatrixWorld()
  const compose = vi.spyOn(mesh.matrixWorld, 'multiplyMatrices')
  sync.scene.updateMatrixWorld()
  expect(compose).not.toHaveBeenCalled()

  const copy1 = { ...model.componentInstances.copy1, transform: new THREE.Matrix4().makeTranslation(200, 5, 1).toArray() }
  sync.sync({ ...model, componentInstances: { ...model.componentInstances, copy1 } }, new Set())
  expect(new THREE.Box3().setFromObject(sync.instanceGroup).max.x).toBe(207)
  sync.scene.updateMatrixWorld()
  const moved = fronts(sync, 'copy1')[0]
  expect(moved).toBe(mesh)
  expect(moved.matrixWorld.toArray()).toEqual(copy1.transform)
  expect(moved.children[0].matrixWorld.toArray()).toEqual(copy1.transform)
  expect(moved.geometry).toBe(mesh.geometry)
  sync.dispose()
})

test('editing a nested definition refreshes dependent groups and retains unrelated components', () => {
  const { model, geometry, sync } = fixture(4, 2)
  const child = { ...model.componentInstances.copy0, id: 'child' }
  model.componentDefinitions.other = { ...model.componentDefinitions.part, id: 'other' }
  model.componentDefinitions.assembly = {
    id: 'assembly', name: 'Assembly', description: '', isGroup: false,
    geometry: { faces: {}, edges: {}, vertices: {}, instances: { child } },
  }
  model.componentInstances.copy0.definitionId = 'assembly'
  model.componentInstances.copy1.definitionId = 'other'
  sync.sync(model, new Set())
  const unrelated = fronts(sync, 'copy1')[0]
  const nested = fronts(sync, 'child')[0]
  const part = { ...model.componentDefinitions.part, name: 'Renamed' }
  const renamed = { ...model, componentDefinitions: { ...model.componentDefinitions, part } }
  sync.sync(renamed, new Set())
  expect(fronts(sync, 'child')[0]).toBe(nested)
  const changed = { ...part, geometry: { ...geometry, faces: { face0: geometry.faces.face0 } } }
  sync.sync({ ...renamed, componentDefinitions: { ...renamed.componentDefinitions, part: changed } }, new Set())
  expect(fronts(sync, 'child')[0].geometry.index!.count).toBe(3)
  expect(fronts(sync, 'copy1')[0]).toBe(unrelated)
  expect(unrelated.geometry.index!.count).toBe(12)
  sync.dispose()
})

test.each(['shaded', 'xray'] as const)('%s nested selection only patches changed faces, children and edge overlays', style => {
  const { model, sync } = fixture(4, 2)
  const parent = { ...model.componentInstances.copy0, id: 'parent', definitionId: 'parentDef' }
  model.componentDefinitions.parentDef = {
    id: 'parentDef', name: 'Assembly', description: '', isGroup: false,
    geometry: { vertices: {}, faces: {}, edges: {}, instances: model.componentInstances },
  }
  model.componentInstances = { parent }
  sync.setRenderStyle(style)
  sync.setEditingPath(['parent', 'copy0'])
  sync.sync(model, new Set(['edge0']))
  const ghost = fronts(sync, 'copy1')[0]
  const active = fronts(sync)[0]
  const base = active.material
  const lines = visibleLines(sync).find(obj => obj.name === 'instance_edges_selected')!
  const disposed = vi.fn()
  lines.geometry.addEventListener('dispose', disposed)
  sync.updateSelection(new Set(['edge0', 'face0']), model)
  expect(fronts(sync, 'copy1')[0]).toBe(ghost)
  expect(fronts(sync)[0]).toBe(active)
  expect(active.material).not.toBe(base)
  expect(disposed).not.toHaveBeenCalled()
  sync.sync(model, new Set())
  expect(active.material).toBe(base)
  expect(disposed).toHaveBeenCalledOnce()
  sync.setEditingPath(['parent'])
  sync.sync(model, new Set())
  const child = fronts(sync)[0]
  const childBase = child.material
  sync.updateSelection(new Set(['copy0']), model)
  expect(child.material).not.toBe(childBase)
  sync.updateSelection(new Set(), model)
  expect(child.material).toBe(childBase)
  sync.dispose()
})

test('color changes reuse buffers, UV changes invalidate, and translucent materials remain depth-sortable', () => {
  const { model, sync } = fixture()
  sync.sync(model, new Set())
  const before = fronts(sync)[0]
  const painted = updateMaterial(model, 'color-red', { color: '#fff000' })
  sync.sync(painted, new Set())
  const after = fronts(sync)[0]
  expect(after.geometry).toBe(before.geometry)
  expect(after.material).not.toBe(before.material)
  const uv = updateMaterial(painted, 'color-red', { textureScaleU: 2, textureScaleV: 4 })
  sync.sync(uv, new Set())
  const retextured = fronts(sync)[0].geometry
  expect(retextured).not.toBe(before.geometry)
  expect(retextured.getAttribute('uv').getX(1)).toBeCloseTo(-0.5)
  expect(retextured.getAttribute('uv').getY(2)).toBeCloseTo(-0.5)
  const glass = updateMaterial(uv, 'color-red', { opacity: 0.5 })
  sync.sync(glass, new Set())
  expect(fronts(sync)).toHaveLength(4)
  expect(fronts(sync).every(obj => (obj.material as THREE.Material).transparent)).toBe(true)
  sync.sync(model, new Set())
  const restored = fronts(sync)[0].geometry
  sync.setRenderStyle('xray')
  expect(fronts(sync)).toHaveLength(4)
  const dispose = vi.fn()
  fronts(sync)[0].geometry.addEventListener('dispose', dispose)
  sync.setRenderStyle('colorbytag')
  expect(dispose).toHaveBeenCalledOnce()
  expect(fronts(sync)[0].geometry).toBe(restored)
  sync.setRenderStyle('wireframe')
  sync.updateSelection(new Set(['copy0']), model)
  expect(fronts(sync)).toHaveLength(0)
  expect(visibleLines(sync)).toHaveLength(1)
  sync.dispose()
})

test('nested copies respect face and edge layers, ghost styling and the global edges switch', () => {
  const { model, geometry, sync } = fixture()
  model.layers.extra = { ...model.layers[model.activeLayerId], id: 'extra', name: 'Extra', visible: false }
  geometry.faces.face0.layerId = 'extra'
  geometry.edges.edge0.layerId = 'extra'
  geometry.faces.face1.hidden = true
  geometry.edges.edge1.soft = true
  const outer = model.componentInstances.copy0
  const child = { ...outer, id: 'child', transform: new THREE.Matrix4().makeTranslation(3, 2, 1).toArray() }
  model.componentDefinitions.outer = {
    id: 'outer', name: 'Outer', description: '', isGroup: false,
    geometry: { vertices: {}, edges: {}, faces: {}, instances: { child } },
  }
  outer.definitionId = 'outer'
  outer.transform = new THREE.Matrix4().makeTranslation(10, 0, 0).toArray()
  sync.sync(model, new Set())
  expect(fronts(sync, 'child')[0].geometry.index!.count).toBe(6)
  expect(visibleLines(sync)[0].geometry.getAttribute('position').count).toBe(4)
  const camera = new CameraController(new THREE.PerspectiveCamera(), new EventTarget() as HTMLCanvasElement, sync.scene)
  expect(camera.computeSceneBounds()!.min.toArray()).toEqual([17,2,1])
  const visible = updateLayer(model, 'extra', { visible: true })
  sync.sync(visible, new Set())
  expect(fronts(sync, 'child')[0].geometry.index!.count).toBe(9)
  expect(visibleLines(sync)[0].geometry.getAttribute('position').count).toBe(6)
  sync.setHiddenGeometry(true)
  const ghost = fronts(sync, 'child').find(mesh => mesh.userData.face.id === 'face1')!
  const dimmed = ghost.material as THREE.Material
  expect(dimmed.transparent).toBe(true)
  sync.updateSelection(new Set(['copy0']), visible)
  expect(ghost.material).not.toBe(dimmed)
  sync.updateSelection(new Set(), visible)
  expect(ghost.material).toBe(dimmed)
  sync.setEdgesVisible(false)
  expect(visibleLines(sync)).toHaveLength(0)
  sync.setEditingPath(['copy0', 'child'])
  sync.sync(visible, new Set(['face3', 'edge2']))
  expect(visibleLines(sync)).toHaveLength(0)
  expect(fronts(sync, 'child').some(mesh => mesh.geometry.groups.length === 2)).toBe(true)
  sync.setEdgesVisible(true)
  expect(visibleLines(sync)).toHaveLength(3)
  camera.dispose()
  sync.dispose()
})

test('merged triangulation retains a cutout and per-face smooth normals at shared vertices', () => {
  const outer = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,0,10], [0,0,10]]).model
  const island = commitLoop(outer, [[2,0,2], [4,0,2], [4,0,4], [2,0,4]]).model
  const host = Object.values(island.faces).find(face => face.holes?.length)!
  const inner = Object.values(island.faces).find(face => face !== host)!
  const [batch] = buildFaceBatches(island, [host, inner], island.materials, new Map([[`${host.id}|${host.holes![0][0]}`, [1,0,0]]]))
  expect(batch.ranges.map(range => range.count)).toEqual([24, 6])
  const positions = batch.geometry.getAttribute('position')
  const indices = batch.geometry.index!
  const vertex = (i: number) => new THREE.Vector3().fromBufferAttribute(positions, indices.getX(i))
  let area = 0
  for (let i = 0; i < batch.ranges[0].count; i += 3) {
    area += new THREE.Triangle(vertex(i), vertex(i + 1), vertex(i + 2)).getArea()
  }
  expect(area).toBeCloseTo(96)
  expect(batch.geometry.getAttribute('normal').getX(4)).toBe(1)
  expect(batch.geometry.getAttribute('normal').getX(8)).toBe(0)
  batch.geometry.dispose()
})

test('large root edits and deletions rebuild only affected material pages', () => {
  const { model, geometry, sync } = fixture(700, 0)
  const root = { ...model, ...geometry }
  sync.sync(root, new Set())
  expect(sync.faceGroup.children.length).toBeLessThan(10)
  const first = sync.getFaceMeshById('face0')!
  const last = sync.getFaceMeshById('face699')!
  const lastGeometry = last.geometry
  const original = first.geometry
  const disposeBase = vi.fn()
  original.addEventListener('dispose', disposeBase)
  const selected = new Set(['face1', 'face3'])
  sync.updateSelection(selected, root)
  expect(first.geometry.groups[1].count).toBe(6)
  const disposeSelection = vi.fn()
  first.geometry.addEventListener('dispose', disposeSelection)
  const moved = moveVertices(root, new Map([['face0-0', [-1,0,0]]]))
  sync.sync(moved, selected)
  expect(first.geometry.getAttribute('position').getX(0)).toBe(-1)
  expect(first.geometry.groups[1].count).toBe(6)
  expect(disposeBase).toHaveBeenCalledOnce()
  expect(disposeSelection).toHaveBeenCalledOnce()
  const fewer = { ...moved, faces: { ...moved.faces } }
  delete fewer.faces.face0
  sync.sync(fewer, new Set())
  expect(sync.getFaceMeshById('face0')).toBeUndefined()
  expect(sync.getFaceMeshById('face699')!.geometry).toBe(lastGeometry)
  expect(sync.faceGroup.children.reduce((sum, obj) => sum + (obj as THREE.Mesh).geometry.index!.count, 0)).toBe(699 * 3)
  sync.dispose()
})

test('large root pages follow layer and material edits, transparency and context transitions', () => {
  const { model, geometry, sync } = fixture(100)
  const root = { ...model, ...geometry }
  sync.sync(root, new Set())
  expect(sync.faceGroup.children).toHaveLength(1)
  const tagged = {
    ...root,
    layers: { ...root.layers, extra: { ...root.layers[root.activeLayerId], id: 'extra', color: '#006600' } },
    faces: {
      ...root.faces,
      face0: { ...root.faces.face0, materialId: 'color-blue' },
      face1: { ...root.faces.face1, layerId: 'extra' },
    },
  }
  sync.sync(tagged, new Set())
  expect(sync.faceGroup.children).toHaveLength(3)
  sync.setRenderStyle('colorbytag')
  const tag = sync.getFaceMeshById('face1')!
  expect((tag.material as THREE.MeshLambertMaterial).color.getHexString()).toBe('006600')
  const hidden = updateLayer(tagged, 'extra', { visible: false })
  sync.sync(hidden, new Set())
  expect(sync.getFaceMeshById('face1')).toBeUndefined()
  sync.setRenderStyle('shaded')
  const glass = updateMaterial(tagged, 'color-red', { opacity: 0.4 })
  sync.sync(glass, new Set())
  expect(sync.faceGroup.children).toHaveLength(100)
  sync.sync(root, new Set())
  expect(sync.faceGroup.children).toHaveLength(1)
  sync.setRenderStyle('xray')
  expect(sync.faceGroup.children).toHaveLength(100)
  sync.setRenderStyle('shaded')
  sync.setEditingPath(['copy0'])
  sync.sync(root, new Set(['face0']))
  expect(sync.faceGroup.children).toHaveLength(100)
  expect((sync.getFaceMeshById('face0')!.material as THREE.Material).transparent).toBe(true)
  sync.setEditingPath([])
  sync.sync(root, new Set())
  expect(sync.faceGroup.children).toHaveLength(1)
  sync.dispose()
})

test('adding and removing a face at a page boundary keeps existing buffers and selection alive', () => {
  const { model, geometry, sync } = fixture(257, 0)
  const full = { ...model, ...geometry }
  const firstPage = { ...full, faces: { ...full.faces } }
  delete firstPage.faces.face256
  const selection = new Set(['face0'])
  sync.sync(firstPage, selection)
  const first = sync.getFaceMeshById('face0')!.geometry
  expect(first.groups[1].count).toBe(3)
  sync.sync(full, selection)
  expect(sync.getFaceMeshById('face0')!.geometry).toBe(first)
  const dispose = vi.fn()
  sync.getFaceMeshById('face256')!.geometry.addEventListener('dispose', dispose)
  sync.sync(firstPage, selection)
  expect(dispose).toHaveBeenCalledOnce()
  expect(sync.getFaceMeshById('face0')!.geometry).toBe(first)
  expect(sync.getFaceMeshById('face256')).toBeUndefined()
  sync.dispose()
})

test('six dense copies share ghost pages, retain all triangles, and keep selection and section cuts local', () => {
  const { model, sync } = fixture(5000, 6)
  const [cut] = addSectionPlane(model, [7,0,0], [1,0,0])
  sync.setEditingPath(['copy0'])
  sync.sync(cut, new Set(['face2222']))
  const first = fronts(sync, 'copy1')
  expect(first.length).toBeLessThanOrEqual(40)
  expect(first.reduce((total, mesh) => total + mesh.geometry.index!.count, 0)).toBe(15000)
  expect(fronts(sync, 'copy5')[0].geometry).toBe(first[0].geometry)
  const ghost = first[0].material as THREE.Material
  expect(ghost.transparent && ghost.depthTest && !ghost.depthWrite).toBe(true)
  expect(ghost.clippingPlanes).toHaveLength(1)
  expect(fronts(sync)[0].geometry.groups[1].count).toBe(3)
  const dispose = vi.fn()
  first[0].geometry.addEventListener('dispose', dispose)
  sync.setRenderStyle('xray')
  const active = fronts(sync)
  expect(active.length).toBe(first.length)
  expect(active.filter(mesh => mesh.geometry.groups.length)).toHaveLength(1)
  const highlighted = active.find(mesh => mesh.geometry.groups.length)!
  expect(highlighted.geometry.groups[1].count).toBe(3)
  expect((highlighted.material as THREE.Material[])[1].clippingPlanes).toHaveLength(1)
  expect(fronts(sync, 'copy5').every(mesh => !mesh.geometry.groups.length)).toBe(true)
  sync.setSectionCutsEnabled(false)
  expect(ghost.clippingPlanes).toHaveLength(0)
  sync.updateSelection(new Set(), cut)
  expect(fronts(sync)[0].geometry).toBe(first[0].geometry)
  sync.setEditingPath([])
  sync.sync(cut, new Set())
  sync.setRenderStyle('shaded')
  expect(fronts(sync)).toHaveLength(1)
  expect(dispose).toHaveBeenCalledOnce()
  sync.dispose()
})

test('crossing the expanded copy budget invalidates sorted buffers in both directions', () => {
  const { model, sync } = fixture(600, 4)
  const small = { ...model, componentInstances: { copy0: model.componentInstances.copy0, copy1: model.componentInstances.copy1 } }
  sync.setRenderStyle('xray')
  sync.sync(small, new Set())
  expect(fronts(sync)).toHaveLength(600)
  const release = vi.fn()
  fronts(sync)[0].geometry.addEventListener('dispose', release)
  sync.sync(model, new Set())
  expect(fronts(sync)).toHaveLength(5)
  expect(release).toHaveBeenCalledOnce()
  fronts(sync)[0].geometry.addEventListener('dispose', release)
  sync.sync(small, new Set())
  expect(fronts(sync)).toHaveLength(600)
  expect(release).toHaveBeenCalledTimes(2)
  sync.dispose()
})

test('dense root overrides isolate hidden faces and restore the original material pages', () => {
  const { model, geometry, sync } = fixture(2300)
  geometry.faces.face1.materialId = 'color-blue'
  geometry.faces.face2.hidden = true
  const root = { ...model, ...geometry }
  sync.setRenderStyle('xray')
  sync.sync(root, new Set(['face1']))
  expect(sync.faceGroup.children.length).toBeLessThan(20)
  const highlight = sync.getFaceMeshById('face1')!
  expect(highlight.geometry.groups[1].count).toBe(3)
  expect(sync.getFaceMeshById('face2')).toBeUndefined()
  sync.setHiddenGeometry(true)
  const hidden = sync.getFaceMeshById('face2')!
  expect(hidden).not.toBe(sync.getFaceMeshById('face1'))
  expect((hidden.material as THREE.Material).opacity).toBe(0.25)
  sync.updateSelection(new Set(), root)
  sync.setRenderStyle('shaded')
  expect((sync.getFaceMeshById('face1')!.material as THREE.MeshLambertMaterial).color.getHexString()).toBe('2244cc')
  sync.setEditingPath(['copy0'])
  sync.sync(root, new Set())
  expect(sync.faceGroup.children.length).toBeLessThan(20)
  expect((sync.getFaceMeshById('face0')!.material as THREE.Material).opacity).toBe(0.25)
  sync.dispose()
})

test('transparent pages cluster shuffled geometry and split opposite orientations', () => {
  const { geometry, sync } = fixture(512, 0)
  const shuffled = Array.from({ length: 512 }, (_, i) => geometry.faces['face' + ((i * 137) % 512)])
  for (const face of shuffled) if (geometry.vertices[face.vertices[0]].x % 4) face.normal = [0,0,-1]
  const pages = transparentPages(geometry, shuffled)
  expect(pages).toHaveLength(4)
  expect(new Set(pages.flat()).size).toBe(512)
  for (const page of pages) {
    expect(page.every(face => face.normal[2] === page[0].normal[2])).toBe(true)
    const x = page.map(face => geometry.vertices[face.vertices[0]].x)
    expect(Math.max(...x) - Math.min(...x)).toBeLessThan(512)
  }
  sync.dispose()
})

test('revealing many hidden faces uses ghost pages independently of the visible material', () => {
  const { model, geometry, sync } = fixture(2100)
  for (const face of Object.values(geometry.faces)) face.hidden = face.id !== 'face0'
  const both = { ...model, ...geometry }
  sync.sync(both, new Set())
  expect(fronts(sync)).toHaveLength(1)
  const active = sync.getFaceMeshById('face0')!
  sync.setHiddenGeometry(true)
  expect(sync.faceGroup.children.length).toBeLessThan(20)
  expect(fronts(sync).length).toBeLessThan(20)
  expect(sync.getFaceMeshById('face0')).toBe(active)
  expect((active.material as THREE.Material).transparent).toBe(false)
  expect((sync.getFaceMeshById('face1')!.material as THREE.Material).transparent).toBe(true)
  sync.setHiddenGeometry(false)
  expect(sync.faceGroup.children).toHaveLength(1)
  expect(fronts(sync)).toHaveLength(1)
  sync.dispose()
})
