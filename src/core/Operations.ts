/**
 * Operations — higher-level geometry operations like push/pull, offset, move.
 */

import type { SceneModel, Face, Vec3 } from '@/types'
import {
  addVertex,
  addEdge,
  addFace,
  removeFace,
  getVertexPos,
  getFaceVertexPositions,
  getEdgesForVertex,
  getFacesForVertexPair,
  moveVertices,
} from './GeometryModel'
import {
  vec3Add,
  vec3Scale,
  vec3Normalize,
  vec3Sub,
  vec3Dot,
  vec3Cross,
  vec3Equal,
  polygonNormal,
} from '@/utils/math3d'

// ─── Push/Pull ────────────────────────────────────────────────────────────────

export interface PushPullResult {
  model: SceneModel
  newFaceId: string
  movedVertexIds: string[]
}

/**
 * Push/pull a face by distance d along its normal.
 * Creates an extrusion (box shape from a flat face).
 */
export function pushPullFace(
  model: SceneModel,
  faceId: string,
  distance: number,
): PushPullResult {
  const face = model.faces[faceId]
  if (!face) throw new Error(`Face ${faceId} not found`)

  const normal = face.normal as Vec3
  const offset = vec3Scale(normal, distance)
  const originalVerts = face.vertices
  const points = getFaceVertexPositions(model, face)

  let m = model
  const newVertexIds: string[] = []

  // Create new vertices offset from original
  for (const pos of points) {
    const newPos = vec3Add(pos, offset)
    const [newModel, newId] = addVertex(m, newPos[0], newPos[1], newPos[2])
    m = newModel
    newVertexIds.push(newId)
  }

  // Create edges for new top face
  for (let i = 0; i < newVertexIds.length; i++) {
    const a = newVertexIds[i]
    const b = newVertexIds[(i + 1) % newVertexIds.length]
    const [newModel] = addEdge(m, a, b, { layerId: face.layerId })
    m = newModel
  }

  // Create side faces for each edge of original face
  for (let i = 0; i < originalVerts.length; i++) {
    const v1 = originalVerts[i]
    const v2 = originalVerts[(i + 1) % originalVerts.length]
    const v3 = newVertexIds[(i + 1) % newVertexIds.length]
    const v4 = newVertexIds[i]

    // Create side edges
    const [m1] = addEdge(m, v1, v4, { layerId: face.layerId })
    m = m1
    const [m2] = addEdge(m, v2, v3, { layerId: face.layerId })
    m = m2

    // Reverse side winding when pulling so normals always point outward.
    const sideVerts = distance > 0 ? [v1, v2, v3, v4] : [v1, v4, v3, v2]
    const [m3] = addFace(m, sideVerts, { materialId: face.materialId, layerId: face.layerId })
    m = m3
  }

  // Create new top face (reversed winding relative to original)
  const [m4, newFaceId] = addFace(
    m,
    distance > 0 ? [...newVertexIds] : [...newVertexIds].reverse(),
    { materialId: face.materialId, layerId: face.layerId },
  )
  m = m4

  // Remove original face (it's now the bottom, enclosed by side faces)
  // Only remove if this is a new extrusion from a flat surface
  // For now, keep the bottom face for solid geometry
  // m = removeFace(m, faceId)

  return { model: m, newFaceId, movedVertexIds: newVertexIds }
}

// ─── Selection Vertex Gathering ────────────────────────────────────────────────────

/** Collect all vertex IDs referenced by the given selection (vertices, edges, faces). */
export function collectVertexIds(model: SceneModel, selectedIds: string[]): Set<string> {
  const vertexIds = new Set<string>()
  for (const id of selectedIds) {
    if (model.vertices[id]) {
      vertexIds.add(id)
    } else if (model.edges[id]) {
      vertexIds.add(model.edges[id].v1)
      vertexIds.add(model.edges[id].v2)
    } else if (model.faces[id]) {
      model.faces[id].vertices.forEach(vid => vertexIds.add(vid))
    }
  }
  return vertexIds
}

// ─── Move ─────────────────────────────────────────────────────────────────────

/**
 * Move selected entities (vertices, edges, faces) by a delta vector.
 */
export function moveSelection(
  model: SceneModel,
  selectedIds: string[],
  delta: Vec3,
): SceneModel {
  const vertexIds = collectVertexIds(model, selectedIds)

  const moves = new Map<string, Vec3>()
  for (const vid of vertexIds) {
    const pos = getVertexPos(model, vid)
    moves.set(vid, vec3Add(pos, delta))
  }

  return moveVertices(model, moves)
}

