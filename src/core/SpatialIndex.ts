/**
 * SpatialIndex (P4.2) — spatial acceleration structures for the hot geometry
 * paths (vertex welding, edge splitting, per-mousemove inference/raycasting).
 *
 * DESIGN — identity-cached, immutable-friendly:
 * The model is immutable-with-structural-sharing (GeometryModel ops spread-copy
 * dicts and replace only changed records), so every index here is cached in a
 * WeakMap keyed by the DICT OBJECT it was built from (the same pattern SceneSync
 * uses for smooth normals post-P4.1). An unchanged dict reuses its index for
 * free; any mutation produces a new dict object, the WeakMap misses, and the
 * index is rebuilt lazily on next use — per-OPERATION rebuild, never per-call.
 *
 * VertexGrid additionally supports DERIVED-DICT ADOPTION: getOrCreateVertex
 * adds the new vertex into the existing grid and re-keys the cache onto the
 * new (superset) dict, so a chain of getOrCreateVertex calls inside one
 * operation (commitLoop / commitChain / paste / copy-move) shares ONE grid
 * that grows incrementally — O(1) amortized per call instead of O(V).
 * Safety: a grid can end up shared by several derived dicts (branched
 * derivations), so it may contain entries whose id is NOT in the dict being
 * queried. Queries therefore only return CANDIDATE ids — callers must verify
 * each candidate against their own dict (existence + position). Entries can
 * never be MISSING for an adopted dict (adoption only happens on pure
 * addition), so verification makes stale extras harmless and false negatives
 * impossible. Any other dict shape (removals, moves) simply misses the cache
 * and rebuilds.
 *
 * A global escape hatch (setSpatialIndexingEnabled) forces the legacy full
 * scans everywhere — kept as a debug/verification tool.
 */

import type { Vertex, Edge, Face, Vec3 } from '@/types'

// ─── Escape Hatch ─────────────────────────────────────────────────────────────

let spatialIndexingEnabled = true

/** Debug/verification escape hatch: force legacy full scans everywhere. */
export function setSpatialIndexingEnabled(on: boolean): void {
	spatialIndexingEnabled = on
}

export function isSpatialIndexingEnabled(): boolean {
	return spatialIndexingEnabled
}

/**
 * Below this many snap entities (points + edges) the inference/raycast paths
 * skip the screen-bucket prefilter and run the exact full scan — small-model
 * behavior stays bit-identical to the pre-P4.2 code, and tiny scenes never
 * pay index-maintenance overhead.
 */
export const FULL_SCAN_LIMIT = 500

// ─── Vertex Hash Grid ─────────────────────────────────────────────────────────

/** Cell size ≈ typical weld/snap distance scale in world inches. */
export const VERTEX_CELL_SIZE = 1

interface VertexGridEntry {
	id: string
	x: number
	y: number
	z: number
	/** Insertion sequence — mirrors Object.values() dict order so "first
	 *  matching vertex wins" behaves exactly like the legacy linear scan. */
	seq: number
}

/** Packed numeric cell keys cover ±VERTEX_KEY_RANGE cells per axis (≈ ±65k
 *  world units at cell size 1); vertices outside land in an overflow list
 *  that every query returns. */
const VERTEX_KEY_RANGE = 65536 // 2^16
const vertexCellKey = (ix: number, iy: number, iz: number): number =>
	((ix + VERTEX_KEY_RANGE) * 131072 + (iy + VERTEX_KEY_RANGE)) * 131072 + (iz + VERTEX_KEY_RANGE)
const vertexCellInRange = (i: number): boolean => i >= -VERTEX_KEY_RANGE && i < VERTEX_KEY_RANGE

export class VertexGrid {
	private cells = new Map<number, VertexGridEntry[]>()
	private overflow: VertexGridEntry[] = []
	private seq = 0

	constructor(private cellSize = VERTEX_CELL_SIZE) {}

