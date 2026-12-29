/**
 * SolidTools (P2.12) — SketchUp-style solid boolean operations on exactly TWO
 * selected component instances (groups are instances too).
 *
 * Semantics mapping (SketchUp Solid Tools; A = FIRST selected, B = SECOND):
 * - Union      → A ∪ B                 (ADDITION(A, B));    A and B consumed.
 * - Subtract   → B − A                 (SUBTRACTION(B, A)); A is the cutter and
 *                                       is DELETED; the result replaces B.
 * - Trim       → B − A                 (SUBTRACTION(B, A)); like Subtract but
 *                                       the cutter A is KEPT; result replaces B.
 * - Intersect  → A ∩ B                 (INTERSECTION(A, B)); A and B consumed.
 *
 * "First/second selected" follows selection order (selection.ids array order —
 * click then Shift+click; marquee order is arbitrary, as in SketchUp).
 *
 * Pipeline: validate both definitions are closed solids (every triangle-soup
 * edge shared by exactly 2 triangles, no nested instances) → triangulate each
 * definition's faces world-transformed by its instance matrix → three-bvh-csg
 * Brush/Evaluator (lazy-imported so the CSG library stays out of the main
 * chunk) → weld the result soup back into a fresh ComponentDefinition
 * (spatial-hash weld in normalized coordinates, per-triangle faces; coplanar-adjacent triangle
 * edges become soft+smooth "hidden diagonals", non-coplanar edges stay
 * visible, dihedral threshold = SoftenEdges.COPLANAR_EPS).
 *
 * Scope (annotated deferrals):
 * - ROOT-LEVEL instances only this pass — running solid tools inside an open
 *   edit context is refused with a status message (per-context operation
 *   deferred, same family as section planes / annotations).
 * - The result is always a Group definition with an identity-transform
 *   instance in world coordinates (definition-local frame = world frame).
 * - Soft/smooth flags of CURVED input surfaces are not propagated through the
 *   CSG — only coplanar diagonals are re-softened (curved-surface softness
 *   re-detection deferred; use Soften Edges afterwards).
 * - No Outer Shell / Split (SketchUp Pro extras).
 */

import * as THREE from 'three'
import type {
	SceneModel,
	ComponentDefinition,
	ComponentInstance,
	DefinitionGeometry,
	Vertex,
	Face,
	Vec3,
} from '@/types'
import { genId } from '@/utils/id'
import { BoundsTree } from '@/core/BoundsTree'
import { garbageCollectDefinitions } from '@/core/GeometryModel'
import { getFaceTriangulation } from '@/core/FaceGeometry'
import { IDENTITY_MAT4, getInstanceDefinition, instanceDisplayName } from '@/core/GroupOperations'
import { buildEdgeFaceMap, dihedralBetween, COPLANAR_EPS, edgeKey } from '@/core/SoftenEdges'
import { useSceneStore } from '@/store/sceneStore'
import { isSceneCurrent } from '@/store/sceneRevision'
import { useToolStore } from '@/store/toolStore'

export type SolidOp = 'union' | 'subtract' | 'trim' | 'intersect'

export const SOLID_OP_LABELS: Record<SolidOp, string> = {
	union: 'Union',
	subtract: 'Subtract',
	trim: 'Trim',
	intersect: 'Intersect',
}

const RESULT_NAMES: Record<SolidOp, string> = {
	union: 'Union',
	subtract: 'Difference',
	trim: 'Difference',
	intersect: 'Intersection',
}

// The clipped coordinates are in [-1, 1]. Allow eight Float32 epsilons
// for roundoff without losing small features on physically small models.
const WELD_TOLERANCE = 2 ** -20
interface CsgFrame {
	origin: THREE.Vector3
	scale: number
}

// ─── Selection eligibility ───────────────────────────────────────────────────

/**
 * The [first, second] selected ROOT instance ids when the current selection is
 * exactly two root-level component instances (and no edit context is open);
 * null otherwise. Drives menu enablement AND the operation's input order.
 */
export function getSolidToolPair(): [string, string] | null {
	const s = useSceneStore.getState()
	if (s.editingPath.length > 0) return null
	const ids = s.selection.ids
	if (ids.length !== 2) return null
	if (!s.model.componentInstances[ids[0]] || !s.model.componentInstances[ids[1]]) return null
	return [ids[0], ids[1]]
}

// ─── Solid (manifold) check ──────────────────────────────────────────────────

