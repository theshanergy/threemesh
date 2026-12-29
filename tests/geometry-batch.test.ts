import { afterAll, beforeAll, expect, test } from 'vitest'
import { copySelectionToClipboard, pasteClipboard } from '@/core/Clipboard'
import { commitLoop } from '@/core/CommitGeometry'
import { MAX_EXPANDED_INSTANCES } from '@/core/ComponentGraph'
import { EDITABLE_RECORDS } from '@/core/geometryLimits'
import { getFaceArea } from '@/core/FaceGeometry'
import { appendGeometry, createEmptyModel, findEdge, getVertexPos, removeFace } from '@/core/GeometryModel'
import { explodeInstance, makeGroup } from '@/core/GroupOperations'
import { copyMoveSelection, copyRotateSelection, pushPullFace } from '@/core/Operations'
import { buildEdgeFaceMap } from '@/core/SoftenEdges'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import type { SceneModel } from '@/types'

const scene = useSceneStore.getState

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const off = useSceneStore.persist.onFinishHydration(() => { off(); resolve() })
    })
  }
})

afterAll(async () => { await sceneStorage.removeItem('threemesh-scene') })

function plate() {
  const outer = commitLoop(createEmptyModel(), [[0,0,0], [8,0,0], [8,0,8], [0,0,8]], { curve: true })
  const inner = commitLoop(outer.model, [[2,0,2], [2,0,6], [6,0,6], [6,0,2]], { curve: true })
  const id = outer.loopFaceId!
  const source = removeFace(inner.model, inner.loopFaceId!)
  const face = { ...source.faces[id], materialId: 'color-green', hidden: true, reversed: true }
  return { model: { ...source, faces: { [id]: face } }, id }
}

function checkPlate(model: SceneModel, id: string) {
  const face = model.faces[id]
  expect(face).toMatchObject({ materialId: 'color-green', hidden: true, reversed: true })
  expect(face.holes).toHaveLength(1)
  expect(getFaceArea(model, face)).toBeCloseTo(48)
  for (const loop of [face.vertices, ...face.holes!]) {
    for (let i = 0; i < loop.length; i++) {
      expect(findEdge(model, loop[i], loop[(i + 1) % loop.length])?.curve).toBe(true)
    }
  }
}

test('a batch can reuse source and pending edges and cannot publish a partial failure', () => {
  const { model, id } = plate()
  const original = structuredClone(model)
  const [a,b] = model.faces[id].vertices
  expect(appendGeometry(model, add => { add.edge(b, a) })).toBe(model)
  const out = appendGeometry(model, add => {
    const c = add.vertex([1,2,3])
    expect(add.edge(c, b)).toBe(add.edge(b, c))
    add.edge(a, b)
    add.edge(a, c)
    add.face([a,b,c])
  })
  expect(Object.keys(out.edges)).toHaveLength(10)
  expect(Object.keys(out.faces)).toHaveLength(2)
  expect(() => appendGeometry(model, add => {
    add.vertex([1,2,3])
    add.face([a,b])
  })).toThrow('at least 3 vertices')
  expect(model).toEqual(original)
})

test('copied faces weld to existing boundaries and carry ring metadata in both transforms', () => {
  const { model, id } = plate()
  const original = structuredClone(model)
  const moved = copyMoveSelection(model, [id], [8,0,0])
  expect(Object.keys(moved.model.vertices)).toHaveLength(14)
  expect(Object.keys(moved.model.edges)).toHaveLength(15)
  checkPlate(moved.model, moved.newIds.find(key => moved.model.faces[key])!)
  const rotated = copyRotateSelection(model, [id], [0,0,0], [1,0,0], Math.PI / 2)
  checkPlate(rotated.model, rotated.newIds.find(key => rotated.model.faces[key])!)
  expect(model).toEqual(original)
})

test('copy arrays weld source and pending boundaries, including explicitly selected vertices', () => {
  const { model, id } = plate()
  const source = model.faces[id]
  const original = structuredClone(model)
  const copy = copyMoveSelection(model, [id, ...source.vertices], [8,0,0], { kind: 'repeat', n: 3 })
  expect(Object.keys(copy.model.vertices)).toHaveLength(8 + 3 * 6)
  expect(Object.keys(copy.model.edges)).toHaveLength(8 + 3 * 7)
  expect(new Set(copy.newIds).size).toBe(copy.newIds.length)
  expect(copy.newIds.filter(key => copy.model.vertices[key])).toHaveLength(8)
  for (const vertex of source.vertices) {
    if (model.vertices[vertex].x === 8) expect(copy.newIds).toContain(vertex)
  }
  for (const face of Object.keys(copy.model.faces)) checkPlate(copy.model, face)
  expect(model).toEqual(original)
})

