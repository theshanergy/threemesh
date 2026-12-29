import { expect, test } from 'vitest'
import type { Vec3 } from '@/types'
import { planeFromPoints, polygonArea, polygonNormal, triangulate, triangulateWithHoles, vec3Dot } from '@/utils/math3d'

function checkTriangles(outer: Vec3[], holes: Vec3[][] = []) {
  const indices = triangulateWithHoles(outer, holes)
  const positions = [...outer, ...holes.flat()]
  const normal = polygonNormal(outer)
  let sum = 0
  let minDot = 1
  for (let i = 0; i < indices.length; i += 3) {
    const tri = [positions[indices[i]], positions[indices[i+1]], positions[indices[i+2]]]
    minDot = Math.min(minDot, vec3Dot(normal, polygonNormal(tri)))
    sum += polygonArea(tri)
  }
  expect(minDot).toBeCloseTo(1)
  expect(sum).toBeCloseTo(holes.reduce((a, h) => a - polygonArea(h), polygonArea(outer)), 6)
  return indices
}

test('concave quads and collinear split points choose a valid diagonal in both directions', () => {
  for (const p of [[1,0,1], [2,0,0]] as Vec3[]) {
    const contour: Vec3[] = [[0,0,0],p,[4,0,0],[0,0,4]]
    for (let i = 0; i < 4; i++) {
      expect(checkTriangles(contour)).toHaveLength(6)
      expect(checkTriangles([...contour].reverse())).toHaveLength(6)
      contour.push(contour.shift()!)
    }
  }
  expect(triangulate([[0,0,0], [1,0,0], [2,0,0], [3,0,0]])).toEqual([])
})

test('large concave contours preserve triangle winding for every projection and reflection', () => {
  const n = 1024
  for (let axis = 0; axis < 3; axis++) {
    const contour = Array.from({ length: n }, (_, i): Vec3 => {
      const angle = 2 * Math.PI * i / n
      const r = i % 2 === 0 ? 20 : 12
      const x = Math.sin(angle) * r, y = Math.cos(angle) * r, z = (x - y) / 3
      return axis === 0 ? [z,x,y] : axis === 1 ? [x,z,y] : [x,y,z]
    })
    expect(checkTriangles(contour)).toHaveLength((n-2)*3)
    expect(checkTriangles(contour.reverse())).toHaveLength((n-2)*3)
  }
})

test('translated polygons keep precise areas, normals and plane equations', () => {
  const x = 1e12
  const contour: Vec3[] = [[x,0,x], [x+10,0,x], [x+10,0,x+10], [x,0,x+10]]
  expect(polygonArea(contour)).toBe(100)
  expect(planeFromPoints(contour)?.normal).toEqual([0,-1,0])
  checkTriangles(contour)
})

test('explicitly closed contours preserve concatenated vertex indices after the closing points', () => {
  const outer: Vec3[] = [[0,0,0],[10,0,0],[10,0,10],[0,0,10],[0,0,0]]
  const a: Vec3[] = [[1,0,1],[1,0,3],[3,0,3],[3,0,1],[1,0,1]]
  const b: Vec3[] = [[6,0,6],[8,0,6],[8,0,9],[6,0,9]]
  const indices = checkTriangles(outer, [a,b])
  expect(indices).not.toContain(4)
  expect(indices).not.toContain(9)
  expect(indices).toContain(13)
})
