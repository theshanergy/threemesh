import * as THREE from 'three'
import { createEmptyModel, moveVertices } from '@/core/GeometryModel'
import { SceneSync } from '@/renderer/SceneSync'

type Measure = (name: string, run: (i: number) => void, samples?: number, iterations?: number) => void

// A regular array of right triangles with shared corners. Deliberately omit
// edges to measure face invalidation separately from root edge uploads.
function triangles(count: number) {
  const model = createEmptyModel()
  for (let i = 0; i < count; i++) {
    const x = i % 100, y = Math.floor(i / 100)
    const vertices = [[x,y], [x+1,y], [x,y+1]].map(([x, y]) => {
      const id = 'v' + x + ',' + y
      model.vertices[id] ??= { id, x, y, z: 0 }
      return id
    })
    const id = 'f' + i
    model.faces[id] = {
      id, vertices, layerId: model.activeLayerId, normal: [0,0,1],
      materialId: null, reversed: false, hidden: false,
    }
  }
  return model
}

export function runRootBench(measure: Measure) {
  const model = triangles(12_000)
  const moved = moveVertices(model, new Map([['v0,0', [-1,0,0]]]))
  const translated = {
    ...model,
    vertices: Object.fromEntries(Object.entries(model.vertices).map(([id, v]) => [id, { ...v, x: v.x + 0.5 }])),
  }
  const empty = new Set<string>()
  measure('cold sync + dispose / 12000 root triangles', () => {
    const sync = new SceneSync(new THREE.Scene())
    sync.sync(model, empty)
    sync.dispose()
  }, 5)

  const scene = new THREE.Scene()
  const sync = new SceneSync(scene)
  sync.sync(model, empty)
  let rootMeshes = 0
  sync.faceGroup.traverse(obj => { if (obj instanceof THREE.Mesh) rootMeshes++ })
  measure('update world matrices / 12000 root triangles', () => scene.updateMatrixWorld(true), 21)
  measure('select face / 12000 root triangles', i => {
    sync.updateSelection(new Set(['f' + i]), model)
  }, 31)
  let atOrigin = true
  measure('sync moved corner / 12000 root triangles', () => {
    sync.sync(atOrigin ? moved : model, empty)
    atOrigin = !atOrigin
  }, 21)
  sync.sync(model, empty)
  atOrigin = true
  measure('sync translation / 12000 root triangles', () => {
    sync.sync(atOrigin ? translated : model, empty)
    atOrigin = !atOrigin
  }, 7)
  sync.dispose()

  // Alternating across the page-size boundary must not rebuild the first
  // 256 faces. Re-run this alongside the large case when tuning page size.
  const full = triangles(257)
  const firstPage = { ...full, faces: { ...full.faces } }
  delete firstPage.faces.f256
  const boundary = new SceneSync(new THREE.Scene())
  boundary.sync(firstPage, empty)
  measure('append and remove 257th root triangle', () => {
    boundary.sync(full, empty)
    boundary.sync(firstPage, empty)
  }, 21)
  boundary.dispose()
  return rootMeshes
}
