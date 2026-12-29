import { BoxGeometry, Matrix4, Mesh, MeshStandardMaterial, Texture, Vector3 } from 'three'
import { expect, test } from 'vitest'
import { commitLoop } from '@/core/CommitGeometry'
import { deserializeModel, serializeModel } from '@/core/fileFormat'
import { createEmptyModel } from '@/core/GeometryModel'
import { importMeshSync, packMesh } from '@/core/meshImport'
import { pushPullFace } from '@/core/Operations'
import { checkSolidDefinition, performSolidOperation, type SolidOp } from '@/core/SolidTools'
import { FULL_SCAN_LIMIT, isSpatialIndexingEnabled, setSpatialIndexingEnabled } from '@/core/SpatialIndex'
import type { DefinitionGeometry, SceneModel, Vec3 } from '@/types'

const paint = { a: ['color-red', null, 'color-orange'], b: ['color-blue', 'color-purple', 'color-cyan'] }

function operands(offset: Vec3, mirror = false, shift = 0, sides = 4) {
  const points: Vec3[] = sides === 4
    ? [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]]
    : Array.from({ length: sides }, (_, i) => {
      const angle = i * 2 * Math.PI / sides
      return [5 + 5 * Math.cos(angle), 5 + 5 * Math.sin(angle), 0]
    })
  const profile = commitLoop(createEmptyModel(), points)
  const { vertices, edges, faces } = pushPullFace(profile.model, profile.loopFaceId!, 10).model
  const model = createEmptyModel()
  for (const id of ['a', 'b'] as const) {
    const painted = Object.fromEntries(Object.values(faces).map(face => {
      const axis = face.normal.findIndex(v => Math.abs(v) > 0.7)
      return [face.id, { ...face, materialId: paint[id][axis] }]
    }))
    model.componentDefinitions[id] = {
      id, name: id, description: '', isGroup: true,
      geometry: { vertices, edges, faces: painted },
    }
    const position = new Vector3(shift, shift, shift)
    const transform = new Matrix4()
    if (id === 'b') {
      position.add(new Vector3(...offset))
      if (mirror) {
        transform.makeScale(-1, 1, 1)
        position.x += 10
      }
    }
    model.componentInstances[id] = {
      id, definitionId: id, name: '', transform: transform.setPosition(position).toArray(),
      layerId: model.activeLayerId, hidden: false, locked: false,
    }
  }
  return model
}

async function operate(model: SceneModel, op: SolidOp) {
  const result = await performSolidOperation(model, 'a', 'b', op)
  if (typeof result === 'string') throw new Error(result)
  const instances = result.model.componentInstances
  expect(Object.keys(instances)).toHaveLength(op === 'trim' ? 2 : 1)
  if (op === 'trim') expect(instances.a).toBe(model.componentInstances.a)
  const definition = result.model.componentDefinitions[instances[result.newInstanceId].definitionId]
  expect(checkSolidDefinition(definition)).toBeNull()
  return definition.geometry
}

// Sum signed tetrahedra in local coordinates to detect inverted winding.
function volume({ vertices, faces }: DefinitionGeometry, shift = 0) {
  const local = (id: string) => new Vector3().copy(vertices[id]).subScalar(shift)
  let total = 0
  for (const face of Object.values(faces)) {
    const [first, ...rest] = face.vertices.map(local)
    for (let i = 1; i < rest.length; i++) total += first.dot(rest[i - 1].clone().cross(rest[i])) / 6
  }
  return total
}