/**
 * SketchUp's "is a solid" rule on our data model: the definition contains
 * nothing but edges and faces (no nested instances), has at least one face,
 * and every face-boundary vertex pair is shared by EXACTLY two faces (closed
 * 2-manifold at the polygon level — triangulation only adds diagonals interior
 * to a face, so the polygon-level check is equivalent and cheaper).
 * Returns null when solid, else a human-readable reason.
 */
export function checkSolidDefinition(def: ComponentDefinition): string | null {
	const geo = def.geometry
	if (Object.keys(geo.instances ?? {}).length > 0) return 'contains nested groups/components'
	const faces = Object.values(geo.faces)
	if (faces.length === 0) return 'contains no faces'
	const edgeFaces = buildEdgeFaceMap(geo)
	for (const [, faceIds] of edgeFaces) {
		if (faceIds.length !== 2) {
			return faceIds.length < 2 ? 'has a hole — an edge borders only one face' : 'has an edge shared by more than two faces'
		}
	}
	// Every edge entity must be a face boundary — a stray dangling edge breaks
	// solidity in SketchUp too.
	for (const e of Object.values(geo.edges)) {
		if (!edgeFaces.has(edgeKey(e.v1, e.v2))) return 'has a dangling edge'
	}
	return null
}

// ─── Model → CSG geometry ────────────────────────────────────────────────────

/**
 * The CSG evaluator interpolates vertex attributes as it splits triangles.
 * Give each triangle three separate corners with the same material index so
 * every fragment, including a new cut wall, retains its source face paint.
 * A single shared material needs no extra attribute.
 */
function instanceToCsgGeometry(
	def: ComponentDefinition,
	instance: ComponentInstance,
	{ origin, scale }: CsgFrame,
	materials: ReadonlyMap<string | null, number>,
	carryUVs: boolean,
): THREE.BufferGeometry | null {
	const matrix = new THREE.Matrix4().fromArray(instance.transform)
	const reflected = matrix.determinant() < 0
	const v = new THREE.Vector3()
	const coords: number[] = []
	const paint: number[] | null = materials.size > 1 ? [] : null
	// The third component distinguishes an explicit (0, 0) from a surface
	// that should still receive the editor's projected texture coordinates.
	const mapped: number[] | null = carryUVs ? [] : null
	for (const face of Object.values(def.geometry.faces)) {
		// Never silently drop a source face when preparing a solid.
		let positions: Vec3[]
		let indices: number[]
		try {
			;({ positions, indices } = getFaceTriangulation(def.geometry, face))
		} catch {
			return null
		}
		if (!indices.length) return null
		const material = materials.get(face.materialId)!
		for (let i = 0; i < indices.length; i++) {
			// The transform is baked into positions, so restore the outward
			// winding here before passing an identity-transform brush to CSG.
			const idx = indices[reflected ? indices.length - 1 - i : i]
			v.set(...positions[idx]).applyMatrix4(matrix).sub(origin).divideScalar(scale)
			coords.push(v.x, v.y, v.z)
			paint?.push(material)
			if (mapped) {
				if (face.uvs?.length === 6 && positions.length === 3) {
					mapped.push(face.uvs[idx * 2], face.uvs[idx * 2 + 1], 1)
				} else mapped.push(0, 0, 0)
			}
		}
	}
	// The output weld cannot recover an input edge whose ends already
	// occupy one cell. With very different scales that can erase an entire
	// operand while leaving a seemingly closed result for the other one.
	const positions = new Float32Array(coords)
	const sameCell = (i: number, j: number) =>
		Math.round(positions[i] / WELD_TOLERANCE) === Math.round(positions[j] / WELD_TOLERANCE) &&
		Math.round(positions[i + 1] / WELD_TOLERANCE) === Math.round(positions[j + 1] / WELD_TOLERANCE) &&
		Math.round(positions[i + 2] / WELD_TOLERANCE) === Math.round(positions[j + 2] / WELD_TOLERANCE)
	for (let i = 0; i < positions.length; i += 9) {
		if (sameCell(i, i + 3) || sameCell(i + 3, i + 6) || sameCell(i + 6, i)) return null
	}
	const geometry = new THREE.BufferGeometry()
	geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
	if (paint) geometry.setAttribute('paint', new THREE.BufferAttribute(new Float32Array(paint), 1))
	if (mapped) geometry.setAttribute('sourceUV', new THREE.BufferAttribute(new Float32Array(mapped), 3))
	return geometry
}

