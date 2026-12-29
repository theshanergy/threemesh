import * as THREE from 'three'
import type { DefinitionGeometry, Edge, Face, Material, Vertex } from '@/types'
import { EDITABLE_RECORDS } from './geometryLimits'
import { baseColorMap } from './importTextures'
import { genId } from '@/utils/id'
export { EDITABLE_RECORDS } from "./geometryLimits"

// The old 50,000-triangle ceiling implicitly admitted 350,000 editable
// records for disconnected triangles. Charge the actual welded mesh instead.
// The separate byte budget bounds temporary buffers *before* expansion.
export const MESH_BUFFER_BYTES = 256 * 1024 * 1024
const CHUNK = 2048

export interface TriangleMesh {
  positions: Float64Array
  indices: Uint32Array
  paint?: Uint32Array
  uvs?: Float32Array
  materials: Material[]
}

export interface MeshImport {
  geometry: DefinitionGeometry
  materials: Material[]
  triangles: number
}

export class MeshBudgetError extends Error {
  constructor() {
    super(`This mesh needs more than ${EDITABLE_RECORDS.toLocaleString()} editable vertices, edges and faces combined.`)
  }
}

type Mesh = THREE.Mesh<THREE.BufferGeometry>

/** Flatten static world coordinates once, preserving indexed sharing. */
export function packMesh(
  object: THREE.Object3D, retainColors = false, images?: Map<THREE.Texture['source'], string>,
): TriangleMesh {
  object.updateMatrixWorld(true)
  const meshes: Mesh[] = []
  let vertices = 0, corners = 0
  const materials: Material[] = []
  const maps = new Map<number, THREE.Texture>()
  const paintIds = new Map<THREE.Material, number>()
  function paintId(source: THREE.Material | undefined): number {
    if (!retainColors || !source || !('color' in source) || !(source.color instanceof THREE.Color)) return 0
    const cached = paintIds.get(source)
    if (cached !== undefined) return cached
    const color = '#' + source.color.getHexString()
    const opacity = source.transparent ? THREE.MathUtils.clamp(source.opacity, 0, 1) : 1
    const map = baseColorMap(source)
    const textureUrl = map && images?.get(map.source)
    if (!textureUrl && !source.name && color === '#ffffff' && opacity === 1) return 0
    const index = materials.push({
      id: genId(), name: source.name || 'Imported ' + color, color, opacity,
      ...(source.side === THREE.DoubleSide ? { doubleSided: true } : {}),
      ...(textureUrl ? { textureUrl } : {}),
      ...(textureUrl && source.alphaTest > 0 ? { alphaCutoff: source.alphaTest } : {}),
      ...(textureUrl && source.transparent ? { blendTexture: true } : {}),
    })
    if (textureUrl && map) {
      if (map.matrixAutoUpdate) map.updateMatrix()
      maps.set(index, map)
    }
    paintIds.set(source, index)
    return index
  }
  object.traverse(child => {
    if (!(child instanceof THREE.Mesh) || !(child.geometry instanceof THREE.BufferGeometry)) return
    const g = child.geometry
    const pos = g.getAttribute('position')
    if (!pos) return
    const n = g.index?.count ?? pos.count
    const copies = child instanceof THREE.InstancedMesh ? child.count : 1
    if (pos.itemSize < 3 || !Number.isInteger(pos.count) || n % 3 || !Number.isInteger(copies) || copies < 0 ||
        (child instanceof THREE.InstancedMesh && copies > child.instanceMatrix.count)) {
      throw new Error('Invalid triangle or instance buffer.')
    }
    if (!copies || !n) return
    vertices += pos.count * copies
    corners += n * copies
    if (vertices * 24 + corners * (images?.size ? 14 : retainColors ? 6 : 4) > MESH_BUFFER_BYTES) {
      throw new Error('Expanded mesh buffers exceed the 256 MiB conversion budget. Split the model into parts.')
    }
    meshes.push(child)
  })
  if (!corners) throw new Error('The file contains no triangle geometry.')
  const positions = new Float64Array(vertices * 3)
  const indices = new Uint32Array(corners)
  const paint = retainColors ? new Uint32Array(corners / 3) : undefined
  const uvs = images?.size ? new Float32Array(corners * 2) : undefined
  const uv = new THREE.Vector2()
  const transform = new THREE.Matrix4()
  const point = new THREE.Vector3()
  let vertex = 0, corner = 0
  for (const mesh of meshes) {
    const instance = mesh instanceof THREE.InstancedMesh ? mesh : null
    const geom = mesh.geometry
    const pos = geom.getAttribute('position')
    const count = geom.index?.count ?? pos.count
    for (let copy = 0; copy < (instance?.count ?? 1); copy++) {
      if (instance) {
        instance.getMatrixAt(copy, transform)
        transform.premultiply(mesh.matrixWorld)
      } else transform.copy(mesh.matrixWorld)
      const mirrored = transform.determinant() < 0
      for (let i = 0; i < pos.count; i++) {
        mesh.getVertexPosition(i, point).applyMatrix4(transform)
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
          throw new Error('Mesh contains non-finite vertex coordinates.')
        }
        point.toArray(positions, (vertex + i) * 3)
      }
      if (paint) {
        if (!Array.isArray(mesh.material)) paint.fill(paintId(mesh.material), corner / 3, (corner + count) / 3)
        else for (const g of geom.groups) {
          const end = Math.min(count, g.start + g.count)
          paint.fill(paintId(mesh.material[g.materialIndex ?? 0]), (corner + g.start) / 3, (corner + end) / 3)
        }
      }
      for (let i = 0; i < count; i++) {
        const k = geom.index ? geom.index.getX(i) : i
        if (!Number.isInteger(k) || k < 0 || k >= pos.count) throw new Error('Mesh contains an invalid triangle index.')
        const dest = mirrored && i % 3 ? i + (i % 3 === 1 ? 1 : -1) : i
        indices[corner + dest] = vertex + k
        if (uvs && paint) {
          const map = maps.get(paint[Math.floor((corner + dest) / 3)])
          if (!map) continue
          const attr = geom.getAttribute(map.channel ? 'uv' + map.channel : 'uv')
          if (!attr || k >= attr.count) throw new Error('Missing texture coordinates for a mapped surface.')
          uv.set(attr.getX(k), attr.getY(k)).applyMatrix3(map.matrix)
          // The editor uses bottom-left texture coordinates. Bake the
          // texture transform before flipping, without wrapping seam values.
          if (!map.flipY) uv.y = 1 - uv.y
          if (!Number.isFinite(uv.x + uv.y)) throw new Error('Invalid texture coordinates.')
          uv.toArray(uvs, (corner + dest) * 2)
        }
      }
      vertex += pos.count
      corner += count
    }
  }
  return { positions, indices, paint, uvs, materials }
}

