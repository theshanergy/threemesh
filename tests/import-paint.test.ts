import * as THREE from 'three'
import { expect, test, vi } from 'vitest'
import { createEmptyModel, reverseFace } from '@/core/GeometryModel'
import { serializeModel, deserializeModel, validateStoredModel } from '@/core/fileFormat'
import { importMeshSync, packMesh } from '@/core/meshImport'
import { buildExportGroup } from '@/core/modelMeshes'
import { SceneSync } from '@/renderer/SceneSync'

const url = 'data:image/png;base64,AA=='

function imported(transparent = false) {
  const tex = new THREE.Texture()
  tex.flipY = false
  tex.repeat.set(1.5, 0.5)
  tex.offset.set(0.1, 0.25)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 2,0,0, 0,2,0], 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0,0, 1,0, 0,1], 2))
  const source = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
    side: THREE.DoubleSide, map: tex, transparent, alphaTest: transparent ? 0 : .32,
  }))
  source.scale.x = -1
  const model = createEmptyModel()
  const packed = packMesh(source, true, new Map([[tex.source, url]]))
  const result = importMeshSync(packed, model.activeLayerId)
  const material = result.materials[0]
  model.materials[material.id] = material
  Object.assign(model, { vertices: result.geometry.vertices, edges: result.geometry.edges, faces: result.geometry.faces })
  return model
}

test('UV transforms, flipped image origin and mirrored winding survive save, reverse and export', () => {
  const model = imported()
  expect(deserializeModel(serializeModel(model, 'Material')).model).toEqual(JSON.parse(JSON.stringify(model)))
  const face = Object.values(model.faces)[0]
  expect(model.materials[face.materialId!]).toMatchObject({ alphaCutoff: .32, doubleSided: true, textureUrl: url })
  const uv = [.1,.75, .1,.25, 1.6,.75]
  face.uvs!.forEach((value, i) => expect(value).toBeCloseTo(uv[i]))
  const reversed = reverseFace(model, face.id)
  const mesh = buildExportGroup(reversed, undefined, 'gltf').children[0] as THREE.Mesh
  const output = mesh.geometry.getAttribute('uv')
  expect(output.getX(0)).toBeCloseTo(1.6)
  expect(output.getY(2)).toBeCloseTo(.75)
  expect(reverseFace(reversed, face.id)).toEqual(model)
  face.uvs![2] = Number.NaN
  expect(() => validateStoredModel(model)).toThrow(/texture coordinates/)
})

test.each([false, true])('mapped foliage uses one color pass without a solid back, blend=%s', blend => {
  vi.stubGlobal('Image', class {})
  const sync = new SceneSync(new THREE.Scene())
  try {
    const model = imported(blend)
    sync.sync(model, new Set())
    const front = sync.getFaceMeshById(Object.keys(model.faces)[0])!
    const back = front.children[0] as THREE.Mesh
    expect(front.material).toMatchObject({ side: THREE.DoubleSide, alphaTest: blend ? 0 : .32, alphaHash: blend })
    expect(back.material).toMatchObject({ visible: false })
  } finally {
    sync.dispose()
    vi.unstubAllGlobals()
  }
})
