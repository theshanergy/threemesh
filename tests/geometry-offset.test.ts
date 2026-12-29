import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { getFaceArea, getFaceTriangulation, loopRelation } from '@/core/FaceGeometry'
import { addLayer, createEmptyModel, findEdge, removeFace, reverseFace } from '@/core/GeometryModel'
import { offsetFaceComplete } from '@/core/Operations'
import type { SceneModel, Vec3 } from '@/types'
import { polygonArea, vec3Dot } from '@/utils/math3d'

const square = (a: number, b: number): Vec3[] => [[a,0,a], [b,0,a], [b,0,b], [a,0,b]]

/** Check both the editable faces and the triangles used for display and export. */
function areas(model: SceneModel) {
  return Object.values(model.faces).map(face => {
    const area = getFaceArea(model, face)
    const { positions, indices } = getFaceTriangulation(model, face)
    let rendered = 0
    for (let i = 0; i < indices.length; i += 3) {
      rendered += polygonArea(indices.slice(i, i+3).map(k => positions[k]))
    }
    expect(rendered).toBeCloseTo(area)
    return area
  }).sort((a,b) => a-b)
}

test.each([-2, 2])('offset %i creates a continuous rim without overlap or spoke edges', distance => {
  const [empty, layerId] = addLayer(createEmptyModel(), 'Details')
  const shape = commitLoop(empty, square(0,20), { curve: true, soft: true, smooth: true, layerId })
  const id = shape.loopFaceId!
  const model = reverseFace(shape.model, id)
  const flags = { layerId, materialId: 'color-green', hidden: true, reversed: true }
  model.faces[id] = { ...model.faces[id], ...flags }
  const before = structuredClone(model)
  const next = offsetFaceComplete(model, id, distance)
  expect(model).toEqual(before)
  expect(areas(next)).toEqual(distance < 0 ? [144,256] : [176,400])
  expect(Object.keys(next.edges)).toHaveLength(8)
  for (const face of Object.values(next.faces)) {
    expect(face).toMatchObject(flags)
    expect(vec3Dot(face.normal, model.faces[id].normal)).toBeCloseTo(1)
    const [a,b] = face.vertices
    expect(findEdge(next,a,b)).toMatchObject({ layerId, curve: true, soft: true, smooth: true })
  }
})

test('an inset distributes cutouts between the center and rim, preserving empty openings', () => {
  const shape = commitLoop(createEmptyModel(), square(0,20))
  const middle = commitLoop(shape.model, square(7,10))
  const corner = commitLoop(middle.model, square(1,2))
  const model = removeFace(removeFace(corner.model, middle.loopFaceId!), corner.loopFaceId!)
  const next = offsetFaceComplete(model, shape.loopFaceId!, -3)
  expect(areas(next)).toEqual([187,203])
  expect(next.faces[shape.loopFaceId!].holes).toHaveLength(2)
  for (const distance of [-1,-1.5,-2,-7,-8]) {
    expect(offsetFaceComplete(model, shape.loopFaceId!, distance)).toBe(model)
  }
})

test('expanding an island takes only the rim area from its host and respects neighboring cutouts', () => {
  const shape = commitLoop(createEmptyModel(), square(0,20))
  const island = commitLoop(shape.model, square(6,10))
  const neighbor = commitLoop(island.model, square(13,16))
  const model = removeFace(neighbor.model, neighbor.loopFaceId!)
  const expanded = offsetFaceComplete(model, island.loopFaceId!, 2)
  expect(areas(expanded)).toEqual([16,48,327])
  expect(expanded.faces[island.loopFaceId!]).toBe(model.faces[island.loopFaceId!])
  expect(expanded.faces[shape.loopFaceId!].holes?.[0]).not.toEqual(island.vertexIds)
  for (const distance of [3,5,6,12]) expect(offsetFaceComplete(model, island.loopFaceId!, distance)).toBe(model)
})

test('contact, adjacent coplanar faces, collapsed segments and nonfinite distances cancel cleanly', () => {
  const shape = commitLoop(createEmptyModel(), square(0,20))
  const neighbor = commitLoop(shape.model, [[20,0,0],[25,0,0],[25,0,20],[20,0,20]])
  for (const distance of [1,8,-10,-12,0,NaN,Infinity]) {
    expect(offsetFaceComplete(neighbor.model, shape.loopFaceId!, distance)).toBe(neighbor.model)
  }
  const notched: Vec3[] = [[0,0,0],[12,0,0],[12,0,10],[7,0,10],[7,0,1],[5,0,1],[5,0,10],[0,0,10]]
  const concave = commitLoop(createEmptyModel(), notched)
  expect(offsetFaceComplete(concave.model, concave.loopFaceId!, -1)).toBe(concave.model)
  expect(offsetFaceComplete(concave.model, concave.loopFaceId!, 0.5)).not.toBe(concave.model)
  // All four corners are inside, but the sides cross the slot.
  expect(loopRelation([[2,0,2],[9,0,2],[9,0,7],[2,0,7]], notched, [0,1,0])).toBe('contact')
})