// ─── Rotate ───────────────────────────────────────────────────────────────────

/**
 * Rotate selected entities around an axis by angle (radians).
 */
export function rotateSelection(
  model: SceneModel,
  selectedIds: string[],
  center: Vec3,
  axis: Vec3,
  angle: number,
): SceneModel {
  const vertexIds = collectVertexIds(model, selectedIds)
  const normalizedAxis = vec3Normalize(axis)
  const moves = new Map<string, Vec3>()

  for (const vid of vertexIds) {
    const pos = getVertexPos(model, vid)
    const rotated = rotatePoint(pos, center, normalizedAxis, angle)
    moves.set(vid, rotated)
  }

  return moveVertices(model, moves)
}

function rotatePoint(point: Vec3, center: Vec3, axis: Vec3, angle: number): Vec3 {
  const p = vec3Sub(point, center)
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const [ax, ay, az] = axis
  // Rodrigues' rotation formula
  const rotated: Vec3 = [
    p[0] * (cos + ax * ax * (1 - cos)) + p[1] * (ax * ay * (1 - cos) - az * sin) + p[2] * (ax * az * (1 - cos) + ay * sin),
    p[0] * (ay * ax * (1 - cos) + az * sin) + p[1] * (cos + ay * ay * (1 - cos)) + p[2] * (ay * az * (1 - cos) - ax * sin),
    p[0] * (az * ax * (1 - cos) - ay * sin) + p[1] * (az * ay * (1 - cos) + ax * sin) + p[2] * (cos + az * az * (1 - cos)),
  ]
  return vec3Add(rotated, center)
}

// ─── Scale ────────────────────────────────────────────────────────────────────

/**
 * Scale selected entities from a center point.
 */
export function scaleSelection(
  model: SceneModel,
  selectedIds: string[],
  center: Vec3,
  scaleX: number,
  scaleY: number,
  scaleZ: number,
): SceneModel {
  const vertexIds = collectVertexIds(model, selectedIds)

  const moves = new Map<string, Vec3>()
  for (const vid of vertexIds) {
    const pos = getVertexPos(model, vid)
    const scaled: Vec3 = [
      center[0] + (pos[0] - center[0]) * scaleX,
      center[1] + (pos[1] - center[1]) * scaleY,
      center[2] + (pos[2] - center[2]) * scaleZ,
    ]
    moves.set(vid, scaled)
  }

  return moveVertices(model, moves)
}

// ─── Offset Face ──────────────────────────────────────────────────────────────

/**
 * Offset a face inward/outward by a given distance.
 * Creates a new inner/outer face.
 */
export function offsetFace(
  model: SceneModel,
  faceId: string,
  distance: number,
): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model

  const verts = face.vertices
  const points = getFaceVertexPositions(model, face)
  const normal = face.normal as Vec3
  const n = verts.length

  // Compute inward-offset vertices
  const offsetPoints: Vec3[] = []
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n]
    const curr = points[i]
    const next = points[(i + 1) % n]

    const d1 = vec3Normalize(vec3Sub(curr, prev))
    const d2 = vec3Normalize(vec3Sub(next, curr))

    const perp1 = vec3Normalize(vec3Cross(d1, normal))
    const perp2 = vec3Normalize(vec3Cross(d2, normal))

    // Average the two perpendicular directions for the corner bisector
    const bisector = vec3Normalize(vec3Add(perp1, perp2))
    const dotP = vec3Dot(bisector, perp1)
    const scaleFactor = dotP < 0.01 ? distance : distance / dotP

    offsetPoints.push(vec3Add(curr, vec3Scale(bisector, scaleFactor)))
  }

  let m = model
  const newVertexIds: string[] = []

  for (const pos of offsetPoints) {
    const [newModel, newId] = addVertex(m, pos[0], pos[1], pos[2])
    m = newModel
    newVertexIds.push(newId)
  }

  // Connect inner vertices
  for (let i = 0; i < n; i++) {
    const [newModel] = addEdge(m, newVertexIds[i], newVertexIds[(i + 1) % n])
    m = newModel
  }

  // Connect inner to outer
  for (let i = 0; i < n; i++) {
    const [newModel] = addEdge(m, verts[i], newVertexIds[i])
    m = newModel
  }

  // Create inner face
  const [m2] = addFace(m, newVertexIds, { materialId: face.materialId, layerId: face.layerId })
  m = m2

  return m
}

