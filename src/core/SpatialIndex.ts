/**
 * Spatial acceleration structures for the hot geometry
 * paths (vertex welding, edge splitting, per-mousemove inference/raycasting).
 *
 * Each mutable index belongs to one immutable dictionary, keyed by identity.
 * Pure appends extend the index and transfer it to the derived dictionary.
 * Keeping the old key would make a long-lived undo snapshot retain every
 * abandoned drag preview. Returning to an earlier revision rebuilds lazily.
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

/** Keep tiny geometry on the direct scan, without a bounds tree. */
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

/** Pack nearby coordinates without collisions. Far survey coordinates use
 * string keys rather than one overflow list scanned by every weld. */
const VERTEX_KEY_RANGE = 65536
const vertexCellInRange = (i: number): boolean => i >= -VERTEX_KEY_RANGE && i < VERTEX_KEY_RANGE
function vertexCellKey(x: number, y: number, z: number): number | string {
	if (vertexCellInRange(x) && vertexCellInRange(y) && vertexCellInRange(z)) {
		return ((x + VERTEX_KEY_RANGE) * 131072 + (y + VERTEX_KEY_RANGE)) * 131072 + z + VERTEX_KEY_RANGE
	}
	return x + ',' + y + ',' + z
}

// Drawing queries need coarse cells along long segments. When an imported
// part fits in a single cell, refine just that bucket for narrow weld tests.
const DENSE_CELL = 32
const FINE_CELL_SIZE = 1e-3

export class VertexGrid {
	private cells = new Map<number | string, VertexGridEntry[]>()
	private fine = new WeakMap<VertexGridEntry[], VertexGrid>()
	private seq = 0

	constructor(private cellSize = VERTEX_CELL_SIZE) {}

	add(id: string, x: number, y: number, z: number): void {
		this.insert({ id, x, y, z, seq: this.seq++ })
	}

	private insert(entry: VertexGridEntry): void {
		const { x, y, z } = entry
		const cs = this.cellSize
		const key = vertexCellKey(Math.floor(x / cs), Math.floor(y / cs), Math.floor(z / cs))
		const cell = this.cells.get(key)
		if (!cell) this.cells.set(key, [entry])
		else {
			cell.push(entry)
			if (cell.length > DENSE_CELL) this.fine.get(cell)?.insert(entry)
		}
	}

	queryBox(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): VertexGridEntry[] {
		const out: VertexGridEntry[] = []
		this.collect(minX, minY, minZ, maxX, maxY, maxZ, out)
		if (out.length > 1) out.sort((a, b) => a.seq - b.seq)
		return out
	}

