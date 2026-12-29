import { expect, test } from 'vitest'
import { commitChain, commitLoop } from '@/core/CommitGeometry'
import { createEmptyModel, removeFace } from '@/core/GeometryModel'
import { getFaceArea } from '@/core/FaceGeometry'
import type { Vec3 } from '@/types'

const square = (x = 0, z = 0): Vec3[] => [[x,0,z], [x+10,0,z], [x+10,0,z+10], [x,0,z+10]]

test.each([31, 32, 64, 256])('a %i-segment planar freehand loop fills once in either winding', n => {
  const ring = Array.from({ length: n }, (_, i): Vec3 => {
    const angle = i * 2 * Math.PI / n
    const x = 20 * Math.cos(angle), y = 20 * Math.sin(angle)
    return [x, y, x + y + 4]
  })
  for (const points of [ring, [...ring].reverse()]) {
    const initial = commitChain(createEmptyModel(), points)
    expect(Object.keys(initial.model.faces)).toHaveLength(0)
    const closed = commitChain(initial.model, [points[n - 1], points[0]])
    const faces = Object.values(closed.model.faces)
    expect(faces).toHaveLength(1)
    expect(faces[0].vertices).toHaveLength(n)
    expect(getFaceArea(closed.model, faces[0])).toBeCloseTo(n * 200 * Math.sin(2 * Math.PI / n) * Math.sqrt(3))
  }
})

test('drawing a grid produces individual regions without overlapping covering cycles', () => {
  let model = createEmptyModel()
  for (let x = 0; x < 6; x++) {
    for (let z = 0; z < 6; z++) {
      const result = commitLoop(model, square(10 * x, 10 * z))
      expect(result.newFaceIds).toEqual([result.loopFaceId])
      model = result.model
    }
  }
  expect(Object.keys(model.faces)).toHaveLength(36)
  expect(Object.values(model.faces).every(f => getFaceArea(model, f) === 100)).toBe(true)
  expect(commitLoop(model, [[0,0,0], [60,0,0], [60,0,60], [0,0,60]]).model).toBe(model)
})

test('one segment can close adjacent regions on different planes', () => {
  const a: Vec3 = [0,0,0], b: Vec3 = [10,0,0]
  const flat = commitChain(createEmptyModel(), [a, [4,0,5], b]).model
  const vertical = commitChain(flat, [a, [3,7,0], b]).model
  const model = commitChain(vertical, [a, b]).model
  expect(Object.values(model.faces).map(f => getFaceArea(model, f)).sort()).toEqual([25,35])
})

test('loose interior edges and split straight runs do not prevent a concave closure', () => {
  const points: Vec3[] = [[0,0,0],[10,0,0],[10,0,4],[4,0,4],[4,0,10],[0,0,10],[0,0,5],[0,0,2]]
  const loose = commitChain(createEmptyModel(), [[4,0,4], [2,0,3]]).model
  const closed = commitChain(loose, [...points.slice(6), ...points.slice(0,6), points[6]])
  const faces = Object.values(closed.model.faces)
  expect(faces).toHaveLength(1)
  expect(faces[0].vertices).toHaveLength(points.length)
  expect(getFaceArea(closed.model, faces[0])).toBeCloseTo(64)
})

test('redraw restores erased faces, preserves subdivisions and avoids duplicate long edges', () => {
  const shape = commitLoop(createEmptyModel(), square())
  const erased = removeFace(shape.model, shape.loopFaceId!)
  const restored = commitLoop(erased, square())
  expect(restored.loopFaceId).toBeTruthy()
  const chord: Vec3[] = [[0,0,5], [5,0,3], [10,0,5]]
  const split = commitChain(restored.model, chord).model
  expect(Object.values(split.faces).map(f => getFaceArea(split, f)).sort()).toEqual([40,60])
  const redrawn = commitLoop(split, square())
  expect(redrawn.model).toBe(split)
  expect(redrawn.loopFaceId).toBeNull()
  expect(redrawn.edgeIds).toHaveLength(6)
  expect(commitChain(split, chord).changed).toBe(false)
})

test('non-planar and zero-area perimeters stay as edges', () => {
  const bent = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,1,10], [0,0,10]])
  expect(bent.loopFaceId).toBeNull()
  const flat = commitLoop(createEmptyModel(), [[0,0,0], [2,0,0], [3,0,0]])
  expect(flat.loopFaceId).toBeNull()
})

test('a redrawn island refills the same opening without removing its host hole', () => {
  const host = commitLoop(createEmptyModel(), square())
  const points: Vec3[] = [[2,0,2], [4,0,2], [4,0,4], [2,0,4]]
  const island = commitLoop(host.model, points)
  const restored = commitLoop(removeFace(island.model, island.loopFaceId!), points)
  expect(restored.loopFaceId).toBeTruthy()
  expect(restored.model.faces[host.loopFaceId!].holes).toHaveLength(1)
  expect(Object.keys(restored.model.faces)).toHaveLength(2)
})