test.each([
  ['union', 1664], ['intersect', 336], ['subtract', 664], ['trim', 664],
] as const)('%s preserves the originating face paint on split and cut surfaces', async (operation, expected) => {
  // Neither box shares a plane with the other. Each fragment can be traced
  // to one source plane independently of triangle order and normal reversal.
  const offset: Vec3 = [4, 3, 2]
  for (const mirror of [false, true]) {
    const shift = mirror ? 1e8 : 0
    const model = operands(offset, mirror, shift)
    const before = structuredClone(model)
    const result = await operate(model, operation)
    expect(volume(result, shift)).toBeCloseTo(expected, 6)
    for (const face of Object.values(result.faces)) {
      const axis = face.normal.findIndex(v => Math.abs(v) > 0.99)
      const point = result.vertices[face.vertices[0]]
      const coordinate = [point.x, point.y, point.z][axis] - shift
      const source = coordinate === 0 || coordinate === 10 ? 'a' : 'b'
      if (source === 'b') expect([offset[axis], offset[axis] + 10]).toContain(coordinate)
      expect(face.materialId).toBe(paint[source][axis])
    }
    expect(model).toEqual(before)
  }
})

test('a union touching only along an edge preserves both original solids', async () => {
  const model = operands([10, 10, 0])
  const before = structuredClone(model)
  expect(await performSolidOperation(model, 'a', 'b', 'union')).toMatch(/closed solid/)
  expect(model).toEqual(before)
})

// A distinct affine mapping per side. The seams give different UVs to the
// same welded corner, so looking up UVs by vertex id alone would fail.
function uvAt({ x, y, z }: Vector3, axis: number) {
  return [axis + x / 10 + z / 25, y / 10 + z / 10 - x / 15] as const
}

function mapBox(model: SceneModel, id: string) {
  const geometry = new BoxGeometry(10, 10, 10).translate(5, 5, 5)
  const texture = new Texture()
  const material = new MeshStandardMaterial({ map: texture })
  try {
    const uv = geometry.getAttribute('uv')
    for (let i = 0; i < uv.count; i++) {
      const position = new Vector3().fromBufferAttribute(geometry.getAttribute('position'), i)
      const normal = new Vector3().fromBufferAttribute(geometry.getAttribute('normal'), i)
      const axis = normal.toArray().findIndex(n => Math.abs(n) > 0.99)
      uv.setXY(i, ...uvAt(position, axis))
    }
    const packed = packMesh(new Mesh(geometry, material), true, new Map([[texture.source, 'data:image/png;base64,AA==']]))
    const imported = importMeshSync(packed, model.activeLayerId)
    model.componentDefinitions[id].geometry = imported.geometry
    const paint = imported.materials[0]
    model.materials[paint.id] = paint
    return paint.id
  } finally {
    geometry.dispose()
    texture.dispose()
    material.dispose()
  }
}

test.each(['union', 'subtract', 'trim', 'intersect'] as const)(
  '%s interpolates mapped corners and retains outward winding on mirrored and cut walls',
  async operation => {
    const offset: Vec3 = [4, 3, 2]
    const model = operands(offset, true)
    const paintA = mapBox(model, 'a')
    const paintB = mapBox(model, 'b')
    const before = structuredClone(model)
    const result = await operate(model, operation)
    const cutter = operation === 'subtract' || operation === 'trim'
    for (const face of Object.values(result.faces)) {
      expect(face.vertices).toHaveLength(3)
      expect(face.uvs).toHaveLength(6)
      const points = face.vertices.map(id => new Vector3().copy(result.vertices[id]))
      const axis = face.normal.findIndex(n => Math.abs(n) > 0.99)
      const coordinate = points[0].getComponent(axis)
      const fromA = coordinate === 0 || coordinate === 10
      expect(face.materialId).toBe(fromA ? paintA : paintB)
      const lowSide = coordinate === (fromA ? 0 : offset[axis])
      const expected = (lowSide ? -1 : 1) * (fromA && cutter ? -1 : 1)
      expect(face.normal[axis]).toBeCloseTo(expected, 5)
      const [a, b, c] = points
      const winding = b.clone().sub(a).cross(c.clone().sub(a)).normalize()
      expect(winding.getComponent(axis)).toBeCloseTo(expected, 5)
      points.forEach((p, i) => {
        if (!fromA) {
          p.sub(new Vector3(...offset))
          p.x = 10 - p.x
        }
        const [u, v] = uvAt(p, axis)
        expect(face.uvs![i * 2]).toBeCloseTo(u, 5)
        expect(face.uvs![i * 2 + 1]).toBeCloseTo(v, 5)
      })
    }
    expect(model).toEqual(before)
  },
)

