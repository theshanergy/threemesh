import { beforeAll, expect, test } from 'vitest'
import * as THREE from 'three'
import { assertComponentGraph, MAX_COMPONENT_DEPTH } from '@/core/ComponentGraph'
import { getEditContextBoundaryCorners, getFocusModel } from '@/core/EditContext'
import { createEmptyModel } from '@/core/GeometryModel'
import { getInstanceBounds, IDENTITY_MAT4 } from '@/core/GroupOperations'
import { commitLoop } from '@/core/CommitGeometry'
import { placeDefinitionInstance } from '@/core/Components'
import { pasteClipboard, copySelectionToClipboard } from '@/core/Clipboard'
import { validateStoredModel } from '@/core/fileFormat'
import { reparentInstance } from '@/core/OutlinerOps'
import { useSceneStore } from '@/store/sceneStore'
import { SceneSync } from '@/renderer/SceneSync'
import type { ComponentInstance } from '@/types'

const scene = useSceneStore.getState

beforeAll(async () => {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => useSceneStore.persist.onFinishHydration(() => resolve()))
  }
})

function nested(depth: number, copies = 1) {
  const model = createEmptyModel()
  const instance = (level: number, id: string): ComponentInstance => ({
    id, definitionId: 'd' + level, transform: [...IDENTITY_MAT4], layerId: model.activeLayerId,
    hidden: false, locked: false, name: '',
  })
  model.componentInstances.root = instance(0, 'root')
  const triangle = commitLoop(model, [[0,0,0],[1,0,0],[0,1,0]]).model
  for (let i = 0; i < depth; i++) {
    const leaf = i === depth - 1
    const instances: Record<string, ComponentInstance> = {}
    for (let c = 0; !leaf && c < copies; c++) {
      const id = 'child' + i + '-' + c
      instances[id] = instance(i + 1, id)
      instances[id].transform[12] = 1
    }
    const { vertices, edges, faces } = leaf ? triangle : model
    const id = 'd' + i
    model.componentDefinitions[id] = { id, name: id, description: '', isGroup: false, geometry: { vertices, edges, faces, instances } }
  }
  return model
}

test('bounds, editing, rendering and copy all reach a 48-level component', () => {
  const model = validateStoredModel(nested(48))
  expect(getInstanceBounds(model, 'root')).toEqual({ min: [47,0,0], max: [48,1,0] })
  expect(getEditContextBoundaryCorners(model, ['root'], 0)?.[0]).toEqual([47,0,0])
  const sync = new SceneSync(new THREE.Scene())
  sync.sync(model, new Set())
  expect(new THREE.Box3().setFromObject(sync.instanceGroup).max.x).toBe(48)
  sync.dispose()
  scene().loadModel(model)
  scene().setSelection(['root'])
  expect(copySelectionToClipboard()).toBe(true)
  scene().resetModel()
  expect(pasteClipboard({ inPlace: true })).toBe(true)
  const pasted = scene().model
  expect(Object.keys(pasted.componentDefinitions)).toHaveLength(48)
  expect(pasted.componentDefinitions.d47).toBe(model.componentDefinitions.d47)
  expect(getInstanceBounds(pasted, scene().selection.ids[0])?.min).toEqual([47,0,0])
})

test.each([['root'], ['root', 'child0-0']].map(path => [path]))('cannot paste or place a parent inside itself at %j', path => {
  const model = nested(2)
  scene().loadModel(model)
  scene().setSelection(['root'])
  copySelectionToClipboard()
  scene().setEditingPathAction(path)
  const state = scene()
  expect(pasteClipboard({ inPlace: true })).toBe(false)
  expect(placeDefinitionInstance('d0')).toBeNull()
  expect(scene()).toBe(state)
  expect(validateStoredModel(scene().model)).toEqual(model)
})

test('unrelated components can be placed inside the active context and undone', () => {
  const model = nested(2)
  scene().loadModel(model)
  scene().openEditContext('root')
  const placed = placeDefinitionInstance('d1')!
  expect(scene().editingPath).toEqual(['root'])
  expect(getFocusModel(scene().model, scene().editingPath).componentInstances[placed].definitionId).toBe('d1')
  expect(scene().selection.ids).toEqual([placed])
  scene().undo()
  expect(scene().model).toBe(model)
})

test('cycles, excessive depth and exponential expansion are rejected before traversal', () => {
  const model = nested(2)
  model.componentDefinitions.d1.geometry.instances = model.componentInstances
  expect(() => validateStoredModel(model)).toThrow(/cycle/)
  expect(() => validateStoredModel(nested(MAX_COMPONENT_DEPTH + 1))).toThrow(/levels/)
  const explosive = nested(25, 2)
  expect(() => assertComponentGraph(explosive.componentDefinitions, explosive.componentInstances)).toThrow(/instances/)
  expect(() => validateStoredModel(nested(8, 2))).not.toThrow()
})

test('a collapsed parent may be retained without allowing destructive inverse transforms', () => {
  const model = nested(2)
  model.componentInstances.other = { ...model.componentInstances.root, id: 'other', definitionId: 'd1' }
  model.componentInstances.root.transform[0] = 0
  expect(reparentInstance(model, ['other'], ['root']).error).toMatch(/zero scale/)
  scene().loadModel(model)
  scene().openEditContext('root')
  expect(scene().editingPath).toEqual([])
})

test('invalid dictionaries and incompatible bare models cannot replace local work', () => {
  expect(() => validateStoredModel({})).toThrow(/geometry/)
  expect(() => validateStoredModel(JSON.parse('{"vertices":{"__proto__":{}}}'))).toThrow(/Invalid entity id/)
  expect(() => validateStoredModel({ ...nested(1), brep: {} })).toThrow(/BRep/)
  const model = nested(1)
  Object.assign(model.componentDefinitions.d0.geometry, { brep: {} })
  expect(() => validateStoredModel(model)).toThrow(/BRep/)
})

test('cross-document paste brings nested paint and tags without importing unused textures', () => {
  const source = nested(2)
  source.materials.used = { id: 'used', name: 'Oak', color: '#745739', opacity: 1 }
  source.materials.unused = { id: 'unused', name: 'Other', color: '#ffffff', opacity: 1 }
  source.layers.custom = { ...source.layers[source.activeLayerId], id: 'custom', name: 'Furniture' }
  const leaf = source.componentDefinitions.d1.geometry
  Object.assign(Object.values(leaf.faces)[0], { layerId: 'custom', materialId: 'used' })
  scene().loadModel(source)
  scene().setSelection(['root'])
  copySelectionToClipboard()
  scene().resetModel()
  const blank = scene().model
  expect(pasteClipboard({ inPlace: true })).toBe(true)
  expect(scene().model.materials.used).toEqual(source.materials.used)
  expect(scene().model.layers.custom).toEqual(source.layers.custom)
  expect(scene().model.materials.unused).toBeUndefined()
  scene().undo()
  expect(scene().model).toBe(blank)
  expect(blank.layers.custom).toBeUndefined()
})