/** A single random namespace keeps batch IDs unique across documents
 * without generating and storing several hundred thousand 36-byte UUIDs. */
function batchIds() {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  const prefix = '_' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_')
  let next = 0
  return () => prefix + (next++).toString(36)
}

/** Build in isolation. The caller can yield or cancel without exposing a
 * partial definition, and installs exactly one immutable edit on success. */
export function* editableMesh(mesh: TriangleMesh, layerId: string): Generator<number, MeshImport> {
  const { positions, indices, paint, materials } = mesh
  // Even before welding, every surviving triangle needs at least one face.
  if (indices.length / 3 > EDITABLE_RECORDS) throw new MeshBudgetError()
  const vertices: Record<string, Vertex> = {}
  const edges: Record<string, Edge> = {}
  const faces: Record<string, Face> = {}
  const vertexIds: string[] = []
  const welded = new Map<string, number>()
  const remap = new Uint32Array(positions.length / 3)
  const unique = new Set<number>()
  const unpainted = new Set<string>()
  const newId = batchIds()
  let records = 0, triangles = 0

  const vertex = (index: number) => {
    if (remap[index]) return remap[index] - 1
    const i = index * 3
    const x = positions[i], y = positions[i + 1], z = positions[i + 2]
    // Work at sub-micron resolution in inches. Do not apply a fixed area
    // cutoff to fine detail (e.g. a small CAD model or a unitless OBJ).
    const key = Math.round(x * 1e6) + ',' + Math.round(y * 1e6) + ',' + Math.round(z * 1e6)
    const canonical = welded.get(key) ?? index
    if (canonical === index) welded.set(key, index)
    remap[index] = canonical + 1
    return canonical
  }
  const addVertex = (index: number): string => {
    const known = vertexIds[index]
    if (known) return known
    const id = newId()
    const i = index * 3
    vertices[id] = { id, x: positions[i], y: positions[i + 1], z: positions[i + 2] }
    vertexIds[index] = id
    records++
    return id
  }
  const stride = remap.length
  const addEdge = (a: number, b: number) => {
    const key = a < b ? a * stride + b : b * stride + a
    if (unique.has(key)) return
    unique.add(key)
    const id = newId()
    edges[id] = { id, v1: vertexIds[a], v2: vertexIds[b], layerId, soft: false, smooth: false, hidden: false }
    records++
  }
  const pa = new THREE.Vector3(), ab = new THREE.Vector3(), ac = new THREE.Vector3()
  for (let i = 0; i < indices.length; i += 3) {
    if (i && i % (CHUNK * 3) === 0) yield i / indices.length
    const a = vertex(indices[i]), b = vertex(indices[i + 1]), c = vertex(indices[i + 2])
    if (a === b || b === c || c === a) continue
    pa.fromArray(positions, a * 3)
    ab.fromArray(positions, b * 3).sub(pa)
    ac.fromArray(positions, c * 3).sub(pa)
    const normal = ab.cross(ac)
    const length = normal.length()
    if (!Number.isFinite(length)) throw new Error('Mesh coordinates are out of range.')
    if (length === 0) continue
    normal.divideScalar(length)
    // The editor already renders both sides. Some OBJ exporters emit a
    // reversed duplicate, causing z-fighting and non-manifold adjacency.
    // Distinct painted sides can be intentional, so retain those.
    if (!paint?.[i / 3]) {
      const min = Math.min(a, b, c), max = Math.max(a, b, c)
      const key = min + ',' + (a + b + c - min - max) + ',' + max
      if (unpainted.has(key)) continue
      unpainted.add(key)
    }
    const va = addVertex(a), vb = addVertex(b), vc = addVertex(c)
    addEdge(a, b)
    addEdge(b, c)
    addEdge(c, a)
    if (++records > EDITABLE_RECORDS) throw new MeshBudgetError()
    const id = newId()
    const mat = paint ? materials[paint[i / 3] - 1] : undefined
    faces[id] = {
      id, vertices: [va, vb, vc], normal: [normal.x, normal.y, normal.z],
      materialId: mat?.id ?? null,
      ...(mat?.textureUrl && mesh.uvs ? { uvs: Array.from(mesh.uvs.subarray(i * 2, i * 2 + 6)) } : {}),
      layerId, hidden: false, reversed: false,
    }
    triangles++
  }
  if (!triangles) throw new Error('The file contains no usable (non-degenerate) triangles.')
  return { geometry: { vertices, edges, faces, instances: {} }, materials, triangles }
}

export function importMeshSync(mesh: TriangleMesh, layerId: string): MeshImport {
  const steps = editableMesh(mesh, layerId)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

/** Modern browsers use a prioritized continuation. Yield through a timer
 * on browsers without the Scheduling API. */
export async function importMesh(
  mesh: TriangleMesh, layerId: string, checkpoint: (fraction: number) => void,
): Promise<MeshImport> {
  const steps = editableMesh(mesh, layerId)
  const { scheduler } = globalThis as typeof globalThis & { scheduler?: { yield?(): Promise<void> } }
  let start = performance.now()
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    if (performance.now() - start < 10) continue
    checkpoint(step.value)
    if (scheduler?.yield) await scheduler.yield()
    else await new Promise(resolve => setTimeout(resolve, 0))
    start = performance.now()
  }
}
