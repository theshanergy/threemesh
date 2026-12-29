import { expect, test } from 'vitest'
import * as THREE from 'three'
import { editableMesh, EDITABLE_RECORDS, importMeshSync, MeshBudgetError, packMesh } from '@/core/meshImport'
import { importForeignFile } from '@/core/fileIO'
import { useImportStore } from '@/store/importStore'
import { useSceneStore } from '@/store/sceneStore'

test('the same welded grid is accepted above fifty thousand triangles', () => {
  const packed = packMesh(new THREE.Mesh(new THREE.PlaneGeometry(160, 160, 160, 160)))
  const { geometry, triangles } = importMeshSync(packed, 'layer')
  expect(triangles).toBe(51_200)
  expect(Object.keys(geometry.vertices)).toHaveLength(161 * 161)
  expect(Object.keys(geometry.edges)).toHaveLength(160 * 161 * 2 + 160 * 160)
  const ids = [...Object.keys(geometry.vertices), ...Object.keys(geometry.edges), ...Object.keys(geometry.faces)]
  expect(new Set(ids).size).toBe(ids.length)
})

test('the budget is checked against the expanded and welded data', () => {
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial(), 1)
  mesh.count = 10_000_000
  expect(() => packMesh(mesh)).toThrow(/instance/)
  const packed = { positions: new Float64Array(3), indices: new Uint32Array(3 * (EDITABLE_RECORDS + 1)), materials: [] }
  expect(() => editableMesh(packed, 'test').next()).toThrow(MeshBudgetError)
})

test('instance transforms compose through parents and mirrored placements keep outward normals', () => {
  const material = new THREE.MeshStandardMaterial({ color: '#335577' })
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(2, 2), material, 2)
  mesh.setMatrixAt(0, new THREE.Matrix4())
  mesh.setMatrixAt(1, new THREE.Matrix4().makeScale(-1, 1, 1).setPosition(4, 0, 0))
  const group = new THREE.Group()
  group.add(mesh)
  group.scale.setScalar(2)
  const { geometry, materials, triangles } = importMeshSync(packMesh(group, true), 'parts')
  expect(triangles).toBe(4)
  expect(Math.max(...Object.values(geometry.vertices).map(v => v.x))).toBe(10)
  expect(materials[0].color).toBe('#335577')
  for (const f of Object.values(geometry.faces)) {
    expect(f.normal[2]).toBeCloseTo(1)
    expect(f.materialId).toBe(materials[0].id)
  }
})

test('discard collinear faces and reversed duplicates without keeping stray vertices or erasing tiny triangles', () => {
  const mesh = new THREE.BufferGeometry()
  mesh.setAttribute('position', new THREE.Float32BufferAttribute([
    0,0,0, .0001,0,0, 0,.0001,0, 10,0,0, 20,0,0,
  ], 3))
  mesh.setIndex([0,1,2, 2,1,0, 0,3,4])
  const { geometry, triangles } = importMeshSync(packMesh(new THREE.Mesh(mesh)), 'parts')
  expect(triangles).toBe(1)
  expect(Object.values(geometry.vertices)).toHaveLength(3)
  expect(Object.values(geometry.edges)).toHaveLength(3)
  mesh.setIndex([0,1,77])
  expect(() => packMesh(new THREE.Mesh(mesh))).toThrow(/index/)
  mesh.setIndex([0,1,2])
  mesh.getAttribute('position').setX(0, Number.NaN)
  expect(() => packMesh(new THREE.Mesh(mesh))).toThrow(/non-finite/)
})

test('cancelling an import keeps the original document and its undo history', async () => {
  const file = new File(['v 0 0 0\nv 2 0 0\nv 0 1 0\nf 1 2 3\n'], 'triangle.obj')
  const before = useSceneStore.getState()
  const pending = importForeignFile(file)
  useImportStore.getState().pending!.controller.abort()
  await pending
  expect(useSceneStore.getState().model).toBe(before.model)
  expect(useSceneStore.getState().history).toBe(before.history)
  expect(useImportStore.getState().pending).toBeNull()
})
