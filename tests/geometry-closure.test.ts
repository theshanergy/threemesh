import { expect, test } from 'vitest'
import { commitChain, commitLoop } from '@/core/CommitGeometry'
import { addLayer, createEmptyModel, removeFace, reverseFace } from '@/core/GeometryModel'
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

test('detached strokes batch thousands of segments and retain curve flags and tags', () => {
  const [base, layerId] = addLayer(createEmptyModel(), 'Profile')
  const opts = { soft: true, smooth: true, curve: true, layerId }
  const points = Array.from({ length: 2048 }, (_, i): Vec3 => {
    const a = i * Math.PI / 1024
    return [100*Math.sin(a), 2, 100*Math.cos(a)]
  })
  const shape = commitLoop(base, points, opts)
  expect(shape.edgeIds).toHaveLength(points.length)
  expect(shape.newFaceIds).toEqual([shape.loopFaceId])
  expect(shape.model.faces[shape.loopFaceId!].layerId).toBe(layerId)
  expect(shape.model.edges[shape.edgeIds[points.length - 1]]).toMatchObject(opts)
  const chain = commitChain(base, [...points,points[0]], opts)
  expect(Object.keys(chain.model.edges)).toHaveLength(points.length)
  expect(Object.keys(chain.model.faces)).toHaveLength(1)
  expect(chain.vertexIds[points.length]).toBe(chain.vertexIds[0])
})

test('nested islands own their immediate cutouts in every drawing order', () => {
  for (const order of [[0,2,4], [0,4,2], [2,0,4], [2,4,0], [4,0,2], [4,2,0]]) {
    let model = createEmptyModel()
    for (const k of order) {
      const q = 10 - k
      model = commitLoop(model, [[k,0,k],[q,0,k],[q,0,q],[k,0,q]]).model
    }
    expect(Object.values(model.faces).map(f => getFaceArea(model, f)).sort((a,b) => a-b)).toEqual([4,32,64])
  }
})

test('enclosing an erased island transfers the empty opening to its immediate host', () => {
  const outer = commitLoop(createEmptyModel(), square())
  const inner = commitLoop(outer.model, [[4,0,4],[6,0,4],[6,0,6],[4,0,6]])
  const erased = removeFace(inner.model, inner.loopFaceId!)
  const frame = commitLoop(erased, [[2,0,2],[8,0,2],[8,0,8],[2,0,8]])
  expect(getFaceArea(frame.model, frame.model.faces[frame.loopFaceId!])).toBe(32)
  expect(getFaceArea(frame.model, frame.model.faces[outer.loopFaceId!])).toBe(64)
  expect(erased.faces[outer.loopFaceId!].holes?.[0]).toEqual(inner.vertexIds)
})

test('crossing contours stay editable as linework without covering a concavity', () => {
  const star: Vec3[] = [[0,0,0], [10,0,9], [1,0,6], [7,0,0]]
  const crossed = commitLoop(createEmptyModel(), star)
  expect(crossed.loopFaceId).toBeNull()
  expect(crossed.edgeIds).toHaveLength(4)
  const u = commitLoop(createEmptyModel(),
    [[0,0,0],[10,0,0],[10,0,8],[6,0,8],[6,0,3],[4,0,3],[4,0,8],[0,0,8]])
  const across = commitLoop(u.model, [[1,0,4],[8,0,4],[8,0,7],[1,0,7]])
  expect(across.loopFaceId).toBeNull()
  expect(across.newFaceIds).toHaveLength(0)
  expect(across.model.faces[u.loopFaceId!]).toBe(u.model.faces[u.loopFaceId!])
})

test('a bent chord preserves the painted face, its winding and intact cutouts on the correct side', () => {
  const [empty, layerId] = addLayer(createEmptyModel(), 'Profiles')
  const outer = commitLoop(empty, square(), { layerId })
  const inner = commitLoop(outer.model, [[4,0,4], [6,0,4], [6,0,6], [4,0,6]])
  const id = outer.loopFaceId!
  const base = reverseFace(removeFace(inner.model, inner.loopFaceId!), id)
  base.faces[id] = { ...base.faces[id], materialId: 'color-red' }
  const split = commitChain(base, [[0,0,2], [5,0,3], [10,0,2]]).model
  expect(split.faces[id]).toBeUndefined()
  const faces = Object.values(split.faces)
  expect(faces.map(f => getFaceArea(split, f)).sort()).toEqual([25,71])
  expect(faces.find(f => f.holes?.length)?.holes).toEqual(base.faces[id].holes)
  for (const f of faces) {
    expect(f).toMatchObject({ materialId: 'color-red', layerId, reversed: true })
    expect(f.normal[1]).toBeCloseTo(1)
  }
  const crossing = commitChain(base, [[0,0,2], [5,0,5], [10,0,2]]).model
  expect(Object.values(crossing.faces)).toHaveLength(1)
  expect(getFaceArea(crossing, crossing.faces[id])).toBe(96)
})

test('two cuts from the perimeter to an opening produce two notched regions', () => {
  const shape = commitLoop(createEmptyModel(), square())
  const inner = commitLoop(shape.model, [[4,0,4], [6,0,4], [6,0,6], [4,0,6]])
  const empty = removeFace(inner.model, inner.loopFaceId!)
  const first = commitChain(empty, [[0,0,5],[4,0,5]]).model
  expect(first.faces[shape.loopFaceId!].holes).toHaveLength(1)
  const next = commitChain(first, [[6,0,5],[10,0,5]]).model
  expect(Object.values(next.faces).map(f => getFaceArea(next, f))).toEqual([48,48])
  expect(Object.values(next.faces).every(f => !f.holes)).toBe(true)
})