test('array budgets count all boundary records and expanded nested components before copying', () => {
  const { model, id } = plate()
  // 8 vertices + 8 edges + one face, even when the selection is just one id.
  for (const n of [Math.floor(EDITABLE_RECORDS / 17) + 1, Number.MAX_SAFE_INTEGER + 1, 2.5, 0]) {
    const result = copyMoveSelection(model, [id], [10,0,0], { kind: 'repeat', n })
    expect(result.model).toBe(model)
    expect(result.newIds).toEqual([])
    expect(result.error).toBeTruthy()
  }
  const group = makeGroup(model, [id])!
  const wrapper = makeGroup(group.model, [group.instanceId])!
  const selection = [wrapper.instanceId]
  const rejected = copyMoveSelection(wrapper.model, selection, [10,0,0], { kind: 'repeat', n: MAX_EXPANDED_INSTANCES / 2 })
  expect(rejected.model).toBe(wrapper.model)
  expect(rejected.error).toContain('placements')
  const copies = copyRotateSelection(wrapper.model, selection, [5,0,0], [0,1,0], Math.PI, { kind: 'divide', n: 2 })
  expect(copies.newIds).toHaveLength(2)
  const transforms = copies.newIds.map(id => copies.model.componentInstances[id].transform)
  expect(transforms[0][12]).toBeCloseTo(5)
  expect(transforms[0][14]).toBeCloseTo(5)
  expect(transforms[1][12]).toBeCloseTo(10)
  expect(copies.model.componentDefinitions).toBe(wrapper.model.componentDefinitions)
})

test('clipboard paste transfers complete boundaries and undo preserves the original', () => {
  const { model, id } = plate()
  scene().loadModel(model)
  scene().setSelection([id])
  expect(copySelectionToClipboard()).toBe(true)
  expect(pasteClipboard({ inPlace: false })).toBe(true)
  const result = scene()
  expect(result.selection.ids).toHaveLength(9)
  checkPlate(result.model, result.selection.ids.find(key => result.model.faces[key])!)
  scene().undo()
  expect(scene().model).toBe(model)
})

test('bulk reverse and deletion keep selection and normals consistent inside a group', () => {
  const { model, id } = plate()
  const group = makeGroup(model, [id])!
  scene().loadModel(group.model)
  scene().openEditContext(group.instanceId)
  const geometry = () => scene().model.componentDefinitions[group.definitionId].geometry
  const face = Object.values(geometry().faces)[0]
  scene().reverseFacesAction([face.id, face.id, 'missing'])
  face.normal.forEach((value, i) => expect(geometry().faces[face.id].normal[i]).toBeCloseTo(-value))
  expect(geometry().faces[face.id].holes).toEqual(face.holes)
  scene().pushToHistory('Reverse faces')
  const [removed, kept] = Object.keys(geometry().edges)
  scene().setSelection([face.id, removed, kept])
  scene().removeEntitiesAction([removed])
  expect(geometry().faces[face.id]).toBeUndefined()
  expect(scene().selection.ids).toEqual([kept])
})

test('exploding duplicate wrappers keeps both children and their distinct transforms', () => {
  const { model, id } = plate()
  const group = makeGroup(model, [id])!
  const wrapper = makeGroup(group.model, [group.instanceId])!
  const copy = copyMoveSelection(wrapper.model, [wrapper.instanceId], [20,0,0])
  const first = explodeInstance(copy.model, wrapper.instanceId)!
  const both = explodeInstance(first.model, copy.newIds[0])!
  const children = Object.values(both.model.componentInstances)
  expect(children.map(child => child.transform[12]).sort()).toEqual([0,20])
  const one = explodeInstance(both.model, children[0].id)!
  const result = explodeInstance(one.model, children[1].id)!
  expect(Object.keys(result.model.faces)).toHaveLength(2)
  expect(Object.keys(result.model.componentDefinitions)).toHaveLength(0)
  for (const face of Object.values(result.model.faces)) checkPlate(result.model, face.id)
})

test.each([2, -2])('push %i creates consistently wound walls around both rings', distance => {
  const { model, id } = plate()
  const result = pushPullFace(model, id, distance)
  const out = result.model
  expect(result.movedVertexIds).toHaveLength(8)
  expect(Object.values(out.faces)).toHaveLength(10)
  expect(Object.values(out.edges).filter(e => e.soft && e.smooth)).toHaveLength(8)
  expect([...buildEdgeFaceMap(out).values()].every(adj => adj.length === 2)).toBe(true)
  checkPlate(out, result.newFaceId)
  for (const wall of Object.values(out.faces)) {
    if (wall.id === id || wall.id === result.newFaceId) continue
    const [x,,z] = getVertexPos(out, wall.vertices[0])
    const outward = wall.normal[0] * (x - 4) + wall.normal[2] * (z - 4)
    expect(outward).toBe(Math.max(Math.abs(x - 4), Math.abs(z - 4)) === 4 ? 4 : -2)
  }
  const again = pushPullFace(out, result.newFaceId, 1)
  expect(again.newFaceId).toBe(result.newFaceId)
  expect(Object.keys(again.model.faces)).toHaveLength(10)
  expect(pushPullFace(model, id, 0).model).toBe(model)
})