	add(id: string, x: number, y: number, z: number): void {
		const cs = this.cellSize
		const ix = Math.floor(x / cs)
		const iy = Math.floor(y / cs)
		const iz = Math.floor(z / cs)
		const entry: VertexGridEntry = { id, x, y, z, seq: this.seq++ }
		if (!Number.isFinite(ix + iy + iz) || !vertexCellInRange(ix) || !vertexCellInRange(iy) || !vertexCellInRange(iz)) {
			this.overflow.push(entry)
			return
		}
		const key = vertexCellKey(ix, iy, iz)
		const arr = this.cells.get(key)
		if (arr) arr.push(entry)
		else this.cells.set(key, [entry])
	}

	/** All entries in cells overlapping the axis-aligned box (plus the
	 *  out-of-range overflow entries), seq-sorted. */
	queryBox(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): VertexGridEntry[] {
		const cs = this.cellSize
		const ix0 = Math.floor(minX / cs)
		const iy0 = Math.floor(minY / cs)
		const iz0 = Math.floor(minZ / cs)
		const ix1 = Math.floor(maxX / cs)
		const iy1 = Math.floor(maxY / cs)
		const iz1 = Math.floor(maxZ / cs)
		const out: VertexGridEntry[] = [...this.overflow]
		for (let ix = ix0; ix <= ix1; ix++) {
			for (let iy = iy0; iy <= iy1; iy++) {
				for (let iz = iz0; iz <= iz1; iz++) {
					if (!vertexCellInRange(ix) || !vertexCellInRange(iy) || !vertexCellInRange(iz)) continue
					const arr = this.cells.get(vertexCellKey(ix, iy, iz))
					if (arr) out.push(...arr)
				}
			}
		}
		if (out.length > 1) out.sort((a, b) => a.seq - b.seq)
		return out
	}
}

const vertexGridCache = new WeakMap<Record<string, Vertex>, VertexGrid>()

/** Grid for a vertices dict — cached by dict identity, built lazily. */
export function getVertexGrid(vertices: Record<string, Vertex>): VertexGrid {
	let grid = vertexGridCache.get(vertices)
	if (!grid) {
		grid = new VertexGrid()
		for (const v of Object.values(vertices)) grid.add(v.id, v.x, v.y, v.z)
		vertexGridCache.set(vertices, grid)
	}
	return grid
}

/**
 * Re-key an existing grid onto a dict DERIVED from the cached one by pure
 * vertex addition (the new vertex must already be grid.add()ed). See the
 * module docstring for why sharing a grid across derived dicts is safe.
 */
export function adoptVertexGrid(derivedDict: Record<string, Vertex>, grid: VertexGrid): void {
	vertexGridCache.set(derivedDict, grid)
}

// ─── Edge Vertex-Pair Map ─────────────────────────────────────────────────────
// addEdge/findEdge dedupe by scanning every edge for a matching (v1, v2) pair
// — O(E) per call, O(E²) when building a model edge by edge. This map gives
// O(1) pair lookups with the same WeakMap-by-dict-identity + derived-dict
// adoption pattern as VertexGrid. Entries are first-wins (findEdge returns the
// first match in dict order). Because a map can be shared by branched derived
// dicts, callers MUST verify the returned id against their own dict; on a
// stale hit they fall back to a linear scan and may overwrite the entry.

export const edgePairKey = (v1: string, v2: string): string => (v1 < v2 ? `${v1}|${v2}` : `${v2}|${v1}`)

const edgePairCache = new WeakMap<Record<string, Edge>, Map<string, string>>()

/** Pair-key → edge-id map for an edges dict — cached by dict identity. */
export function getEdgePairMap(edges: Record<string, Edge>): Map<string, string> {
	let map = edgePairCache.get(edges)
	if (!map) {
		map = new Map()
		for (const e of Object.values(edges)) {
			const k = edgePairKey(e.v1, e.v2)
			if (!map.has(k)) map.set(k, e.id)
		}
		edgePairCache.set(edges, map)
	}
	return map
}

