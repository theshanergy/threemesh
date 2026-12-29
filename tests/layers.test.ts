import { afterAll, expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { getFaceArea } from '@/core/FaceGeometry'
import { deserializeModel, serializeModel } from '@/core/fileFormat'
import { addLayer, createEmptyModel } from '@/core/GeometryModel'
import { makeGroup } from '@/core/GroupOperations'
import { assignLayerToEntities, countLayerEntities, deleteTag, removeLayerWithEntities } from '@/core/Layers'
import { sceneStorage } from '@/store/persistStorage'
import { useSceneStore } from '@/store/sceneStore'
import type { SceneModel } from '@/types'

afterAll(async () => { await sceneStorage.removeItem('threemesh-scene') })

function taggedCutout(nested: boolean) {
  const [seed, tag] = addLayer(createEmptyModel(), 'Cutout')
  const outer = commitLoop(seed, [[0,0,0], [10,0,0], [10,0,10], [0,0,10]]).model
  const island = commitLoop(outer, [[2,0,2], [4,0,2], [4,0,4], [2,0,4]]).model
  const ring = Object.values(island.faces).find(face => face.holes?.length)!.holes![0]
  const edge = Object.values(island.edges).find(edge => ring.includes(edge.v1) && ring.includes(edge.v2))!
  const tagged = assignLayerToEntities(island, [edge.id], tag)
  tagged.annotations.note = {
    id: 'note', kind: 'text', anchor: [2,0,2], leader: false,
    screenOffset: [0,0], text: 'Detail', layerId: tag, hidden: true,
  }
  if (!nested) return { model: tagged, tag, geometry: (model: SceneModel) => model }
  const child = makeGroup(tagged, Object.keys(tagged.faces))!
  const parent = makeGroup(child.model, [child.instanceId])!
  return {
    model: parent.model,
    tag,
    geometry: (model: SceneModel) => model.componentDefinitions[child.definitionId].geometry,
  }
}

for (const context of ['root', 'nested']) {
  test(`deleting a tag removes annotations and heals a broken ${context} cutout`, () => {
    const { model, tag, geometry } = taggedCutout(context === 'nested')
    const edited = removeLayerWithEntities({ ...model, activeLayerId: tag }, tag, 'delete')
    expect(edited.layers[tag]).toBeUndefined()
    expect(edited.activeLayerId).toBe(model.activeLayerId)
    expect(edited.annotations.note).toBeUndefined()
    expect(countLayerEntities(edited, tag)).toBe(0)
    const mesh = geometry(edited)
    expect(Object.keys(mesh.edges)).toHaveLength(7)
    expect(Object.keys(mesh.faces)).toHaveLength(1)
    const host = Object.values(mesh.faces)[0]
    expect(host.holes).toBeUndefined()
    expect(getFaceArea(mesh, host)).toBeCloseTo(100)
    const restored = deserializeModel(serializeModel(edited, 'Cutout')).model
    expect(geometry(restored).faces[host.id].holes).toBeUndefined()
    expect(geometry(model).faces[host.id].holes).toHaveLength(1)
    expect(countLayerEntities(model, tag)).toBe(2)
  })

  test(`reassigning a ${context} cutout edge preserves geometry and annotations`, () => {
    const { model, tag, geometry } = taggedCutout(context === 'nested')
    const edited = removeLayerWithEntities(model, tag, 'reassign')
    expect(edited.annotations.note.layerId).toBe(model.activeLayerId)
    expect(countLayerEntities(edited, tag)).toBe(0)
    const mesh = geometry(edited)
    expect(mesh.faces).toBe(geometry(model).faces)
    expect(mesh.vertices).toBe(geometry(model).vertices)
    const host = Object.values(mesh.faces).find(face => face.holes?.length)!
    expect(getFaceArea(mesh, host)).toBeCloseTo(96)
  })
}

test('deleting a nested instance keeps shared definitions reachable through other instances', () => {
  const [seed, tag] = addLayer(createEmptyModel(), 'Remove')
  const sketch = commitLoop(seed, [[0,0,0], [1,0,0], [1,0,1]]).model
  const child = makeGroup(sketch, Object.keys(sketch.faces), { isGroup: false })!
  const tagged = assignLayerToEntities(child.model, [child.instanceId], tag)
  const parent = makeGroup(tagged, [child.instanceId])!
  const onlyChild = removeLayerWithEntities(parent.model, tag, 'delete')
  expect(onlyChild.componentDefinitions[child.definitionId]).toBeUndefined()
  expect(onlyChild.componentDefinitions[parent.definitionId].geometry.instances).toEqual({})
  const shared = {
    ...parent.model,
    componentInstances: {
      ...parent.model.componentInstances,
      another: { ...child.model.componentInstances[child.instanceId], id: 'another' },
    },
  }
  const edited = removeLayerWithEntities(shared, tag, 'delete')
  expect(edited.componentDefinitions[child.definitionId]).toBe(shared.componentDefinitions[child.definitionId])
  expect(edited.componentInstances).toBe(shared.componentInstances)
  expect(edited.componentDefinitions[parent.definitionId].geometry.instances).toEqual({})
  expect(removeLayerWithEntities(shared, shared.activeLayerId, 'delete')).toBe(shared)
})

test('deleting a tag mid-edit retains surviving local selections as one undoable edit', async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => {
      const unsubscribe = useSceneStore.persist.onFinishHydration(() => { unsubscribe(); resolve() })
    })
  }
  const scene = useSceneStore.getState
  const { model, tag, geometry } = taggedCutout(true)
  const parent = Object.values(model.componentInstances)[0]
  const child = Object.values(model.componentDefinitions[parent.definitionId].geometry.instances!)[0]
  const mesh = geometry(model)
  const host = Object.values(mesh.faces).find(face => face.holes?.length)!
  scene().loadModel(model)
  scene().setEditingPathAction([parent.id, child.id])
  scene().setSelection(Object.keys(mesh.faces))
  expect(deleteTag(tag, 'delete')).toBe(true)
  expect(scene().selection.ids).toEqual([host.id])
  expect(scene().history).toHaveLength(2)
  scene().undo()
  expect(scene().model).toBe(model)
  scene().redo()
  expect(scene().editingPath).toEqual([parent.id, child.id])
  expect(scene().selection.ids).toEqual([host.id])
})
