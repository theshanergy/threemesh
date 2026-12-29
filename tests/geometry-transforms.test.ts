import { expect, test } from 'vitest'
import { OrthographicCamera } from 'three'
import { commitLoop } from '@/core/CommitGeometry'
import { getFocusModel, withEditContext } from '@/core/EditContext'
import { getFaceAdjacentFaces } from '@/core/FaceDetection'
import { getFaceArea } from '@/core/FaceGeometry'
import {
  createEmptyModel, findEdge, getFacesForVertex, getVertexPos,
  moveVertex, moveVertices, splitEdgeAtVertex, addVertex,
} from '@/core/GeometryModel'
import { makeGroup, translateInstances } from '@/core/GroupOperations'
import { computeConstrainedSnap } from '@/core/InferenceEngine'
import { moveSelection, rotateSelection, scaleSelection } from '@/core/Operations'

function sketch() {
  const outer = commitLoop(createEmptyModel(), [[0,0,0], [10,0,0], [10,0,10], [0,0,10]])
  const inner = commitLoop(outer.model, [[2,0,2], [4,0,2], [4,0,4], [2,0,4]])
  return { model: inner.model, host: outer.loopFaceId!, island: inner.loopFaceId!, ring: inner.vertexIds }
}

test('move, rotate and scale carry hole rings and shared vertices exactly once', () => {
  const { model, host, island, ring } = sketch()
  const original = structuredClone(model)
  const moved = moveSelection(model, [host, ring[0]], [1,2,3])
  expect(getVertexPos(moved, ring[0])).toEqual([3,2,5])
  expect(moved.edges).toBe(model.edges)
  expect(moved.faces).toBe(model.faces)
  const rotated = rotateSelection(moved, [host], [0,0,0], [1,0,0], Math.PI / 2)
  expect(getVertexPos(rotated, ring[0])[1]).toBeCloseTo(-5)
  for (const id of [host, island]) expect(rotated.faces[id].normal[2]).toBeCloseTo(-1)
  const scaled = scaleSelection(rotated, [host], [0,0,0], 3, 2, 1)
  expect(getFaceArea(scaled, scaled.faces[host])).toBeCloseTo(96 * 6)
  expect(getFaceArea(scaled, scaled.faces[island])).toBeCloseTo(4 * 6)
  expect(model).toEqual(original)
})

test('unchanged moves are identity operations and local moves refresh only affected normals', () => {
  const { model, host, island, ring } = sketch()
  expect(moveVertices(model, new Map())).toBe(model)
  expect(moveVertex(model, 'missing', [1,2,3])).toBe(model)
  expect(moveVertex(model, ring[0], getVertexPos(model, ring[0]))).toBe(model)
  const moved = moveVertex(model, model.faces[host].vertices[0], [0,1,0])
  expect(moved.faces[host].normal).not.toEqual(model.faces[host].normal)
  expect(moved.faces[island]).toBe(model.faces[island])
  expect(moved.vertices[ring[0]]).toBe(model.vertices[ring[0]])
})

test('shared island boundaries survive grouping and edits inside nested components', () => {
  const { model, host, island, ring } = sketch()
  expect(getFaceAdjacentFaces(model, host)).toEqual([island])
  expect(getFaceAdjacentFaces(model, island)).toEqual([host])
  expect(getFacesForVertex(model, ring[0])).toHaveLength(2)
  const isolated = makeGroup(model, [island])!
  for (const [i, id] of ring.entries()) {
    expect(findEdge(isolated.model, id, ring[(i + 1) % ring.length])).toBeDefined()
  }

  const grouped = makeGroup(model, [host, island])!
  const nested = makeGroup(grouped.model, [grouped.instanceId])!
  const path = [nested.instanceId, grouped.instanceId]
  const edited = withEditContext(nested.model, path, focus => {
    const face = Object.values(focus.faces).find(f => f.holes?.length)!
    return moveSelection(focus, [face.id], [0,5,0])
  })
  expect(Object.values(getFocusModel(edited, path).vertices).every(v => v.y === 5)).toBe(true)
  expect(Object.values(getFocusModel(nested.model, path).vertices).every(v => v.y === 0)).toBe(true)
})

test('splitting a hidden boundary carries all display flags into both halves', () => {
  const { model, host, island, ring } = sketch()
  const edge = findEdge(model, ring[0], ring[1])!
  const flags = { hidden: true, curve: true, smooth: true, soft: true }
  const [withPoint, mid] = addVertex({
    ...model, edges: { ...model.edges, [edge.id]: { ...edge, ...flags } },
  }, 3, 0, 2)
  const split = splitEdgeAtVertex(withPoint, edge.id, mid)
  expect(split.faces[host].holes![0]).toContain(mid)
  expect(split.faces[island].vertices).toContain(mid)
  expect(findEdge(split, ring[0], mid)).toMatchObject(flags)
  expect(findEdge(split, mid, ring[1])).toMatchObject(flags)
})

test('snap guide overlays carry transformed holes from nested instances', () => {
  const { model, host, island } = sketch()
  const grouped = makeGroup(model, [host, island])!
  const nested = makeGroup(grouped.model, [grouped.instanceId])!
  const moved = translateInstances(nested.model, [nested.instanceId], [0,5,0])
  const camera = new OrthographicCamera(-10,10,10,-10,0.1,100)
  camera.position.set(7,20,7)
  camera.up.set(0,0,-1)
  camera.lookAt(7,0,7)
  camera.updateMatrixWorld()
  const snap = computeConstrainedSnap({
    camera, model: moved, startPoint: [0,0,0], axis: [0,1,0], currentDistance: 3,
    canvasWidth: 600, canvasHeight: 600, mouseX: 300, mouseY: 300,
  })
  expect(snap?.guideEntityId).toBe(nested.instanceId)
  expect(snap?.guideFaceHoles).toHaveLength(1)
  expect(snap?.guideFaceHoles?.[0].map(p => p[1])).toEqual([5,5,5,5])
})
