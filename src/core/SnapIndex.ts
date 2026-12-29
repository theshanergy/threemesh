import * as THREE from 'three'
import type { ComponentInstance, DefinitionGeometry, SceneModel, Vec3 } from '@/types'
import type { Ray } from '@/utils/math3d'
import { polygonNormal, triangulateWithHoles, vec3Dot, vec3Normalize, vec3Sub } from '@/utils/math3d'
import { BoundsTree } from './BoundsTree'
import { getActiveSectionPlane } from './SectionPlanes'

interface SnapPoint {
  id: string
  pos: Vec3
  selectable: boolean
}

export interface SnapEdge {
  id: string
  a: Vec3
  b: Vec3
  selectable: boolean
}

export interface SnapFace {
  id: string
  points: Vec3[]
  holes: Vec3[][]
  normal: Vec3
  selectable: boolean
  /** Only a warped face needs the renderer's local triangulation. */
  triangles?: number[]
  mirrored?: boolean
}

function warped(points: Vec3[], holes: Vec3[][], normal: Vec3): boolean {
  const [x, y, z] = points[0]
  const offPlane = (p: Vec3) => {
    const dx = p[0] - x, dy = p[1] - y, dz = p[2] - z
    return Math.abs(dx * normal[0] + dy * normal[1] + dz * normal[2]) >
      1e-10 * (1 + Math.abs(dx) + Math.abs(dy) + Math.abs(dz))
  }
  return points.some(offPlane) || holes.some(loop => loop.some(offPlane))
}

export interface SnapGeometry {
  points: BoundsTree<SnapPoint>
  segments: BoundsTree<SnapEdge>
  polygons: BoundsTree<SnapFace>
  // Direction inferences apply to the current editing context only.
  edges: SnapEdge[]
  dirGroups?: Array<{ members: number[] }>
  edgeIndexById?: Map<string, number>
}

interface CacheEntry {
  edges: DefinitionGeometry['edges']
  faces: DefinitionGeometry['faces']
  layers: SceneModel['layers']
  hidden: boolean
  geometry: SnapGeometry
}

// One spatial index per immutable geometry, shared by all placements. Don't
// key on the entire document: undo, renaming and changing a transform should
// not retain another copy of a large imported mesh.
const localIndexes = new WeakMap<DefinitionGeometry['vertices'], CacheEntry>()

function geometryFor(source: DefinitionGeometry, layers: SceneModel['layers'], hidden: boolean): SnapGeometry {
  const { vertices, edges, faces } = source
  const cached = localIndexes.get(vertices)
  if (cached && cached.edges === edges && cached.faces === faces && cached.layers === layers && cached.hidden === hidden) {
    return cached.geometry
  }

  // Keep loose vertices snappable. A referenced vertex needs at least one
  // visible owner, and an unlocked visible owner for selection.
  const refs = new Map<string, SnapPoint & { referenced: boolean; visible: boolean }>()
  for (const v of Object.values(vertices)) {
    refs.set(v.id, { id: v.id, pos: [v.x, v.y, v.z], referenced: false, visible: false, selectable: false })
  }
  function reference(id: string, visible: boolean, selectable: boolean) {
    const value = refs.get(id)
    if (!value) return
    value.referenced = true
    value.visible ||= visible
    value.selectable ||= visible && selectable
    return value.pos
  }

  const segments: SnapEdge[] = []
  for (const edge of Object.values(edges)) {
    const layer = layers[edge.layerId]
    const visible = (hidden || !(edge.hidden || edge.soft)) && layer?.visible !== false
    const selectable = !layer?.locked
    const a = reference(edge.v1, visible, selectable)
    const b = reference(edge.v2, visible, selectable)
    if (visible && a && b) segments.push({ id: edge.id, a, b, selectable })
  }

  function resolve(loop: string[], visible: boolean, selectable: boolean): Vec3[] {
    const result: Vec3[] = []
    for (const id of loop) {
      const pos = reference(id, visible, selectable)
      if (pos) result.push(pos)
    }
    return result.length === loop.length && result.length >= 3 ? result : []
  }

  const polygons: SnapFace[] = []
  for (const face of Object.values(faces)) {
    const layer = layers[face.layerId]
    const visible = (hidden || !face.hidden) && layer?.visible !== false
    const selectable = !layer?.locked
    const points = resolve(face.vertices, visible, selectable)
    const holes = face.holes?.map(loop => resolve(loop, visible, selectable)).filter(loop => loop.length) ?? []
    if (visible && points.length && vec3Dot(face.normal, face.normal) > 0.5) {
      const polygon: SnapFace = { id: face.id, points, normal: face.normal, holes, selectable }
      if ((points.length > 3 || holes.length) && warped(points, holes, face.normal)) {
        polygon.triangles = triangulateWithHoles(points, holes, face.normal)
      }
      polygons.push(polygon)
    }
  }

  const points: SnapPoint[] = []
  for (const point of refs.values()) {
    if (!point.referenced) point.selectable = true
    if (point.visible || !point.referenced) points.push(point)
  }
  const geometry: SnapGeometry = {
    points: new BoundsTree(points, point => [point.pos]),
    segments: new BoundsTree(segments, edge => [edge.a, edge.b]),
    polygons: new BoundsTree(polygons, face =>
      face.triangles && face.holes.length ? face.points.concat(face.holes.flat()) : face.points),
    edges: segments,
  }
  localIndexes.set(vertices, { edges, faces, layers, hidden, geometry })
  return geometry
}