	private collect(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, out: VertexGridEntry[]): void {
		const cs = this.cellSize
		const x0 = Math.floor(minX / cs), nx = Math.floor(maxX / cs) - x0 + 1
		const y0 = Math.floor(minY / cs), ny = Math.floor(maxY / cs) - y0 + 1
		const z0 = Math.floor(minZ / cs), nz = Math.floor(maxZ / cs) - z0 + 1
		const refine = cs > FINE_CELL_SIZE && maxX - minX <= FINE_CELL_SIZE &&
			maxY - minY <= FINE_CELL_SIZE && maxZ - minZ <= FINE_CELL_SIZE
		const append = (cell: VertexGridEntry[]) => {
			if (refine && cell.length >= DENSE_CELL) {
				let index = this.fine.get(cell)
				if (!index) {
					index = new VertexGrid(FINE_CELL_SIZE)
					for (const entry of cell) index.insert(entry)
					this.fine.set(cell, index)
				}
				index.collect(minX, minY, minZ, maxX, maxY, maxZ, out)
			} else for (const entry of cell) out.push(entry)
		}
		// Offset iteration also terminates when cell coordinates exceed the
		// safe integer range and incrementing a world coordinate would stall.
		if (nx * ny * nz <= this.cells.size && nx > 0 && ny > 0 && nz > 0 &&
			(nx === 1 || Number.isSafeInteger(x0)) && (ny === 1 || Number.isSafeInteger(y0)) &&
			(nz === 1 || Number.isSafeInteger(z0))) {
			for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) for (let z = 0; z < nz; z++) {
				const cell = this.cells.get(vertexCellKey(x0 + x, y0 + y, z0 + z))
				if (cell) append(cell)
			}
		} else {
			const x1 = Math.floor(maxX / cs), y1 = Math.floor(maxY / cs), z1 = Math.floor(maxZ / cs)
			for (const cell of this.cells.values()) {
				const { x, y, z } = cell[0]
				const ix = Math.floor(x / cs), iy = Math.floor(y / cs), iz = Math.floor(z / cs)
				if (ix >= x0 && ix <= x1 && iy >= y0 && iy <= y1 && iz >= z0 && iz <= z1) append(cell)
			}
		}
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

/** Transfer after pure vertex addition. New vertices must already be indexed. */
export function adoptVertexGrid(oldVertices: Record<string, Vertex>, vertices: Record<string, Vertex>, grid: VertexGrid): void {
	vertexGridCache.delete(oldVertices)
	vertexGridCache.set(vertices, grid)
}

// ─── Edge Vertex-Pair Map ─────────────────────────────────────────────────────
// addEdge/findEdge dedupe by scanning every edge for a matching (v1, v2) pair
// — O(E) per call, O(E²) when building a model edge by edge. This map gives
// O(1) pair lookups with the same WeakMap-by-dict-identity + derived-dict
// adoption pattern as VertexGrid. Entries are first-wins (findEdge returns the
// first match in dict order).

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
export function adoptEdgePairMap(oldEdges: Record<string, Edge>, edges: Record<string, Edge>, map: Map<string, string>): void {
	edgePairCache.delete(oldEdges)
	edgePairCache.set(edges, map)
}

// ─── Vertex → Edge-Ids Adjacency Index ───────────────────────────────────────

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
	vertexEdgesCache.delete(oldEdges)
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
 * covers both up to EDGE_GRID_MAX_EPS; larger tolerances use the full scan.
 */
const EDGE_PAD_ABS = 1e-3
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
	const pad = EDGE_PAD_ABS + Math.sqrt(dx * dx + dy * dy + dz * dz) * EDGE_GRID_MAX_EPS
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

/** Transfer a cached grid after pure edge addition. */
export function adoptEdgeGridWithEdge(
	oldEdges: Record<string, Edge>,
	newEdges: Record<string, Edge>,
	edge: Edge,
	vertices: Record<string, Vertex>,
): void {
	const data = edgeGridCache.get(oldEdges)
	if (!data || data.verticesRef !== vertices) return
	registerEdge(data, edge, vertices)
	edgeGridCache.delete(oldEdges)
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
	if (!(eps >= 0 && eps <= EDGE_GRID_MAX_EPS)) return Object.keys(container.edges)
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
	// Only overflow edges can intersect a query entirely outside the grid.
	if (ix0 >= EDGE_KEY_RANGE || iy0 >= EDGE_KEY_RANGE || iz0 >= EDGE_KEY_RANGE ||
		ix1 < -EDGE_KEY_RANGE || iy1 < -EDGE_KEY_RANGE || iz1 < -EDGE_KEY_RANGE) return data.overflow.slice()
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

/**
 * Canonical rotation/reflection-invariant key for a vertex cycle. (Owned here
 * so GeometryModel can compute keys without importing FaceDetection, which
 * would be circular; FaceDetection re-exports it.)
 */
export function canonicalCycleKey(cycle: string[]): string {
	const forward = leastRotationKey(cycle)
	const backward = leastRotationKey([...cycle].reverse())
	return forward < backward ? forward : backward
}

/** Linear minimum rotation. A mismatch after an equal prefix of length k
 *  eliminates all k+1 starts on the larger side, even for repeated ids. */
function leastRotationKey(ids: string[]): string {
	const n = ids.length
	let a = 0
	let b = 1
	let k = 0
	while (a < n && b < n && k < n) {
		const left = ids[(a + k) % n]
		const right = ids[(b + k) % n]
		if (left === right) {
			k++
			continue
		}
		if (left > right) {
			a += k + 1
			if (a === b) a++
		} else {
			b += k + 1
			if (a === b) b++
		}
		k = 0
	}
	const start = Math.min(a, b)
	// Native model ids are arbitrary strings and may contain separators.
	return JSON.stringify(start === 0 ? ids : ids.slice(start).concat(ids.slice(0, start)))
}

const faceKeyCache = new WeakMap<Record<string, Face>, Map<string, string>>()

function getFaceKeyMap(faces: Record<string, Face>): Map<string, string> {
	let map = faceKeyCache.get(faces)
	if (!map) {
		map = new Map()
		for (const f of Object.values(faces)) {
			const k = canonicalCycleKey(f.vertices)
			if (!map.has(k)) map.set(k, f.id)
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
	if (!map.has(k)) map.set(k, face.id)
	faceKeyCache.delete(oldFaces)
	faceKeyCache.set(newFaces, map)
}

/**
 * First face in the dict whose vertex cycle matches `cycle` (rotation and
 * reflection invariant), or null.
 */
export function findFaceIdByCycle(faces: Record<string, Face>, cycle: string[]): string | null {
	if (cycle.length < 3) return null
	return getFaceKeyMap(faces).get(canonicalCycleKey(cycle)) ?? null
}