/**
 * Full offset: removes the original face, creates ring quads and a new inner face.
 */
export function offsetFaceComplete(
  model: SceneModel,
  faceId: string,
  distance: number,
): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model

  const verts = face.vertices
  const points = getFaceVertexPositions(model, face) as Vec3[]
  const normal = face.normal as Vec3
  const n = verts.length

  const offsetPoints: Vec3[] = []
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n]
    const curr = points[i]
    const next = points[(i + 1) % n]

    const d1 = vec3Normalize(vec3Sub(curr, prev))
    const d2 = vec3Normalize(vec3Sub(next, curr))
    const perp1 = vec3Normalize(vec3Cross(d1, normal))
    const perp2 = vec3Normalize(vec3Cross(d2, normal))
    const bisector = vec3Normalize(vec3Add(perp1, perp2))
    const dotP = vec3Dot(bisector, perp1)
    const scaleFactor = Math.abs(dotP) < 0.01 ? distance : distance / dotP
    offsetPoints.push(vec3Add(curr, vec3Scale(bisector, scaleFactor)))
  }

  let m = model
  const innerIds: string[] = []
  for (const pos of offsetPoints) {
    const [nm, id] = addVertex(m, pos[0], pos[1], pos[2])
    m = nm
    innerIds.push(id)
  }

  // Inner loop edges
  for (let i = 0; i < n; i++) {
    const [nm] = addEdge(m, innerIds[i], innerIds[(i + 1) % n], { layerId: face.layerId })
    m = nm
  }

  // Spoke edges
  for (let i = 0; i < n; i++) {
    const [nm] = addEdge(m, verts[i], innerIds[i], { layerId: face.layerId })
    m = nm
  }

  // Ring faces
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    const [nm] = addFace(m, [verts[i], verts[j], innerIds[j], innerIds[i]], {
      materialId: face.materialId,
      layerId: face.layerId,
    })
    m = nm
  }

  // Inner face
  const [nm2] = addFace(m, [...innerIds], { materialId: face.materialId, layerId: face.layerId })
  m = nm2

  // Remove original face
  m = removeFace(m, faceId)

  return m
}

// ─── Selection Bounds ─────────────────────────────────────────────────────────

export interface BoundingBox {
  min: Vec3
  max: Vec3
  center: Vec3
  size: Vec3
}

export function getSelectionBounds(model: SceneModel, selectedIds: string[]): BoundingBox | null {
  const vertexIds = collectVertexIds(model, selectedIds)
  if (vertexIds.size === 0) return null

  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

  for (const vid of vertexIds) {
    const v = model.vertices[vid]
    if (!v) continue
    minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x)
    minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y)
    minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z)
  }

  const min: Vec3 = [minX, minY, minZ]
  const max: Vec3 = [maxX, maxY, maxZ]
  const center: Vec3 = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
  const size: Vec3 = [maxX - minX, maxY - minY, maxZ - minZ]

  return { min, max, center, size }
}

export function getModelBounds(model: SceneModel): BoundingBox | null {
  const allIds = Object.keys(model.vertices)
  if (allIds.length === 0) return null
  return getSelectionBounds(model, allIds)
}

// ─── Intersect ────────────────────────────────────────────────────────────────

/**
 * Find intersection point of two lines in 3D.
 * Returns null if lines are parallel or don't intersect closely enough.
 */
export function lineLineIntersect(
  p1: Vec3, d1: Vec3,
  p2: Vec3, d2: Vec3,
  eps = 1e-4,
): Vec3 | null {
  // Solve: p1 + t*d1 = p2 + s*d2
  const w = vec3Sub(p1, p2)
  const a = vec3Dot(d1, d1)
  const b = vec3Dot(d1, d2)
  const c = vec3Dot(d2, d2)
  const d = vec3Dot(d1, w)
  const e = vec3Dot(d2, w)
  const denom = a * c - b * b

  if (Math.abs(denom) < eps) return null

  const t = (b * e - c * d) / denom
  const s = (a * e - b * d) / denom

  const p = vec3Add(p1, vec3Scale(d1, t))
  const q = vec3Add(p2, vec3Scale(d2, s))

  if (vec3Sub(p, q).reduce((s, v) => s + v * v, 0) > eps * eps) return null

  const mid = vec3Add(p, q)
  return [mid[0] / 2, mid[1] / 2, mid[2] / 2] as Vec3
}
