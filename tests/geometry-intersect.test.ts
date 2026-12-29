import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { getFaceArea } from '@/core/FaceGeometry'
import { appendGeometry, createEmptyModel, removeFace } from '@/core/GeometryModel'
import { intersectFacesWithModel } from '@/core/IntersectFaces'
import { setSpatialIndexingEnabled } from '@/core/SpatialIndex'
import type { SceneModel, Vec3 } from '@/types'

function opening(model: SceneModel, points: Vec3[]) {
  const r = commitLoop(model, points)
  return removeFace(r.model, r.loopFaceId!)
}

function cutSpans(model: SceneModel) {
  return Object.values(model.edges)
    .map(e => [model.vertices[e.v1], model.vertices[e.v2]])
    .filter(([a,b]) => a.y === 0 && b.y === 0 && a.z === 5 && b.z === 5)
    .map(([a,b]) => [Math.min(a.x,b.x), Math.max(a.x,b.x)])
    .sort((a,b) => a[0] - b[0])
}

test('Intersect Faces cuts both sides of an opening without drawing across empty space', () => {
  const shape = commitLoop(createEmptyModel(), [[0,0,0],[10,0,0],[10,0,10],[0,0,10]])
  const base = opening(shape.model, [[4,0,4],[6,0,4],[6,0,6],[4,0,6]])
  const wall = commitLoop(base, [[-1,-3,5],[11,-3,5],[11,3,5],[-1,3,5]])
  for (const selected of [[shape.loopFaceId!], [wall.loopFaceId!], [wall.loopFaceId!, shape.loopFaceId!]]) {
    const { model, segmentCount } = intersectFacesWithModel(wall.model, selected)
    expect(segmentCount).toBe(2)
    expect(cutSpans(model)).toEqual([[0,4],[6,10]])
    expect(Object.values(model.faces).map(f => getFaceArea(model, f)).sort()).toEqual([48,48,72])
    expect(intersectFacesWithModel(model, [wall.loopFaceId!]).model).toBe(model)
  }
})

test('the overlap of two perforated faces is clipped against every cutout in both planes', () => {
  const shape = commitLoop(createEmptyModel(), [[0,0,0],[12,0,0],[12,0,10],[0,0,10]])
  let model = opening(shape.model, [[2,0,4],[4,0,4],[4,0,6],[2,0,6]])
  model = opening(model, [[7,0,4],[7,0,6],[9,0,6],[9,0,4]])
  const wall = commitLoop(model, [[-2,-3,5],[14,-3,5],[14,3,5],[-2,3,5]])
  model = opening(wall.model, [[5,-1,5],[5,1,5],[6,1,5],[6,-1,5]])
  const result = intersectFacesWithModel(model, [shape.loopFaceId!,shape.loopFaceId!])
  expect(result.segmentCount).toBe(4)
  expect(cutSpans(result.model)).toEqual([[0,2],[4,5],[6,7],[9,12]])
})

test('shallow intersecting planes still cut a translated face', () => {
  const x = 1e9
  const shape = commitLoop(createEmptyModel(), [[x,0,0],[x+10,0,0],[x+10,0,10],[x,0,10]])
  const tilted = commitLoop(shape.model,
    [[x-1,-0.0004,0],[x+11,-0.0004,0],[x+11,0.0004,10],[x-1,0.0004,10]])
  const result = intersectFacesWithModel(tilted.model, [shape.loopFaceId!])
  expect(result.segmentCount).toBe(1)
  const parts = Object.values(result.model.faces).filter(f => f.id !== tilted.loopFaceId)
  expect(parts).toHaveLength(2)
  for (const f of parts) expect(getFaceArea(result.model, f)).toBeCloseTo(50)
})

test('indexed and direct overlap scans agree with hundreds of unrelated faces', () => {
  const shape = commitLoop(createEmptyModel(), [[0,0,0],[10,0,0],[10,0,10],[0,0,10]])
  const wall = commitLoop(shape.model, [[-1,-3,5],[11,-3,5],[11,3,5],[-1,3,5]])
  const crowded = appendGeometry(wall.model, add => {
    for (let x = 20; x < 620; x++) {
      add.face([add.vertex([x,0,1]), add.vertex([x,0,5]), add.vertex([x,4,5])])
    }
  })
  try {
    for (const enabled of [true, false]) {
      setSpatialIndexingEnabled(enabled)
      const r = intersectFacesWithModel(crowded, [shape.loopFaceId!])
      expect(r.segmentCount).toBe(1)
      expect(cutSpans(r.model)).toEqual([[0,10]])
    }
  } finally {
    setSpatialIndexingEnabled(true)
  }
})
