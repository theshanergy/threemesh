/**
 * FaceDetection — automatic face creation when edges form closed planar loops.
 * Called after any edge addition to check if new faces should be created.
 */

import type { SceneModel, Vec3 } from '@/types'
import {
  addEdge,
  addFace,
  findEdge,
  getEdgesForVertex,
  getFacesForVertexPair,
  getVertexPos,
  splitAllEdgesAtVertex,
} from './GeometryModel'
import { arePointsCoplanar, polygonArea, polygonNormal } from '@/utils/math3d'

// ─── Main Entry Point ─────────────────────────────────────────────────────────

/**
 * After adding an edge between v1 and v2, detect if any new planar faces
 * should be created. Returns updated model with any new faces.
 */
export function detectFacesAfterEdge(
  model: SceneModel,
  newEdgeV1: string,
  newEdgeV2: string,
): SceneModel {
  let updatedModel = model

  // Find all cycles that contain this new edge
  const cycles = findCyclesContainingEdge(model, newEdgeV1, newEdgeV2)

  // Sort smallest cycles first (prefer smaller faces)
  cycles.sort((a, b) => cycleArea(model, a) - cycleArea(model, b))

  for (const cycle of cycles) {
    const points = cycle.map(id => getVertexPos(updatedModel, id))
    if (!arePointsCoplanar(points)) continue
    if (!isCycleEnclosed(updatedModel, cycle)) continue
    if (cycleAlreadyHasFace(updatedModel, cycle)) continue

    const [newModel] = addFace(updatedModel, cycle)
    updatedModel = newModel
  }

  return updatedModel
}

// ─── Cycle Finding ────────────────────────────────────────────────────────────

/**
 * Find all simple cycles in the edge graph that contain the edge (v1, v2).
 * Uses DFS. Returns cycles as ordered vertex ID arrays.
 */
function findCyclesContainingEdge(
  model: SceneModel,
  v1: string,
  v2: string,
  maxCycleLen = 32,
): string[][] {
  const cycles: string[][] = []

  // DFS: find paths from v2 back to v1 that don't re-traverse the (v1,v2) edge.
  // The cycle vertex list will be [v1, v2, ...intermediates], so a found cycle
  // of length N means N vertices total (v1 included).
  function dfs(path: string[], visited: Set<string>): void {
    // path already includes v1 at index 0 and v2 at index 1
    if (path.length >= maxCycleLen) return

    const current = path[path.length - 1]
    const neighbors = getConnectedVerticesExcept(model, current)

    for (const neighbor of neighbors) {
      // Skip back along the new edge (v2→v1 direct return)
      if (neighbor === v1 && current === v2) continue

      // Found a cycle back to v1 — need at least 3 vertices total
      if (neighbor === v1 && path.length >= 3) {
        cycles.push([...path])
        continue
      }

      if (neighbor === v1) continue  // too short to form a face
      if (visited.has(neighbor)) continue

      visited.add(neighbor)
      path.push(neighbor)
      dfs(path, visited)
      path.pop()
      visited.delete(neighbor)
    }
  }

  // Start DFS with v1 already in path so cycles include v1
  const visited = new Set<string>([v1, v2])
  dfs([v1, v2], visited)

  // Deduplicate cycles (same cycle in different rotation/reflection)
  return deduplicateCycles(cycles)
}

function getConnectedVerticesExcept(
  model: SceneModel,
  vertexId: string,
): string[] {
  const edges = getEdgesForVertex(model, vertexId)
  return edges.map(e => (e.v1 === vertexId ? e.v2 : e.v1))
}

function deduplicateCycles(cycles: string[][]): string[][] {
  const seen = new Set<string>()
  const result: string[][] = []

  for (const cycle of cycles) {
    const key = canonicalCycleKey(cycle)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(cycle)
    }
  }

  return result
}

function canonicalCycleKey(cycle: string[]): string {
  // Find all rotations and reflections, take lexicographically smallest
  const variants: string[] = []
  for (let i = 0; i < cycle.length; i++) {
    const rotated = [...cycle.slice(i), ...cycle.slice(0, i)]
    variants.push(rotated.join(','))
    variants.push([...rotated].reverse().join(','))
  }
  return variants.sort()[0]
}

// ─── Face Validation ─────────────────────────────────────────────────────────

function cycleArea(model: SceneModel, cycle: string[]): number {
  const points = cycle.map(id => getVertexPos(model, id))
  return polygonArea(points)
}

/**
 * Check if a cycle is actually enclosed (all edges exist in the model).
 */
function isCycleEnclosed(model: SceneModel, cycle: string[]): boolean {
  for (let i = 0; i < cycle.length; i++) {
    const a = cycle[i]
    const b = cycle[(i + 1) % cycle.length]
    if (!findEdge(model, a, b)) return false
  }
  return true
}

/**
 * Check if any existing face exactly matches this cycle.
 */
function cycleAlreadyHasFace(model: SceneModel, cycle: string[]): boolean {
  const key = canonicalCycleKey(cycle)
  return Object.values(model.faces).some(face => {
    const faceKey = canonicalCycleKey(face.vertices)
    return faceKey === key
  })
}

// ─── Face Subdivision ────────────────────────────────────────────────────────

/**
 * When a new edge is drawn across an existing face, split the face into two.
 * Returns model with original face removed and two new faces added.
 */