test('a mapped cutter leaves the other operand’s projected paint intact', async () => {
  const model = operands([4, 3, 2])
  const cutter = mapBox(model, 'a')
  const result = await operate(model, 'subtract')
  const faces = Object.values(result.faces)
  expect(faces.some(f => f.materialId === cutter)).toBe(true)
  expect(faces.some(f => f.materialId !== cutter)).toBe(true)
  for (const face of faces) expect(!!face.uvs).toBe(face.materialId === cutter)
})

test('welded faces and edges round-trip with permanent ids and face materials', async () => {
  const model = operands([5, 0, 0])
  const result = await performSolidOperation(model, 'a', 'b', 'union')
  if (typeof result === 'string') throw new Error(result)
  const json = serializeModel(result.model, 'Painted union')
  const saved = deserializeModel(json).model
  const id = saved.componentInstances[result.newInstanceId].definitionId
  // JSON normalizes negative zero in face normals.
  expect(saved.componentDefinitions[id].geometry).toEqual(JSON.parse(json).model.componentDefinitions[id].geometry)
  expect(checkSolidDefinition(saved.componentDefinitions[id])).toBeNull()
})

test('an operand below the clipping precision cannot silently disappear', async () => {
  const model = operands([100, 0, 0])
  model.componentInstances.b.transform = new Matrix4().makeScale(1e-6, 1e-6, 1e-6)
    .setPosition(100, 0, 0).toArray()
  const before = structuredClone(model)
  expect(await performSolidOperation(model, 'a', 'b', 'union')).toMatch(/too small/)
  expect(model).toEqual(before)
})

test.each([0.001, 1000])('uniform scaling by %s preserves relative volume', async scale => {
  const model = operands([4, 3, 2])
  for (const instance of Object.values(model.componentInstances)) {
    instance.transform = new Matrix4().makeScale(scale, scale, scale)
      .multiply(new Matrix4().fromArray(instance.transform)).toArray()
  }
  expect(volume(await operate(model, 'union')) / scale ** 3).toBeCloseTo(1664, 2)
})

test('overlapping coaxial prisms recover a closed result with the correct volume', async () => {
  const sides = 32
  const result = await operate(operands([0, 0, 5], false, 0, sides), 'union')
  const area = sides * 25 * Math.sin(2 * Math.PI / sides) / 2
  expect(volume(result)).toBeCloseTo(area * 15, 3)
  expect(Object.values(result.faces).every(face => face.materialId !== undefined)).toBe(true)
})

test('a difficult clipped prism union stays closed and within analytic volume bounds', async () => {
  const sides = 192
  const result = await operate(operands([4, 3, 2], false, 0, sides), 'union')
  // The prism lies between inscribed and circumscribed cylinders. Their
  // centers are 5 apart and they overlap over 8 of the 10 units of height.
  const cylinderUnion = (radius: number) => {
    const overlap = 2 * radius ** 2 * Math.acos(2.5 / radius) - 5 * Math.sqrt(radius ** 2 - 2.5 ** 2)
    return 20 * Math.PI * radius ** 2 - 8 * overlap
  }
  const actual = volume(result)
  expect(actual).toBeGreaterThan(cylinderUnion(5 * Math.cos(Math.PI / sides)))
  expect(actual).toBeLessThan(cylinderUnion(5))
})

test('indexed and full-scan T-junction repair agree on a larger prism union', async () => {
  const model = operands([4, 3, 2], false, 0, 128)
  const indexed = await operate(model, 'union')
  expect(Object.keys(indexed.vertices).length).toBeGreaterThan(FULL_SCAN_LIMIT)
  const initial = isSpatialIndexingEnabled()
  try {
    setSpatialIndexingEnabled(false)
    const scanned = await operate(model, 'union')
    expect(Object.keys(indexed.edges)).toHaveLength(Object.keys(scanned.edges).length)
    expect(volume(indexed)).toBeCloseTo(volume(scanned), 6)
  } finally {
    setSpatialIndexingEnabled(initial)
  }
})