// ─── CSG result → definition geometry ────────────────────────────────────────

/**
 * Convert the CSG result triangle soup back into ThreeMesh definition
 * geometry: weld vertices in the shared clipping frame, then emit
 * one Face per non-degenerate triangle, one Edge per undirected vertex pair.
 * Edges between coplanar triangles (dihedral ≤ COPLANAR_EPS) are marked
 * soft+smooth so triangulation diagonals stay invisible; real (non-coplanar)
 * seam edges stay hard/visible.
 */
function csgGeometryToDefinitionGeometry(
	geometry: THREE.BufferGeometry,
	layerId: string,
	{ origin, scale }: CsgFrame,
	materials: readonly (string | null)[],
): DefinitionGeometry | null | 'non-manifold' {
	const pos = geometry.getAttribute('position')
	if (!pos || pos.count < 3) return null
	const index = geometry.index
	const paint = geometry.getAttribute('paint')
	const mapped = geometry.getAttribute('sourceUV')

	// Work with short local indices while welding and repairing topology.
	// Only a successful result needs permanent document ids.
	const vertices: Record<string, Vertex> = {}
	const faces: Record<string, Face> = {}
	const vertexByKey = new Map<string, string>()
	const welded = new Array<string>(pos.count)
	let faceCount = 0

	const getVertexId = (x: number, y: number, z: number): string => {
		const key = `${Math.round(x / WELD_TOLERANCE)},${Math.round(y / WELD_TOLERANCE)},${Math.round(z / WELD_TOLERANCE)}`
		const existing = vertexByKey.get(key)
		if (existing) return existing
		const id = String(vertexByKey.size)
		vertices[id] = { id, x, y, z }
		vertexByKey.set(key, id)
		return id
	}

	const pa = new THREE.Vector3()
	const pb = new THREE.Vector3()
	const pc = new THREE.Vector3()
	const ab = new THREE.Vector3()
	const ac = new THREE.Vector3()
	const n = new THREE.Vector3()

	const count = index ? index.count : pos.count
	for (let i = 0; i + 2 < count; i += 3) {
		const i0 = index ? index.getX(i) : i
		const i1 = index ? index.getX(i + 1) : i + 1
		const i2 = index ? index.getX(i + 2) : i + 2
		pa.fromBufferAttribute(pos, i0)
		pb.fromBufferAttribute(pos, i1)
		pc.fromBufferAttribute(pos, i2)
		const va = welded[i0] ??= getVertexId(pa.x, pa.y, pa.z)
		const vb = welded[i1] ??= getVertexId(pb.x, pb.y, pb.z)
		const vc = welded[i2] ??= getVertexId(pc.x, pc.y, pc.z)
		if (va === vb || vb === vc || vc === va) continue // degenerate after welding
		n.crossVectors(ab.subVectors(pb, pa), ac.subVectors(pc, pa))
		// Squared cross-product magnitude has units of length to the fourth.
		// A larger area threshold deletes thin, valid fragments of a cut.
		if (n.lengthSq() < WELD_TOLERANCE ** 4) continue
		n.normalize()
		const id = String(faceCount++)
		faces[id] = {
			id,
			vertices: [va, vb, vc],
			normal: [n.x, n.y, n.z],
			materialId: materials[paint ? Math.round(paint.getX(i0)) : 0],
			layerId,
			hidden: false,
			reversed: false,
		}
		if (mapped && mapped.getZ(i0) > 0.5) {
			faces[id].uvs = [
				mapped.getX(i0), mapped.getY(i0),
				mapped.getX(i1), mapped.getY(i1),
				mapped.getX(i2), mapped.getY(i2),
			]
		}
	}
	if (!faceCount) return null

	// Heal T-junctions: CSG clipping leaves vertices that lie mid-edge of a
	// neighboring triangle (the neighbor was split, this one was not), which
	// breaks polygon-level manifoldness (the long edge sees only one face).
	// Insert such vertices into the face loops (splitEdgeAtVertex pattern) so
	// boundary pairs match up again — then the result passes the same solid
	// check the inputs must pass and can feed a follow-up solid operation.
	const edgeFaces = healTJunctions(vertices, faces, faceCount)
	for (const ids of edgeFaces.values()) {
		if (ids.length !== 2 || ids[0] === ids[1]) return 'non-manifold'
	}

	// The records above are private to this conversion. Restore world
	// coordinates and remap all references once before publishing them.
	const result: DefinitionGeometry = { vertices: {}, edges: {}, faces: {}, instances: {} }
	for (const vertex of Object.values(vertices)) {
		vertex.id = genId()
		vertex.x = vertex.x * scale + origin.x
		vertex.y = vertex.y * scale + origin.y
		vertex.z = vertex.z * scale + origin.z
		result.vertices[vertex.id] = vertex
	}
	for (const face of Object.values(faces)) {
		face.id = genId()
		for (let i = 0; i < face.vertices.length; i++) face.vertices[i] = vertices[face.vertices[i]].id
		result.faces[face.id] = face
	}

	// Edges: one per undirected pair; coplanar-adjacent pairs → soft+smooth
	// (hidden triangulation diagonals), everything else a hard visible edge.
	for (const [key, faceIds] of edgeFaces) {
		const split = key.indexOf('|')
		const v1 = vertices[key.slice(0, split)].id
		const v2 = vertices[key.slice(split + 1)].id
		const f1 = faces[faceIds[0]]
		const f2 = faces[faceIds[1]]
		const soften = dihedralBetween(f1.normal, f2.normal) <= COPLANAR_EPS
		const id = genId()
		result.edges[id] = { id, v1, v2, soft: soften, smooth: soften, layerId, hidden: false }
	}

	return result
}