/** Re-key a pair map onto a dict derived by pure edge addition. */
export function adoptEdgePairMap(derivedDict: Record<string, Edge>, map: Map<string, string>): void {
	edgePairCache.set(derivedDict, map)
}

// ─── Vertex → Edge-Ids Adjacency Index ───────────────────────────────────────
// FaceDetection's cycle DFS needs per-vertex neighbor lists; building them
// fresh was an O(E) sweep per detection call. Same identity + adoption
// pattern: values are EDGE IDS so consumers can verify each candidate against
// their own dict (stale ids from branched/shared indexes are skipped).

const vertexEdgesCache = new WeakMap<Record<string, Edge>, Map<string, string[]>>()

/** Vertex id → ids of edges touching it (edge-dict insertion order). */
export function getVertexEdgesIndex(edges: Record<string, Edge>): Map<string, string[]> {
	let map = vertexEdgesCache.get(edges)
	if (!map) {
		map = new Map()
		for (const e of Object.values(edges)) {
			const a = map.get(e.v1)
			if (a) a.push(e.id)
			else map.set(e.v1, [e.id])
			if (e.v2 !== e.v1) {
				const b = map.get(e.v2)
				if (b) b.push(e.id)
				else map.set(e.v2, [e.id])
			}
		}
		vertexEdgesCache.set(edges, map)
	}
	return map
}

/** Adoption hook for addEdge: extend + re-key onto the derived edges dict. */
export function adoptVertexEdgesIndex(
	oldEdges: Record<string, Edge>,
	newEdges: Record<string, Edge>,
	edge: Edge,
): void {
	const map = vertexEdgesCache.get(oldEdges)
	if (!map) return
	const a = map.get(edge.v1)
	if (a) a.push(edge.id)
	else map.set(edge.v1, [edge.id])
	if (edge.v2 !== edge.v1) {
		const b = map.get(edge.v2)
		if (b) b.push(edge.id)
		else map.set(edge.v2, [edge.id])
	}
	vertexEdgesCache.set(newEdges, map)
}

// ─── Edge Bounding-Box Grid ───────────────────────────────────────────────────

/** Coarser than the vertex grid — edges span space. */
const EDGE_CELL_SIZE = 16
/** Edges whose bbox covers more cells than this go to a linear overflow list. */
const EDGE_OVERFLOW_CELLS = 128
/** Packed numeric cell keys cover ±EDGE_KEY_RANGE cells per axis (≈ ±1M world
 *  units at cell size 16, staying within 2^53); anything outside goes to the
 *  overflow list. */
const EDGE_KEY_RANGE = 65536 // 2^16
const edgeCellKey = (ix: number, iy: number, iz: number): number =>
	((ix + EDGE_KEY_RANGE) * 131072 + (iy + EDGE_KEY_RANGE)) * 131072 + (iz + EDGE_KEY_RANGE)
const edgeCellInRange = (i: number): boolean => i >= -EDGE_KEY_RANGE && i < EDGE_KEY_RANGE
/**
 * Registration padding: splitAllEdgesAtVertex's on-segment test accepts points
 * up to eps beyond the segment ends (t ∈ [−eps, 1+eps]), i.e. up to eps·len
 * outside the endpoint bbox, plus the eps distance tolerance itself. The pad
 * covers both with 2× headroom for the default eps = 1e-4; callers passing a
 * larger eps must fall back to the full scan (see EDGE_GRID_MAX_EPS).
 */
const EDGE_PAD_ABS = 1e-3
const EDGE_PAD_REL = 2e-4
export const EDGE_GRID_MAX_EPS = 5e-4

interface EdgeGridData {
	verticesRef: Record<string, Vertex>
	cells: Map<number, string[]>
	overflow: string[]
	seqOf: Map<string, number>
	seq: number
}

