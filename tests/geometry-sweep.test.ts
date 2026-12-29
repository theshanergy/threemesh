import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { getFaceArea } from '@/core/FaceGeometry'
import {
  appendGeometry, createEmptyModel, getFaceVertexPositions, getFacesForEdge, removeFace, reverseFace,
} from '@/core/GeometryModel'
import { followMe } from '@/core/SweepOperations'
import type { SceneModel, Vec3 } from '@/types'
import { arePointsCoplanar, polygonCentroid, vec3Dot, vec3Sub } from '@/utils/math3d'

function profile() {
  const outer = commitLoop(createEmptyModel(), [[-2,0,-2], [2,0,-2], [2,0,2], [-2,0,2]], { curve: true })
  const inner = commitLoop(outer.model, [[-1,0,-1], [1,0,-1], [1,0,1], [-1,0,1]])
  const model = removeFace(inner.model, inner.loopFaceId!)
  const id = outer.loopFaceId!
  model.faces[id] = { ...model.faces[id], materialId: 'color-blue' }
  return { model, id }
}

function path(base: SceneModel, points: Vec3[], closed = false) {
  const edges: string[] = []
  const model = appendGeometry(base, add => {
    const ids = points.map(p => add.vertex(p))
    for (let i = 1; i < ids.length; i++) edges.push(add.edge(ids[i-1], ids[i]))
    if (closed) edges.push(add.edge(ids[ids.length-1], ids[0]))
  })
  return { model, edges }
}

function checkWatertight(model: SceneModel, pathIds: string[]) {
  for (const edge of Object.values(model.edges)) {
    if (pathIds.includes(edge.id)) continue
    expect(getFacesForEdge(model, edge.id)).toHaveLength(2)
  }
}

test.each([true, false])('swept cutouts continue through both caps, either source winding (%s)', reverse => {
  const source = profile()
  const { model, edges } = path(reverse ? reverseFace(source.model, source.id) : source.model,
    [[0,0,0], [0,8,0]])
  const snapshot = structuredClone(model)
  const r = followMe(model, source.id, edges)
  expect(model).toEqual(snapshot)
  expect(r.newFaceIds).toHaveLength(9)
  const faces = Object.values(r.model.faces)
  expect(faces.every(f => f.materialId === 'color-blue')).toBe(true)
  const caps = faces.filter(f => f.holes?.length)
  expect(caps.map(f => getFaceArea(r.model, f))).toEqual([12,12])
  expect(caps.map(f => f.normal[1])).toEqual([-1,1])
  for (const face of faces.filter(f => !f.holes)) {
    const center = polygonCentroid(getFaceVertexPositions(r.model, face))
    const dot = vec3Dot(face.normal, vec3Sub(center, [0,4,0]))
    expect(dot).toBeCloseTo(getFaceArea(r.model, face) === 16 ? -1 : 2)
  }
  expect(Object.values(r.model.edges).filter(e => e.smooth)).toHaveLength(4)
  checkWatertight(r.model, edges)
})

test('the miter keeps flat walls through a right-angle bend and preserves the section area', () => {
  const source = profile()
  const { model, edges } = path(source.model, [[0,0,0],[0,8,0],[12,8,0]])
  const r = followMe(model, source.id, [...edges].reverse())
  expect(r.newFaceIds).toHaveLength(17)
  for (const face of Object.values(r.model.faces)) {
    expect(arePointsCoplanar(getFaceVertexPositions(r.model, face))).toBe(true)
  }
  expect(Object.values(r.model.faces).reduce((total, f) => total + getFaceArea(r.model, f), 0))
    .toBeCloseTo(2 * 12 + (16 + 8) * 20)
  checkWatertight(r.model, edges)
})

test('a closed hollow sweep has two continuous wall shells and leaves no profile edges behind', () => {
  const source = profile()
  const { model, edges } = path(source.model, [[0,0,0],[0,8,0],[12,8,0],[12,0,0]], true)
  const r = followMe(model, source.id, edges)
  expect(Object.keys(r.model.faces)).toHaveLength(32)
  expect(r.model.faces[source.id]).toBeUndefined()
  expect(edges.every(id => r.model.edges[id])).toBe(true)
  checkWatertight(r.model, edges)
})

test('a path doubling back or inverting a miter cannot consume the profile', () => {
  const source = profile()
  for (const end of [[0,-8,0],[1,1,0]] as Vec3[]) {
    const { model, edges } = path(source.model, [[0,0,0],[0,1,0],end])
    const original = structuredClone(model)
    expect(() => followMe(model, source.id, edges)).toThrow()
    expect(model).toEqual(original)
  }
})