/**
 * Explicit UVs belong to triangle corners. Split a mapped triangle into a
 * fan from the opposite corner, interpolating along its original edge.
 * Keep the winding even when the edge key is reversed. Other affected
 * edges on the same triangle are picked up by the next adjacency pass.
 */
function splitMappedTriangle(
	faces: Record<string, Face>, face: Face, a: string, b: string,
	points: { id: string; t: number }[], nextId: number,
): number {
	const uv = face.uvs!
	const ia = face.vertices.indexOf(a), ib = face.vertices.indexOf(b)
	if (ia < 0 || ib < 0) return nextId
	const forward = (ia + 1) % 3 === ib
	const start = forward ? ia : ib, end = forward ? ib : ia
	const pivot = (end + 1) % 3
	const opposite = face.vertices[pivot]
	if (points.some(p => p.id === opposite)) return nextId
	let left = face.vertices[start]
	const u0 = uv[start * 2], v0 = uv[start * 2 + 1]
	const u1 = uv[end * 2], v1 = uv[end * 2 + 1]
	let u = u0, v = v0
	for (let i = 0; i <= points.length; i++) {
		const point = i === points.length ? null : points[forward ? i : points.length - 1 - i]
		const t = !point ? 1 : forward ? point.t : 1 - point.t
		const right = point?.id ?? face.vertices[end]
		const nextU = u0 * (1 - t) + u1 * t, nextV = v0 * (1 - t) + v1 * t
		const id = i === 0 ? face.id : String(nextId++)
		faces[id] = {
			...face, id, vertices: [left, right, opposite],
			uvs: [u, v, nextU, nextV, uv[pivot * 2], uv[pivot * 2 + 1]],
		}
		left = right
		u = nextU
		v = nextV
	}
	return nextId
}

/**
 * Fix T-junctions in a welded triangle soup, in place: for every boundary
 * vertex pair NOT shared by exactly two faces, find welded vertices lying
 * strictly between its endpoints and insert them (ordered along the segment)
 * into the loops of every face using that pair. Runs a few passes until
 * stable (an inserted vertex can expose another mismatched pair). Only the
 * face loops change, so the same vertex index serves every pass.
 */