const edgeGridCache = new WeakMap<Record<string, Edge>, EdgeGridData>()

function registerEdge(data: EdgeGridData, e: Edge, vertices: Record<string, Vertex>): void {
	const a = vertices[e.v1]
	const b = vertices[e.v2]
	data.seqOf.set(e.id, data.seq++)
	if (!a || !b) return // dangling refs — never split candidates (legacy skip)
	const cs = EDGE_CELL_SIZE
	const dx = b.x - a.x
	const dy = b.y - a.y
	const dz = b.z - a.z
	const pad = EDGE_PAD_ABS + Math.sqrt(dx * dx + dy * dy + dz * dz) * EDGE_PAD_REL
	const ix0 = Math.floor((Math.min(a.x, b.x) - pad) / cs)
	const iy0 = Math.floor((Math.min(a.y, b.y) - pad) / cs)
	const iz0 = Math.floor((Math.min(a.z, b.z) - pad) / cs)
	const ix1 = Math.floor((Math.max(a.x, b.x) + pad) / cs)
	const iy1 = Math.floor((Math.max(a.y, b.y) + pad) / cs)
	const iz1 = Math.floor((Math.max(a.z, b.z) + pad) / cs)
	const count = (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1)
	if (
		count > EDGE_OVERFLOW_CELLS ||
		!edgeCellInRange(ix0) || !edgeCellInRange(ix1) ||
		!edgeCellInRange(iy0) || !edgeCellInRange(iy1) ||
		!edgeCellInRange(iz0) || !edgeCellInRange(iz1)
	) {
		data.overflow.push(e.id)
		return
	}
	for (let ix = ix0; ix <= ix1; ix++) {
		for (let iy = iy0; iy <= iy1; iy++) {
			for (let iz = iz0; iz <= iz1; iz++) {
				const key = edgeCellKey(ix, iy, iz)
				const arr = data.cells.get(key)
				if (arr) arr.push(e.id)
				else data.cells.set(key, [e.id])
			}
		}
	}
}

function buildEdgeGrid(edges: Record<string, Edge>, vertices: Record<string, Vertex>): EdgeGridData {
	const data: EdgeGridData = { verticesRef: vertices, cells: new Map(), overflow: [], seqOf: new Map(), seq: 0 }
	for (const e of Object.values(edges)) registerEdge(data, e, vertices)
	return data
}

/**
 * Adoption hook for addEdge: extend a cached grid with the new edge and
 * re-key it onto the derived edges dict. Queries verify candidates against
 * their own dict (stale entries from removals/branches are skipped there), so
 * sharing an extended grid across derived dicts is safe — MISSING entries
 * cannot occur because adoption only happens on pure addition.
 */
export function adoptEdgeGridWithEdge(
	oldEdges: Record<string, Edge>,
	newEdges: Record<string, Edge>,
	edge: Edge,
	vertices: Record<string, Vertex>,
): void {
	const data = edgeGridCache.get(oldEdges)
	if (!data || data.verticesRef !== vertices) return
	registerEdge(data, edge, vertices)
	edgeGridCache.set(newEdges, data)
}

/**
 * Adoption hook for getOrCreateVertex: pure vertex ADDITION cannot move any
 * existing edge, so a grid built against the old vertices dict stays exact —
 * just re-stamp its vertices reference so the guard keeps passing.
 */
export function refreshEdgeGridVertices(
	edges: Record<string, Edge>,
	oldVertices: Record<string, Vertex>,
	newVertices: Record<string, Vertex>,
): void {
	const data = edgeGridCache.get(edges)
	if (data && data.verticesRef === oldVertices) data.verticesRef = newVertices
}

/**
 * Edge ids whose (padded) bounding box comes near point p — a superset of the
 * edges geometrically containing p within eps. Sorted by edge-dict insertion
 * order so callers process candidates exactly like the legacy full scan.
 * Cached by edges-dict identity, guarded on the vertices-dict identity
 * (positions feed cell placement).
 */
