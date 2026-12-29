import '../tests/setup'
import assert from 'node:assert/strict'
import * as THREE from 'three'
import type { SceneModel, Vec3 } from '@/types'
import { createEmptyModel, getOrCreateVerticesBatch, moveVertices } from '@/core/GeometryModel'
import { makeGroup } from '@/core/GroupOperations'
import { computeConstrainedSnap, computeInference, raycastModelAll } from '@/core/InferenceEngine'
import { commitLoop } from '@/core/CommitGeometry'
import { buildExportGroup, importObjectAsComponent } from '@/core/fileIO'
import { serializeModel, deserializeModel } from '@/core/fileFormat'
import { useSceneStore } from '@/store/sceneStore'
import { SceneSync } from '@/renderer/SceneSync'
import { runRootBench } from './rootFaces'
import { rayFromCamera, screenToNDC } from '@/utils/math3d'

function grid(width: number, height: number) {
  useSceneStore.getState().resetModel()
  const plane = new THREE.PlaneGeometry(width, height, width, height)
  const instance = importObjectAsComponent(new THREE.Mesh(plane), 'grid')
  plane.dispose()
  const model = useSceneStore.getState().model
  const geometry = model.componentDefinitions[model.componentInstances[instance].definitionId].geometry
  assert.equal(Object.keys(geometry.faces).length, width * height * 2)
  return { model, instance, geometry }
}

function meshCount(group: THREE.Object3D) {
  let count = 0
  group.traverse(obj => { if (obj instanceof THREE.Mesh) count++ })
  return count
}

function repeat(model: SceneModel, id: string): SceneModel {
  const original = model.componentInstances[id]
  const instances = { ...model.componentInstances }
  for (let i = 1; i < 4; i++) {
    instances['copy' + i] = {
      ...original, id: 'copy' + i,
      transform: new THREE.Matrix4().makeTranslation(i * 70, 0, 0).toArray(),
    }
  }
  return { ...model, componentInstances: instances }
}