function healTJunctions(vertices: Record<string, Vertex>, faces: Record<string, Face>, nextId: number): Map<string, string[]> {
	const EPS = WELD_TOLERANCE
	const tree = new BoundsTree(Object.values(vertices), v => [[v.x, v.y, v.z]])
	const box = new THREE.Box3()
	for (let pass = 0; pass < 8; pass++) {
		const edgeFaces = buildEdgeFaceMap({ vertices, edges: {}, faces })
		let changed = false
		for (const [key, faceIds] of edgeFaces) {
			if (faceIds.length === 2) continue
			const split = key.indexOf('|')
			const va = key.slice(0, split), vb = key.slice(split + 1)
			const a = vertices[va]
			const b = vertices[vb]
			if (!a || !b) continue
			const dx = b.x - a.x
			const dy = b.y - a.y
			const dz = b.z - a.z
			const lenSq = dx * dx + dy * dy + dz * dz
			if (lenSq < EPS * EPS) continue
			// Welded vertices strictly between a and b, ordered by t along ab.
			const onSeg: Array<{ id: string; t: number }> = []
			box.min.set(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z))
			box.max.set(Math.max(a.x, b.x), Math.max(a.y, b.y), Math.max(a.z, b.z))
			box.expandByScalar(EPS)
			for (const v of tree.query(node => node.intersectsBox(box))) {
				if (v.id === va || v.id === vb) continue
				const t = ((v.x - a.x) * dx + (v.y - a.y) * dy + (v.z - a.z) * dz) / lenSq
				if (t <= 0 || t >= 1) continue
				const px = a.x + dx * t - v.x
				const py = a.y + dy * t - v.y
				const pz = a.z + dz * t - v.z
				if (px * px + py * py + pz * pz < EPS * EPS) onSeg.push({ id: v.id, t })
			}
			if (onSeg.length === 0) continue
			onSeg.sort((p, q) => p.t - q.t)
			for (const fid of faceIds) {
				const f = faces[fid]
				if (f.uvs) {
					const next = splitMappedTriangle(faces, f, va, vb, onSeg, nextId)
					if (next !== nextId) changed = true
					nextId = next
					continue
				}
				const loop = f.vertices
				const newLoop: string[] = []
				let inserted = false
				for (let i = 0; i < loop.length; i++) {
					const c = loop[i]
					const d = loop[(i + 1) % loop.length]
					newLoop.push(c)
					if (c === va && d === vb) {
						for (const p of onSeg) newLoop.push(p.id)
						inserted = true
					} else if (c === vb && d === va) {
						for (let j = onSeg.length - 1; j >= 0; j--) newLoop.push(onSeg[j].id)
						inserted = true
					}
				}
				if (inserted) {
					faces[fid] = { ...f, vertices: newLoop }
					changed = true
				}
			}
		}
		// Reuse the stable adjacency map to build the result edges.
		if (!changed) return edgeFaces
	}
	return buildEdgeFaceMap({ vertices, edges: {}, faces })
}

// ─── The operation ───────────────────────────────────────────────────────────

interface SolidToolResult {
	model: SceneModel
	newInstanceId: string
}

/**
 * Pure-ish core (async only for the lazy CSG import): runs `op` on the two
 * instances and returns the new model + result instance id, or a string error.
 */