interface Placement {
  instanceId?: string
  selectable: boolean
  geometry: SnapGeometry
  matrix?: THREE.Matrix4
  inverse?: THREE.Matrix4
  mirrored?: boolean
}

const identity = new THREE.Matrix4()
let last: { model: SceneModel; hidden: boolean; placements: Placement[] } | undefined

export function clearSnapPlacements(): void {
  last = undefined
}

function placementsFor(model: SceneModel, hidden: boolean): Placement[] {
  if (last?.model === model && last.hidden === hidden) return last.placements
  const local = (source: DefinitionGeometry) => geometryFor(source, model.layers, hidden)
  const placements: Placement[] = [{ geometry: local(model), selectable: true }]
  const path = new Set<string>()
  function visit(instance: ComponentInstance, parent?: Placement) {
    const layer = model.layers[instance.layerId]
    if (layer?.visible === false || (instance.hidden && !hidden)) return
    const def = model.componentDefinitions[instance.definitionId]
    if (!def || path.has(def.id)) return
    const matrix = new THREE.Matrix4().fromArray(instance.transform)
    if (parent?.matrix) matrix.premultiply(parent.matrix)
    // Imported meshes often already use world coordinates. Keep their
    // instance identity for selection while bypassing per-hit transforms.
    const transformed = !matrix.equals(identity)
    const determinant = transformed ? matrix.determinant() : 1
    const placement = {
      instanceId: parent?.instanceId ?? instance.id,
      selectable: parent?.selectable ?? !(instance.locked || layer?.locked),
      geometry: local(def.geometry), matrix: transformed ? matrix : undefined,
      inverse: transformed && determinant !== 0 ? matrix.clone().invert() : undefined,
      mirrored: determinant < 0,
    }
    placements.push(placement)
    if (def.geometry.instances) {
      path.add(def.id)
      for (const child of Object.values(def.geometry.instances)) visit(child, placement)
      path.delete(def.id)
    }
  }
  for (const instance of Object.values(model.componentInstances)) visit(instance)
  last = { model, hidden, placements }
  return placements
}

/** Guides share the camera clip range but stay visible across section cuts. */
export class CameraClip {
  protected readonly projection: THREE.Matrix4
  constructor(camera: THREE.Camera, private readonly cut: ReturnType<typeof getActiveSectionPlane> = null) {
    this.projection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  }

  /** Signed margins against both camera planes and the active section. */
  private depth(p: Vec3, sign: number) {
    const m = this.projection.elements
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15]
    const z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]
    return w + sign * z
  }

  private section(p: Vec3, cut: NonNullable<typeof this.cut>) {
    return vec3Dot(cut.normal, vec3Sub(cut.origin, p))
  }

  visible(p: Vec3, cut = this.cut): boolean {
    return this.depth(p, 1) >= -1e-8 && this.depth(p, -1) >= -1e-8 && (!cut || this.section(p, cut) >= -1e-8)
  }

  /** Clip before projection. A segment straddling the eye plane otherwise
   * projects backwards and attracts clicks on the wrong side of the view. */
  clip(a: Vec3, b: Vec3, cut = this.cut): [Vec3, Vec3] | null {
    let t0 = 0, t1 = 1
    const accept = (da: number, db: number) => {
      if (da < 0 && db < 0) return false
      if (da < 0) t0 = Math.max(t0, da / (da - db))
      if (db < 0) t1 = Math.min(t1, da / (da - db))
      return t0 <= t1
    }
    if (!accept(this.depth(a, 1), this.depth(b, 1)) || !accept(this.depth(a, -1), this.depth(b, -1)) ||
        (cut && !accept(this.section(a, cut), this.section(b, cut)))) return null
    const at = (t: number): Vec3 => [
      a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t,
    ]
    return [t0 === 0 ? a : at(t0), t1 === 1 ? b : at(t1)]
  }
}