export async function run({ reopenOnly = false } = {}) {
  if (!useSceneStore.persist.hasHydrated()) {
    await new Promise<void>(resolve => useSceneStore.persist.onFinishHydration(() => resolve()))
  }
  const timings: Record<string, { median: number; p95: number; samples: number }> = {}
  function measure(name: string, fn: (i: number) => void, samples = 11, iterations = 1) {
    for (let i = 0; i < Math.min(3, samples); i++) fn(i)
    const times: number[] = []
    for (let i = 0; i < samples; i++) {
      const start = performance.now()
      for (let j = 0; j < iterations; j++) fn(i * iterations + j)
      times.push((performance.now() - start) / iterations)
    }
    times.sort((a, b) => a - b)
    const quantile = (fraction: number) => Number(times[Math.ceil(fraction * samples) - 1].toFixed(4))
    timings[name] = { median: quantile(0.5), p95: quantile(0.95), samples }
  }

  if (reopenOnly) {
    // Isolate the long tail of JSON parsing from earlier renderer allocations.
    const { model } = grid(60, 50)
    const native = serializeModel(model, 'Grid')
    useSceneStore.getState().resetModel()
    measure('deserialize / 6000 triangles', () => { deserializeModel(native) }, 101)
    return { node: process.version, units: 'ms per operation', nativeBytes: Buffer.byteLength(native), timings }
  }

  const small = grid(14, 14).geometry
  const root = { ...createEmptyModel(), ...small }
  const moves = new Map<string, Vec3>()
  for (const v of Object.values(small.vertices)) moves.set(v.id, [v.x, v.y, v.z + 1])
  measure('move 225 vertices / 392 triangles', () => { moveVertices(root, moves) })
  const circle = Array.from({ length: 64 }, (_, i): Vec3 => [Math.cos(i * Math.PI / 32) * 10, 0, Math.sin(i * Math.PI / 32) * 10])
  measure('draw 64-edge loop', () => { assert.ok(commitLoop(createEmptyModel(), circle).loopFaceId) })

  for (const [label, span, origin] of [['dense', .9, 0], ['survey', 80, 1e6]] as const) {
    const points = Array.from({ length: 1024 }, (_, i): Vec3 => [
      origin + (i % 32) * span / 32, origin + Math.floor(i / 32) * span / 32, origin,
    ])
    measure('weld 1024 vertices / ' + label, () => {
      assert.equal(getOrCreateVerticesBatch(createEmptyModel(), points)[1].length, points.length)
    }, 7)
  }
  measure('import grid / 6000 triangles', () => { grid(60, 50) }, 9)
  const { model, instance, geometry } = grid(60, 50)
  const repeated = repeat(model, instance)
  const active = useSceneStore.getState()
  measure('commit + undo + redo / 6000 triangles', i => {
    active.applyModel({ ...model, scenes: [] })
    active.pushToHistory('Edit ' + i)
    active.undo()
    active.redo()
  })
  active.resetModel()
  const native = serializeModel(model, 'Grid')
  measure('serialize / 6000 triangles', () => { serializeModel(model, 'Grid') })
  measure('deserialize / 6000 triangles', () => { deserializeModel(native) })
  measure('prepare export / 6000 triangles', () => { buildExportGroup(model) }, 7)
  const exportMeshes = meshCount(buildExportGroup(model))

  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000)
  camera.position.set(0, 0, 70)
  camera.updateMatrixWorld()
  function cursor(i: number, scene = model) {
    return {
      camera, canvasWidth: 1000, canvasHeight: 1000, model: scene,
      mouseX: 180.2 + ((i * 47) % 640), mouseY: 205.3 + ((i * 13) % 550),
    }
  }
  function pick(i: number, scene = model) {
    const { mouseX: x, mouseY: y } = cursor(i, scene)
    const ray = rayFromCamera(...screenToNDC(x, y, 1000, 1000), camera)
    const hits = raycastModelAll(scene, ray, camera, 1000, 1000, x, y, 2)
    assert.equal(hits[0]?.id, instance)
  }
  // New layer dictionary forces a cold visible-geometry index in both
  // designs. Unrelated metadata edits should reuse an unchanged definition.
  measure('cold pick / 6000 triangles', i => pick(i, { ...model, layers: { ...model.layers } }), 11)
  measure('pick after metadata edit / 6000 triangles', i => pick(i, { ...model, scenes: [] }), 11)
  measure('warm pick / 6000 triangles', i => pick(i), 31, 8)
  measure('warm infer / 6000 triangles', i => {
    computeInference({ ...cursor(i), axisLock: 'none', snapRadius: 2 })
  }, 31, 8)
  measure('constrained snap / 6000 triangles', i => {
    const hit = computeConstrainedSnap({
      ...cursor(i), startPoint: [0,0,-1], axis: [0,0,1], currentDistance: 1,
    })
    assert.equal(hit?.distance, 1)
  }, 31, 4)
  measure('pick after orbit / 6000 triangles', i => {
    camera.position.x = (i % 11) - 5
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    pick(i)
  }, 21)

  measure('sync 4 copies / 24000 triangles', () => {
    const sync = new SceneSync(new THREE.Scene())
    sync.sync(repeated, new Set())
    sync.dispose()
  }, 7)
  const scene = new THREE.Scene()
  const sync = new SceneSync(scene)
  sync.sync(repeated, new Set())
  const renderMeshes = meshCount(sync.instanceGroup)
  measure('update world matrices / 4 copies', () => scene.updateMatrixWorld(true), 21, 3)
  measure('select instance / 4 copies', i => {
    sync.updateSelection(new Set(i % 2 ? [instance] : []), repeated)
  }, 21)
  measure('enter + leave edit context / 4 copies', () => {
    sync.setEditingPath([instance])
    sync.sync(repeated, new Set())
    sync.setEditingPath([])
    sync.sync(repeated, new Set())
  }, 5)
  sync.setEditingPath([instance])
  sync.sync(repeated, new Set())
  const ids = Object.keys(geometry.faces)
  measure('select nested face / 4 copies', i => {
    sync.updateSelection(new Set([ids[i]]), repeated)
  }, 21)
  sync.dispose()
  const rootMeshes = runRootBench(measure)

  // All copies share an ancestor. Selecting one face must leave the other
  // three depth-sorted, dimmed siblings alone, even in X-ray mode.
  const assembly = makeGroup(repeated, Object.keys(repeated.componentInstances))!
  const nestedScene = new THREE.Scene()
  nestedScene.matrixAutoUpdate = false // fixed world origin, as in the viewport
  const nested = new SceneSync(nestedScene)
  nested.setEditingPath([assembly.instanceId, instance])
  nested.sync(assembly.model, new Set())
  const selectChildFace = (i: number) => nested.updateSelection(new Set([ids[i]]), assembly.model)
  measure('select face / 4 copies inside a group', selectChildFace, 9)
  nested.setRenderStyle('xray')
  const xrayMeshes = meshCount(nested.instanceGroup)
  measure('select face / 4 copies inside a group in X-ray', selectChildFace, 9)
  measure('update world matrices / 4 copies inside a group in X-ray', () => nestedScene.updateMatrixWorld(), 21)
  nested.dispose()
  return {
    node: process.version, units: 'ms per operation', nativeBytes: Buffer.byteLength(native),
    exportMeshes, renderMeshes, rootMeshes, xrayMeshes, timings,
  }
}