export async function performSolidOperation(
	model: SceneModel,
	firstId: string,
	secondId: string,
	op: SolidOp,
): Promise<SolidToolResult | string> {
	const instA = model.componentInstances[firstId]
	const instB = model.componentInstances[secondId]
	if (!instA || !instB) return 'Select exactly two solid groups/components.'
	const defA = getInstanceDefinition(model, instA)
	const defB = getInstanceDefinition(model, instB)
	if (!defA || !defB) return 'Select exactly two solid groups/components.'

	const materials = new Map<string | null, number>()
	let carryUVs = false
	const bounds = new THREE.Box3()
	const point = new THREE.Vector3()
	for (const [inst, def] of [
		[instA, defA],
		[instB, defB],
	] as const) {
		const reason = checkSolidDefinition(def)
		if (reason) return `"${instanceDisplayName(model, inst)}" is not a solid (${reason}).`
		const matrix = new THREE.Matrix4().fromArray(inst.transform)
		if (!matrix.determinant()) return 'A solid has a collapsed transform. Both inputs were kept.'
		for (const vertex of Object.values(def.geometry.vertices)) {
			bounds.expandByPoint(point.copy(vertex).applyMatrix4(matrix))
		}
		for (const face of Object.values(def.geometry.faces)) {
			if (!materials.has(face.materialId)) materials.set(face.materialId, materials.size)
			if (face.uvs) carryUVs = true
		}
	}

	// Lazy-import the CSG library (keeps ~150 kB out of the main chunk; same
	// pattern as the exporters and the 3D-text font).
	const { Brush, Evaluator, ADDITION, SUBTRACTION, INTERSECTION } = await import('three-bvh-csg')

	// Center both operands before conversion to Float32. A power-of-two
	// scale gives a common tolerance across units without additional rounding.
	const size = bounds.getSize(point)
	const scale = 2 ** Math.floor(Math.log2(Math.max(size.x, size.y, size.z)))
	if (!Number.isFinite(scale) || scale <= 0) return 'The solids have invalid bounds.'
	const frame = { origin: bounds.getCenter(new THREE.Vector3()), scale }
	const geomA = instanceToCsgGeometry(defA, instA, frame, materials, carryUVs)
	const geomB = instanceToCsgGeometry(defB, instB, frame, materials, carryUVs)
	if (!geomA || !geomB) {
		geomA?.dispose()
		geomB?.dispose()
		return 'A face is degenerate or too small at this scale. Both inputs were kept.'
	}
	try {
		const brushA = new Brush(geomA)
		const brushB = new Brush(geomB)
		brushA.updateMatrixWorld()
		brushB.updateMatrixWorld()

		const evaluator = new Evaluator()
		evaluator.attributes = materials.size > 1 ? ['position', 'paint'] : ['position']
		if (carryUVs) evaluator.attributes.push('sourceUV')
		evaluator.useGroups = false

		// Subtract and Trim compute B − A. Paint follows the original
		// surfaces, including the cutter faces exposed by subtraction.
		const palette = [...materials.keys()]
		const evaluate = () => {
			const result = op === 'union'
				? evaluator.evaluate(brushA, brushB, ADDITION)
				: op === 'intersect'
					? evaluator.evaluate(brushA, brushB, INTERSECTION)
					: evaluator.evaluate(brushB, brushA, SUBTRACTION)
			try {
				return csgGeometryToDefinitionGeometry(result.geometry, instB.layerId, frame, palette)
			} finally {
				result.geometry.dispose()
			}
		}
		let resultGeo = evaluate()
		// Constrained Delaunay clipping recovers some failed splits. It
		// costs more and can fail on different surfaces, so retry selectively.
		if (resultGeo === 'non-manifold' && 'useCDTClipping' in evaluator) {
			evaluator.useCDTClipping = true
			resultGeo = evaluate()
		}
		if (resultGeo === 'non-manifold') return 'The result would not be a closed solid. Both inputs were kept.'
		if (!resultGeo) return 'The result is empty — the solids may not overlap. Operation cancelled.'

		// Build the result definition + identity-transform instance (geometry is
		// already in world coordinates).
		const definitionId = genId()
		const definition: ComponentDefinition = {
			id: definitionId,
			name: RESULT_NAMES[op],
			description: '',
			isGroup: true,
			geometry: resultGeo,
		}
		const newInstanceId = genId()
		const newInstance: ComponentInstance = {
			id: newInstanceId,
			definitionId,
			name: '',
			transform: [...IDENTITY_MAT4],
			layerId: instB.layerId,
			hidden: false,
			locked: false,
		}

		// Consume inputs per the semantics table: Trim keeps the cutter (A);
		// every other operation consumes both.
		const consumed = new Set(op === 'trim' ? [secondId] : [firstId, secondId])
		const componentInstances: Record<string, ComponentInstance> = {}
		for (const [id, inst] of Object.entries(model.componentInstances)) {
			if (!consumed.has(id)) componentInstances[id] = inst
		}
		componentInstances[newInstanceId] = newInstance

		const newModel = garbageCollectDefinitions({
			...model,
			componentDefinitions: { ...model.componentDefinitions, [definitionId]: definition },
			componentInstances,
		})
		return { model: newModel, newInstanceId }
	} finally {
		geomA.dispose()
		geomB.dispose()
	}
}

/**
 * UI entry point (Tools menu / context menu): validates the selection, runs
 * the operation, commits ONE history entry, and reports failures on the
 * status bar (SketchUp's "not a solid" feedback).
 */
export async function runSolidTool(op: SolidOp): Promise<void> {
	const label = SOLID_OP_LABELS[op]
	const setStatus = useToolStore.getState().setStatusText
	const s = useSceneStore.getState()
	if (s.editingPath.length > 0) {
		setStatus(`${label}: Solid tools work at the root level — close the group/component first.`)
		return
	}
	const pair = getSolidToolPair()
	if (!pair) {
		setStatus(`${label}: Selection must be exactly two solid groups/components.`)
		return
	}
	let result: SolidToolResult | string
	try {
		result = await performSolidOperation(s.model, pair[0], pair[1], op)
	} catch (error) {
		console.warn('Solid operation failed', error)
		result = 'The operation failed. Both inputs were kept.'
	}
	if (!isSceneCurrent(s)) {
		setStatus(`${label}: Model or editing context changed. Try the operation again.`)
		return
	}
	if (typeof result === 'string') {
		setStatus(`${label}: ${result}`)
		return
	}
	const store = useSceneStore.getState()
	store.applyModel(result.model)
	store.setSelection([result.newInstanceId])
	store.pushToHistory(label)
	setStatus(`${label}: Done.`)
}