export function splitFaceWithEdge(
  model: SceneModel,
  faceId: string,
  splitV1: string,
  splitV2: string,
): SceneModel {
  const face = model.faces[faceId]
  if (!face) return model

  const verts = face.vertices
  const idx1 = verts.indexOf(splitV1)
  const idx2 = verts.indexOf(splitV2)

  if (idx1 === -1 || idx2 === -1) return model

  // Check that the two vertices are not adjacent in the cycle
  const n = verts.length
  const fwd = (idx2 - idx1 + n) % n
  const bwd = (idx1 - idx2 + n) % n
  if (fwd <= 1 || bwd <= 1) return model

  // Ensure the splitting edge exists in the model
  let updatedModel = model
  if (!findEdge(updatedModel, splitV1, splitV2)) {
    const [m] = addEdge(updatedModel, splitV1, splitV2, { layerId: face.layerId })
    updatedModel = m
  }

  // Split the vertex loop into two new loops
  let i1 = idx1, i2 = idx2
  if (i1 > i2) [i1, i2] = [i2, i1]

  const loop1 = verts.slice(i1, i2 + 1)
  const loop2 = [...verts.slice(i2), ...verts.slice(0, i1 + 1)]

  // Remove old face
  const { [faceId]: _, ...faces } = updatedModel.faces
  updatedModel = { ...updatedModel, faces }

  // Add two new faces
  if (loop1.length >= 3) {
    const [m1] = addFace(updatedModel, loop1, { materialId: face.materialId, layerId: face.layerId })
    updatedModel = m1
  }
  if (loop2.length >= 3) {
    const [m2] = addFace(updatedModel, loop2, { materialId: face.materialId, layerId: face.layerId })
    updatedModel = m2
  }

  return updatedModel
}

// ─── Detect Subdivisions ─────────────────────────────────────────────────────

/**
 * Check if the new edge's endpoints are both on an existing face boundary,
 * meaning the face should be split.
 *
 * Before checking vertex membership in face loops, this function ensures
 * that any face-boundary edge geometrically containing v1 or v2 has been
 * split so the vertex actually appears in the face's vertex list.
 *
 * Handles ALL matching faces (not just the first), since both vertices
 * may appear on multiple coplanar faces.
 */
export function detectFaceSubdivision(
  model: SceneModel,
  v1: string,
  v2: string,
): SceneModel {
  // Ensure every edge that geometrically contains v1 or v2 is split.
  // This is critical when a vertex was placed on a face boundary edge via
  // snapping, but the caller only split the one edge the inference pointed
  // at — or didn't split any edge at all (e.g. the point came from an
  // on-face snap or an intersection).
  let m = splitAllEdgesAtVertex(model, v1)
  m = splitAllEdgesAtVertex(m, v2)

  // Now scan faces for subdivision candidates.  Because splitting mutates
  // face IDs, we snapshot the current set of ids before iterating.
  let changed = true
  while (changed) {
    changed = false
    const candidateIds = Object.keys(m.faces)
    for (const faceId of candidateIds) {
      const face = m.faces[faceId]
      if (!face) continue

      const hasV1 = face.vertices.includes(v1)
      const hasV2 = face.vertices.includes(v2)
      if (!hasV1 || !hasV2) continue

      // Check they're not adjacent (that would just be a face edge)
      const idx1 = face.vertices.indexOf(v1)
      const idx2 = face.vertices.indexOf(v2)
      const n = face.vertices.length
      const fwd = (idx2 - idx1 + n) % n
      const bwd = (idx1 - idx2 + n) % n
      if (fwd <= 1 || bwd <= 1) continue

      m = splitFaceWithEdge(m, face.id, v1, v2)
      changed = true
      break   // face set mutated — restart scan
    }
  }

  return m
}

// ─── Combined Face Detection ──────────────────────────────────────────────────

/**
 * Full face detection pass after adding edge (v1, v2).
 * 1. Check for face subdivision (splits existing faces crossed by the new edge)
 * 2. Check for new loop faces (fills closed planar loops)
 */
export function runFaceDetection(
  model: SceneModel,
  v1: string,
  v2: string,
): SceneModel {
  // Remember which faces exist before subdivision so we can tell what
  // subdivision added.
  const facesBeforeSplit = new Set(Object.keys(model.faces))
  let m = detectFaceSubdivision(model, v1, v2)

  // Faces created by subdivision — cycle detection should not duplicate them.
  const subdivisionFaceIds = new Set(
    Object.keys(m.faces).filter(id => !facesBeforeSplit.has(id)),
  )

  // Only run cycle detection if subdivision didn’t already create faces
  // covering this edge.  If both v1 and v2 already belong to freshly
  // created subdivision faces sharing the (v1,v2) edge, cycle detection
  // would just re-find the same loops.
  const edgeCoveredBySubdivision = [...subdivisionFaceIds].some(fid => {
    const f = m.faces[fid]
    if (!f) return false
    const verts = f.vertices
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i]
      const b = verts[(i + 1) % verts.length]
      if ((a === v1 && b === v2) || (a === v2 && b === v1)) return true
    }
    return false
  })

  if (!edgeCoveredBySubdivision) {
    m = detectFacesAfterEdge(m, v1, v2)
  }

  return m
}

// ─── Helper: Check Shared Edges ──────────────────────────────────────────────

export function getFaceAdjacentFaces(model: SceneModel, faceId: string): string[] {
  const face = model.faces[faceId]
  if (!face) return []
  const adjacent = new Set<string>()

  for (let i = 0; i < face.vertices.length; i++) {
    const v1 = face.vertices[i]
    const v2 = face.vertices[(i + 1) % face.vertices.length]
    const sharedFaces = getFacesForVertexPair(model, v1, v2)
    for (const sf of sharedFaces) {
      if (sf.id !== faceId) adjacent.add(sf.id)
    }
  }

  return [...adjacent]
}

