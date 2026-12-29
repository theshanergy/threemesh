import { expect, test } from 'vitest'
import {
  addEdge, addFace, createEmptyModel, getOrCreateVertex, getOrCreateVerticesBatch,
} from '@/core/GeometryModel'
import {
  canonicalCycleKey, edgesNearPoint, findFaceIdByCycle, getEdgePairMap,
  getVertexEdgesIndex, getVertexGrid, VertexGrid,
} from '@/core/SpatialIndex'

test('a cycle key is invariant to start and direction, including ties and arbitrary ids', () => {
  for (const ids of [['z', 'a', 'b', 'a', 'a', 'b'], ['b', 'a', 'b', 'a'], ['1', '2', '3']]) {
    const key = canonicalCycleKey(ids)
    for (let i = 0; i < ids.length; i++) {
      const rotated = [...ids.slice(i), ...ids.slice(0, i)]
      expect(canonicalCycleKey(rotated)).toBe(key)
      expect(canonicalCycleKey(rotated.reverse())).toBe(key)
    }
  }
  expect(canonicalCycleKey(['a,b', 'c', 'd'])).not.toBe(canonicalCycleKey(['a', 'b,c', 'd']))
  expect(canonicalCycleKey(['a','b','c','d'])).not.toBe(canonicalCycleKey(['a','b','d','c']))
  const many = Array.from({ length: 10_000 }, (_, i) => String(i))
  expect(canonicalCycleKey(many)).toBe(canonicalCycleKey([...many].reverse()))
})

test('repeated previews from one snapshot keep separate vertex, edge and face indexes', () => {
  const [base, ids] = getOrCreateVerticesBatch(createEmptyModel(), [[0,0,0], [1,0,0], [0,1,0]])
  for (let i = 0; i < 20; i++) {
    expect(getVertexGrid(base.vertices).queryBox(-1,-1,-1,3,3,3)).toHaveLength(3)
    expect(getEdgePairMap(base.edges).size).toBe(0)
    expect(getVertexEdgesIndex(base.edges).size).toBe(0)
    expect(edgesNearPoint(base, [0,0,0], 1e-4)).toEqual([])
    expect(findFaceIdByCycle(base.faces, ids)).toBeNull()
    const [withPoint] = getOrCreateVertex(base, [1,1,0])
    const [withEdge, edge] = addEdge(withPoint, ids[0], ids[1])
    const [preview, face] = addFace(withEdge, ids)
    expect(getVertexGrid(preview.vertices).queryBox(-1,-1,-1,3,3,3)).toHaveLength(4)
    expect(getVertexEdgesIndex(preview.edges).get(ids[0])).toEqual([edge])
    expect(edgesNearPoint(preview, [0,0,0], 1e-4)).toEqual([edge])
    expect(findFaceIdByCycle(preview.faces, ids)).toBe(face)
  }
})

test('large coordinates and sparse wide queries finish with candidates in insertion order', () => {
  const grid = new VertexGrid()
  grid.add('a', 0, 0, 0)
  grid.add('b', 1e30, 0, 0)
  grid.add('c', 12, 12, 10)
  grid.add('d', -400, -400, 0)
  expect(grid.queryBox(-1e30,-1e30,-1e30,1e30,1e30,1e30).map(v => v.id)).toEqual(['a','b','c','d'])
  expect(grid.queryBox(-30,-30,-30,30,30,30).map(v => v.id)).toEqual(['a','c'])
  expect(grid.queryBox(1e30,0,0,1e30,0,0).map(v => v.id)).toEqual(['b'])
  const [m, ids] = getOrCreateVerticesBatch(createEmptyModel(), [[1e30,0,0], [1e30,1,0], [1e30,0,0]])
  expect(ids[2]).toBe(ids[0])
  const [edgeModel, edge] = addEdge(m, ids[0], ids[1])
  expect(edgesNearPoint(edgeModel, [1e30,0,0], 1e-4)).toEqual([edge])
})

test('the edge grid covers the full supported endpoint tolerance across cell boundaries', () => {
  const [m, ids] = getOrCreateVerticesBatch(createEmptyModel(), [[-84.03,0,0], [15.97,0,0]])
  const [model, edge] = addEdge(m, ids[0], ids[1])
  expect(edgesNearPoint(model, [16.01,0,0], 5e-4)).toContain(edge)
})

test('dense survey coordinates refine narrow queries and preserve insertion order across cells', () => {
  for (const offset of [0, 1e6, -1e6]) {
    const grid = new VertexGrid()
    for (let i = 0; i < 500; i++) grid.add(String(i), offset + i * .0018, 0, 0)
    const x = offset + .4
    expect(grid.queryBox(x-.0001,-.0001,-.0001,x+.0001,.0001,.0001).length).toBeLessThan(4)
    grid.add('a', x + .00005, 0, 0)
    grid.add('b', x - .00005, 0, 0)
    const local = grid.queryBox(x-.0001,-.0001,-.0001,x+.0001,.0001,.0001)
    expect(local.slice(-2).map(v => v.id)).toEqual(['a','b'])
    expect(grid.queryBox(offset - .1, -1, -1, offset + 1, 1, 1)).toHaveLength(502)
  }
})