export function edgesNearPoint(
	container: { vertices: Record<string, Vertex>; edges: Record<string, Edge> },
	p: Vec3,
	eps: number,
): string[] {
	let data = edgeGridCache.get(container.edges)
	if (!data || data.verticesRef !== container.vertices) {
		data = buildEdgeGrid(container.edges, container.vertices)
		edgeGridCache.set(container.edges, data)
	}
	const cs = EDGE_CELL_SIZE
	const ix0 = Math.floor((p[0] - eps) / cs)
	const iy0 = Math.floor((p[1] - eps) / cs)
	const iz0 = Math.floor((p[2] - eps) / cs)
	const ix1 = Math.floor((p[0] + eps) / cs)
	const iy1 = Math.floor((p[1] + eps) / cs)
	const iz1 = Math.floor((p[2] + eps) / cs)
	const seen = new Set<string>(data.overflow)
	for (let ix = ix0; ix <= ix1; ix++) {
		for (let iy = iy0; iy <= iy1; iy++) {
			for (let iz = iz0; iz <= iz1; iz++) {
				if (!edgeCellInRange(ix) || !edgeCellInRange(iy) || !edgeCellInRange(iz)) continue
				const arr = data.cells.get(edgeCellKey(ix, iy, iz))
				if (arr) for (const id of arr) seen.add(id)
			}
		}
	}
	const seqOf = data.seqOf
	return [...seen].sort((a, b) => (seqOf.get(a) ?? 0) - (seqOf.get(b) ?? 0))
}

// ─── Face Cycle-Key Map ───────────────────────────────────────────────────────
// findFaceForCycle / cycleAlreadyHasFace scanned EVERY face computing its
// canonical cycle key per query — O(F·deg·log deg) per commit. This caches a
// key → face-ids map per faces dict (WeakMap identity + adoption in addFace).
// Queries verify each candidate id against their own dict AND recompute its
// key (branch-stale entries are skipped); a missing key proves absence since
// entries are never removed and removal-dicts rebuild.

/**
 * Canonical rotation/reflection-invariant key for a vertex cycle. (Owned here
 * so GeometryModel can compute keys without importing FaceDetection, which
 * would be circular; FaceDetection re-exports it.)
 */
export function canonicalCycleKey(cycle: string[]): string {
	// Find all rotations and reflections, take lexicographically smallest
	const variants: string[] = []
	for (let i = 0; i < cycle.length; i++) {
		const rotated = [...cycle.slice(i), ...cycle.slice(0, i)]
		variants.push(rotated.join(','))
		variants.push([...rotated].reverse().join(','))
	}
	return variants.sort()[0]
}

const faceKeyCache = new WeakMap<Record<string, Face>, Map<string, string[]>>()

function getFaceKeyMap(faces: Record<string, Face>): Map<string, string[]> {
	let map = faceKeyCache.get(faces)
	if (!map) {
		map = new Map()
		for (const f of Object.values(faces)) {
			const k = canonicalCycleKey(f.vertices)
			const arr = map.get(k)
			if (arr) arr.push(f.id)
			else map.set(k, [f.id])
		}
		faceKeyCache.set(faces, map)
	}
	return map
}

/** Adoption hook for addFace: extend + re-key onto the derived faces dict. */
export function adoptFaceKeyMap(
	oldFaces: Record<string, Face>,
	newFaces: Record<string, Face>,
	face: Face,
): void {
	const map = faceKeyCache.get(oldFaces)
	if (!map) return
	const k = canonicalCycleKey(face.vertices)
	const arr = map.get(k)
	if (arr) arr.push(face.id)
	else map.set(k, [face.id])
	faceKeyCache.set(newFaces, map)
}

/**
 * First face in the dict whose vertex cycle matches `cycle` (rotation and
 * reflection invariant), or null. O(1) amortized; candidates are verified
 * against the dict so shared/branched maps stay correct.
 */
