import * as THREE from 'three'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { insertInstance } from '@/core/EditContext'
import { createEmptyModel } from '@/core/GeometryModel'
import { importForeignFile, importObjectAsComponent } from '@/core/fileIO'
import { buildExportGroup } from '@/core/modelMeshes'
import { useSceneStore } from '@/store/sceneStore'
import { useDialogStore } from '@/store/dialogStore'

const scene = useSceneStore.getState

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => useSceneStore.persist.onFinishHydration(() => resolve()))
  }
})

beforeEach(() => scene().resetModel())

function meshes(group: THREE.Group) {
  const list: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>[] = []
  group.traverse(obj => { if (obj instanceof THREE.Mesh) list.push(obj) })
  return list
}

function signedAreas(group: THREE.Group) {
  const totals: number[] = []
  for (const mesh of meshes(group)) {
    const pos = mesh.geometry.getAttribute('position')
    const index = mesh.geometry.getIndex()!
    const point = (i: number) => new THREE.Vector3().fromBufferAttribute(pos, index.getX(i)).applyMatrix4(mesh.matrixWorld)
    let area = 0
    for (let i = 0; i < index.count; i += 3) {
      const origin = point(i)
      area += 0.5 * point(i + 1).sub(origin).cross(point(i + 2).sub(origin)).z
    }
    totals.push(area)
  }
  return totals
}

test.each([true, false])('mirrored import corrects winding for indexed=%j', indexed => {
  const quad = new THREE.PlaneGeometry(2, 3)
  const mesh = new THREE.Mesh(indexed ? quad : quad.toNonIndexed())
  mesh.scale.x = -2
  const id = importObjectAsComponent(mesh, 'mirror')
  const { model } = scene()
  const geo = model.componentDefinitions[model.componentInstances[id].definitionId].geometry
  expect(Object.keys(geo.vertices)).toHaveLength(4)
  expect(Object.keys(geo.edges)).toHaveLength(5)
  for (const face of Object.values(geo.faces)) expect(face.normal[2]).toBeCloseTo(1)
  expect(signedAreas(buildExportGroup(model))).toEqual([12])
})

test('linked copies reuse one buffer in GLB, while only mirrored flat exports reverse winding', () => {
  const id = importObjectAsComponent(new THREE.Mesh(new THREE.PlaneGeometry(10, 5)), 'part')
  const instance = scene().model.componentInstances[id]
  const transformed = insertInstance(scene().model, [], {
    ...instance, id: 'other', transform: new THREE.Matrix4().makeScale(-1,1,1).setPosition(20,0,0).toArray(),
  })
  const glb = buildExportGroup(transformed, undefined, 'gltf')
  const [first, second] = meshes(glb)
  expect(first.geometry).toBe(second.geometry)
  expect(first.material).toBe(second.material)
  const box = new THREE.Box3().setFromObject(glb)
  expect(box.min.x).toBeCloseTo(-5 * 0.0254)
  expect(box.max.x).toBeCloseTo(25 * 0.0254)
  const flat = buildExportGroup(transformed)
  const [a, b] = meshes(flat)
  expect(a.geometry).not.toBe(b.geometry)
  expect(signedAreas(flat)).toEqual([50, 50])
})

test('exports preserve a cutout, applied paint and tag visibility', () => {
  const outer = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,10,0], [0,10,0]]).model
  const model = commitLoop(outer, [[2,2,0], [4,2,0], [4,4,0], [2,4,0]]).model
  for (const face of Object.values(model.faces)) {
    face.hidden = !face.holes
    face.materialId = 'color-red'
  }
  const group = buildExportGroup(model)
  expect(signedAreas(group).map(Math.abs)).toEqual([96])
  expect(meshes(group)[0].material.color.getHexString()).toBe('cc2200')
  model.layers[model.activeLayerId].visible = false
  expect(meshes(buildExportGroup(model))).toHaveLength(0)
})

test('an import goes into the open component and can be undone there', () => {
  const root = importObjectAsComponent(new THREE.Mesh(new THREE.PlaneGeometry(2, 3)), 'outer')
  const before = scene().model
  scene().openEditContext(root)
  const child = importObjectAsComponent(new THREE.Mesh(new THREE.PlaneGeometry(2, 3)), 'inner')
  const { model } = scene()
  const geo = model.componentDefinitions[model.componentInstances[root].definitionId].geometry
  expect(geo.instances?.[child]).toBeDefined()
  expect(model.componentInstances[child]).toBeUndefined()
  expect(scene().selection.ids).toEqual([child])
  expect(meshes(buildExportGroup(model))).toHaveLength(2)
  scene().undo()
  expect(scene().model).toBe(before)
  expect(scene().editingPath).toEqual([root])
})

test('a pending foreign load cannot add geometry to a new document', async () => {
  const file = new File(['v 0 0 0\nv 2 0 0\nv 0 1 0\nf 1 2 3\n'], 'triangle.obj')
  const pending = importForeignFile(file)
  scene().resetModel()
  const blank = scene()
  await pending
  expect(scene()).toBe(blank)
  const end = useDialogStore.getState().toasts
  expect(end[end.length - 1].message).toMatch(/changed/)
})

test('unreadable embedded paint aborts the GLB export before download', async () => {
  const model = commitLoop(createEmptyModel(), [[0,0,0],[1,0,0],[0,1,0]]).model
  Object.values(model.faces)[0].materialId = 'color-red'
  model.materials['color-red'].textureUrl = 'data:image/png;base64,broken'
  vi.stubGlobal('Image', class {
    onerror!: () => void
    set src(_value: string) { this.onerror() }
  })
  try {
    const ctx = { cache: new Map<string, THREE.Texture>(), pending: [] as Promise<void>[] }
    buildExportGroup(model, ctx, 'gltf')
    await expect(Promise.all(ctx.pending)).rejects.toThrow(/decoded/)
  } finally {
    vi.unstubAllGlobals()
  }
})

function binaryGltf(document: object) {
  const json = JSON.stringify(document)
  const chunk = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4))
  const data = new ArrayBuffer(chunk.length + 20)
  new Uint32Array(data, 0, 5).set([0x46546c67, 2, data.byteLength, chunk.length, 0x4e4f534a])
  new Uint8Array(data, 20).set(chunk)
  return data
}

test('both glTF containers reject external buffers and images before loader creation', async () => {
  const { inspectGltf } = await import('@/core/meshLoaders')
  for (const uri of ['texture.png', 'https://invalid.example/foo.bin', 'blob:null/test', 'file:///data.bin']) {
    for (const key of ['buffers', 'images']) {
      const doc = { [key]: [{ uri }] }
      expect(() => inspectGltf(JSON.stringify(doc))).toThrow(/External/)
      expect(() => inspectGltf(binaryGltf(doc))).toThrow(/External/)
    }
  }
  expect(() => inspectGltf(new ArrayBuffer(0))).toThrow(/binary/)
  const embedded = binaryGltf({
    buffers: [{ byteLength: 8 }], images: [{ uri: 'data:image/png;base64,AA==' }],
    extensionsUsed: ['KHR_draco_mesh_compression'],
  })
  expect(inspectGltf(embedded)).toEqual(new Set(['KHR_draco_mesh_compression']))
  new DataView(embedded).setUint32(12, 0xffffffff, true)
  expect(() => inspectGltf(embedded)).toThrow(/Truncated/)
})