/** The screen window, pick ray and distance constraint all query the same
 * local tree. Only shortlisted elements are transformed to world space. */
export class SnapQuery extends CameraClip {
  readonly root: SnapGeometry
  private readonly placements: Placement[]
  private readonly crop: THREE.Matrix4
  private readonly ray: THREE.Ray

  constructor(
    model: SceneModel, hidden: boolean, sectionCuts: boolean, ray: Ray, camera: THREE.Camera,
    width: number, height: number, x: number, y: number, radius: number,
  ) {
    super(camera, sectionCuts ? getActiveSectionPlane(model) : null)
    this.placements = placementsFor(model, hidden)
    this.root = this.placements[0].geometry
    this.ray = new THREE.Ray(new THREE.Vector3(...ray.origin), new THREE.Vector3(...ray.direction))
    // Scale and offset the cursor's pixel rectangle to the full clip volume.
    const r = Math.max(0.001, radius)
    this.crop = new THREE.Matrix4().set(
      width / (2 * r), 0, 0, (width / 2 - x) / r,
      0, height / (2 * r), 0, (y - height / 2) / r,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ).multiply(this.projection)
  }

  forEach(
    picking: boolean,
    visit: (part: Placement, toWorld: (pos: Vec3) => Vec3, near: (box: THREE.Box3) => boolean) => void,
  ) {
    const frustum = new THREE.Frustum()
    const matrix = new THREE.Matrix4()
    const temp = new THREE.Vector3()
    for (const part of this.placements) {
      if (picking && !part.selectable) continue
      const transform = part.matrix
      frustum.setFromProjectionMatrix(transform ? matrix.multiplyMatrices(this.crop, transform) : this.crop)
      const toWorld = (p: Vec3) => transform ? temp.fromArray(p).applyMatrix4(transform).toArray() as Vec3 : p
      visit(part, toWorld, box => frustum.intersectsBox(box))
    }
  }

  /** Project the world-space tolerance slab into local coordinates without
   * normalizing the plane, so nonuniform instance scales retain world units. */
  distanceSlab(part: Placement, start: Vec3, axis: Vec3, distance: number, tolerance: number) {
    const normal = new THREE.Vector4(...axis, -vec3Dot(axis, start) - distance)
    if (part.matrix) normal.applyMatrix4(part.matrix.clone().transpose())
    const { x, y, z, w } = normal
    return ({ min, max }: THREE.Box3) => {
      const center = x * (min.x + max.x) + y * (min.y + max.y) + z * (min.z + max.z) + 2 * w
      const extent = Math.abs(x) * (max.x - min.x) + Math.abs(y) * (max.y - min.y) + Math.abs(z) * (max.z - min.z)
      return Math.abs(center) <= extent + 2 * tolerance
    }
  }

  /** A singular placement can still contain pickable surfaces. Fall back
   * to its exact world-space tests if the local ray cannot be constructed. */
  faces(part: Placement): SnapFace[] {
    const localRay = part.inverse ? this.ray.clone().applyMatrix4(part.inverse) : this.ray
    const polygons = part.geometry.polygons
    if (part.matrix && !part.inverse) return polygons.items
    return polygons.query(box => localRay.intersectsBox(box))
  }

  worldFace(face: SnapFace, { instanceId, matrix, inverse, mirrored }: Placement, toWorld: (pos: Vec3) => Vec3): SnapFace {
    if (instanceId === undefined) return face
    if (!matrix) return { ...face, id: instanceId }
    const points = face.points.map(toWorld)
    // Apply the inverse transpose, as the renderer does. Recomputing a
    // normal from world winding reverses the front of a mirrored instance.
    const m = inverse?.elements
    const [x, y, z] = face.normal
    const normal = m ? vec3Normalize([
      m[0] * x + m[1] * y + m[2] * z,
      m[4] * x + m[5] * y + m[6] * z,
      m[8] * x + m[9] * y + m[10] * z,
    ]) : polygonNormal(points)
    const holes = face.holes.length ? face.holes.map(loop => loop.map(toWorld)) : face.holes
    return { id: instanceId, points, holes, normal, selectable: face.selectable, triangles: face.triangles, mirrored }
  }
}