export function findFaceIdByCycle(faces: Record<string, Face>, cycle: string[]): string | null {
	if (cycle.length < 3) return null
	const key = canonicalCycleKey(cycle)
	const ids = getFaceKeyMap(faces).get(key)
	if (!ids) return null
	for (const id of ids) {
		const f = faces[id]
		if (f && f.vertices.length === cycle.length && canonicalCycleKey(f.vertices) === key) return id
	}
	return null
}

// ─── Screen-Space Bucket Index (per camera pose) ─────────────────────────────
// 2D uniform buckets over projected snap candidates. Built once per camera
// pose (fingerprinted by matrixWorld + projectionMatrix + canvas size) and
// queried per mousemove — turning the per-move O(V+E) screen-distance sweeps
// in computeInference/raycastModelAll into O(candidates-near-cursor).
//
// Correctness contract: query(x, y, r) must return a SUPERSET of the entries
// whose exact screen test could pass within radius r. Guarantees:
// - Points/mids are bucketed by the SAME projection the exact test uses
//   (worldToScreen), so behind-camera mirrored projections stay consistent.
// - Segments are rasterized with an exact 2D supercover walk (every bucket
//   cell the clipped segment passes through), and the 3D closest-point tests
//   project onto the 2D projected segment for fully-in-front edges — cells
//   overlapping the query circle's box therefore cover them.
// - Perspective edges with an endpoint at/behind the camera plane (projection
//   flips), non-finite projections, and over-long walks go to per-category
//   OVERFLOW lists that every query returns.

export const SCREEN_BUCKET_SIZE = 64
/** Segments/points clipped to the canvas rect grown by this many px; anything
 *  fully outside can never pass a snap test at an in-canvas cursor. */
const SCREEN_CLIP_PAD = 128

export interface ScreenBucketQuery {
	points: number[]
	mids: number[]
	segs: number[]
}

export class ScreenBucketIndex {
	private points = new Map<number, number[]>()
	private mids = new Map<number, number[]>()
	private segs = new Map<number, number[]>()
	private overflowPoints: number[] = []
	private overflowMids: number[] = []
	private overflowSegs: number[] = []

	constructor(
		private width: number,
		private height: number,
	) {}

	private key(bx: number, by: number): number {
		// After clipping, bucket coords are small — pack into one integer.
		return (bx + 512) * 65536 + (by + 512)
	}

	private addToMap(map: Map<number, number[]>, bx: number, by: number, idx: number): void {
		const k = this.key(bx, by)
		const arr = map.get(k)
		if (arr) arr.push(idx)
		else map.set(k, [idx])
	}

	private inRect(x: number, y: number): boolean {
		return x >= -SCREEN_CLIP_PAD && x <= this.width + SCREEN_CLIP_PAD && y >= -SCREEN_CLIP_PAD && y <= this.height + SCREEN_CLIP_PAD
	}

	addPoint(idx: number, x: number, y: number): void {
		if (!Number.isFinite(x) || !Number.isFinite(y)) {
			this.overflowPoints.push(idx)
			return
		}
		if (!this.inRect(x, y)) return // can never pass an in-canvas snap test
		this.addToMap(this.points, Math.floor(x / SCREEN_BUCKET_SIZE), Math.floor(y / SCREEN_BUCKET_SIZE), idx)
	}

	addMid(idx: number, x: number, y: number): void {
		if (!Number.isFinite(x) || !Number.isFinite(y)) {
			this.overflowMids.push(idx)
			return
		}
		if (!this.inRect(x, y)) return
		this.addToMap(this.mids, Math.floor(x / SCREEN_BUCKET_SIZE), Math.floor(y / SCREEN_BUCKET_SIZE), idx)
	}

	/** Segment that cannot be safely bucketed (behind-camera flip etc.). */
	addSegmentOverflow(idx: number): void {
		this.overflowSegs.push(idx)
	}

	addSegment(idx: number, x1: number, y1: number, x2: number, y2: number): void {
		if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
			this.overflowSegs.push(idx)
			return
		}
		// Liang-Barsky clip to the padded canvas rect.
		const xmin = -SCREEN_CLIP_PAD
		const ymin = -SCREEN_CLIP_PAD
		const xmax = this.width + SCREEN_CLIP_PAD
		const ymax = this.height + SCREEN_CLIP_PAD
		const dx = x2 - x1
		const dy = y2 - y1
		let t0 = 0
		let t1 = 1
		const clip = (p: number, q: number): boolean => {
			if (p === 0) return q >= 0
			const r = q / p
			if (p < 0) {
				if (r > t1) return false
				if (r > t0) t0 = r
			} else {
				if (r < t0) return false
				if (r < t1) t1 = r
			}
			return true
		}
		if (!clip(-dx, x1 - xmin) || !clip(dx, xmax - x1) || !clip(-dy, y1 - ymin) || !clip(dy, ymax - y1)) return
		const cx1 = x1 + t0 * dx
		const cy1 = y1 + t0 * dy
		const cx2 = x1 + t1 * dx
		const cy2 = y1 + t1 * dy

		// 2D Amanatides–Woo traversal: every bucket cell the segment crosses.
		const cs = SCREEN_BUCKET_SIZE
		let bx = Math.floor(cx1 / cs)
		let by = Math.floor(cy1 / cs)
		const bx2 = Math.floor(cx2 / cs)
		const by2 = Math.floor(cy2 / cs)
		const sdx = cx2 - cx1
		const sdy = cy2 - cy1
		const stepX = sdx > 0 ? 1 : -1
		const stepY = sdy > 0 ? 1 : -1
		let tMaxX = sdx !== 0 ? (((sdx > 0 ? bx + 1 : bx) * cs - cx1) / sdx) : Infinity
		let tMaxY = sdy !== 0 ? (((sdy > 0 ? by + 1 : by) * cs - cy1) / sdy) : Infinity
		const tDeltaX = sdx !== 0 ? Math.abs(cs / sdx) : Infinity
		const tDeltaY = sdy !== 0 ? Math.abs(cs / sdy) : Infinity
		// Hard cap — a clipped segment can cross at most O(w/cs + h/cs) cells.
		let guard = ((xmax - xmin) / cs + (ymax - ymin) / cs + 4) | 0
		for (;;) {
			this.addToMap(this.segs, bx, by, idx)
			if (bx === bx2 && by === by2) break
			if (--guard <= 0) {
				this.overflowSegs.push(idx)
				break
			}
			if (tMaxX < tMaxY) {
				tMaxX += tDeltaX
				bx += stepX
			} else {
				tMaxY += tDeltaY
				by += stepY
			}
		}
	}

	/** Candidate indices near (x, y) within radius r — sorted, deduped, plus
	 *  all overflow entries. Superset of everything an exact test can accept. */
	query(x: number, y: number, r: number): ScreenBucketQuery {
		const cs = SCREEN_BUCKET_SIZE
		const bx0 = Math.floor((x - r) / cs)
		const by0 = Math.floor((y - r) / cs)
		const bx1 = Math.floor((x + r) / cs)
		const by1 = Math.floor((y + r) / cs)
		const collect = (map: Map<number, number[]>, overflow: number[]): number[] => {
			const seen = new Set<number>(overflow)
			for (let bx = bx0; bx <= bx1; bx++) {
				for (let by = by0; by <= by1; by++) {
					const arr = map.get(this.key(bx, by))
					if (arr) for (const i of arr) seen.add(i)
				}
			}
			return [...seen].sort((a, b) => a - b)
		}
		return {
			points: collect(this.points, this.overflowPoints),
			mids: collect(this.mids, this.overflowMids),
			segs: collect(this.segs, this.overflowSegs),
		}
	}
}
