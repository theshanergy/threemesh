/**
 * SoftenEdges (P2.11) — soft/smooth edge semantics.
 *
 * SketchUp semantics implemented here:
 * - `soft`   — the edge LINE is hidden from display (the two adjacent faces
 *              read as one surface visually) but the faces stay separate.
 * - `smooth` — shading normal continuity: vertex normals are averaged across
 *              faces connected through smooth edges, so the shared boundary
 *              shades without a crease.
 *
 * The Soften Edges panel and Ctrl+Eraser set BOTH flags together (SketchUp's
 * dialog behavior); the flags stay independently editable in Entity Info.
 *
 * Smooth-shading approximation (renderer support): per-vertex normal =
 * area-weighted average of the face normals of all faces that (a) share the
 * vertex and (b) belong to the same smooth-connected component (union-find
 * over faces, unioned across every `smooth` edge). Faces with no smooth edge
 * keep pure face normals. O(V + E + F·deg) per call.
 */

import type { SceneModel, Edge, Face, Vertex, Vec3 } from '@/types'

/** Any geometry container (root SceneModel or a definition's geometry). */
export interface EdgeGeometrySource {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
}

/** Canonical undirected key for the vertex pair of an edge / face boundary. */
export const edgeKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`)

/** Dihedral angles below this are considered coplanar (≈0.06°). */
export const COPLANAR_EPS = 0.001

/**
 * Map edge key ("vA|vB", sorted) → ids of faces whose boundary contains that
 * vertex pair. One pass over all face loops — O(F·deg).
 */
export function buildEdgeFaceMap(geo: EdgeGeometrySource): Map<string, string[]> {
	const map = new Map<string, string[]>()
	const addLoop = (faceId: string, loop: string[]): void => {
		for (let i = 0; i < loop.length; i++) {
			const k = edgeKey(loop[i], loop[(i + 1) % loop.length])
			const arr = map.get(k)
			if (arr) arr.push(faceId)
			else map.set(k, [faceId])
		}
	}
	for (const f of Object.values(geo.faces)) {
		addLoop(f.id, f.vertices)
		// Hole ring edges border the face too (P0.4) — doughnut caps count
		// their hole boundaries for solid checks and smooth-shading unions.
		for (const hole of f.holes ?? []) addLoop(f.id, hole)
	}
	return map
}

/**
 * Area-weighted (Newell) normal of a face loop — direction follows the loop
 * winding (consistent with the stored face normal), magnitude = polygon area.
 */
function newellNormal(geo: EdgeGeometrySource, face: Face): Vec3 | null {
	let x = 0
	let y = 0
	let z = 0
	const verts = face.vertices
	for (let i = 0; i < verts.length; i++) {
		const a = geo.vertices[verts[i]]
		const b = geo.vertices[verts[(i + 1) % verts.length]]
		if (!a || !b) return null
		x += (a.y - b.y) * (a.z + b.z)
		y += (a.z - b.z) * (a.x + b.x)
		z += (a.x - b.x) * (a.y + b.y)
	}
	return [x / 2, y / 2, z / 2]
}

/** Lookup `${faceId}|${vertexId}` → unit normal overriding the face normal. */
export type SmoothNormalMap = Map<string, Vec3>

/**
 * Compute the smoothed per-face-vertex normals for a geometry container.
 * Only face-vertex pairs that actually smooth (≥2 faces of one smooth
 * component share the vertex) get an entry — everything else keeps the flat
 * face normal via the renderer's default computeVertexNormals.
 *
 * P4.2 NOTE — incremental recompute ATTEMPTED AND REVERTED: a dirty-component
 * variant (identity-diff the dicts, recompute only smooth components touched
 * by changed records, carry clean components' entries from the previous map)
 * was implemented and measured live. It was consistently ~20% SLOWER than the
 * full recompute even in the favorable many-small-components case, because
 * the dominant cost here is the union-find/edge-face/incidence bookkeeping,
 * which cannot be scoped without persistent adjacency indexes, while the
 * carry path pays a map get/set per surviving entry. The effective
 * optimization remains the P4.1 memo in SceneSync (skip the recompute
 * entirely when the vertex/edge/face dicts are reference-equal). True
 * incremental smoothing needs identity-cached adjacency (P4.x, deferred).
 */
export function computeSmoothNormals(geo: EdgeGeometrySource): SmoothNormalMap {
	const map: SmoothNormalMap = new Map()

	// Union-find over face ids, unioned across smooth edges. Only faces that
	// touch a smooth edge ever enter `parent` — a natural component filter.
	const parent = new Map<string, string>()
	const find = (a: string): string => {
		let root = a
		while (parent.get(root) !== root) root = parent.get(root)!
		// Path compression
		let cur = a
		while (parent.get(cur) !== root) {
			const next = parent.get(cur)!
			parent.set(cur, root)
			cur = next
		}
		return root
	}
	const union = (a: string, b: string): void => {
		if (!parent.has(a)) parent.set(a, a)
		if (!parent.has(b)) parent.set(b, b)
		const ra = find(a)
		const rb = find(b)
		if (ra !== rb) parent.set(ra, rb)
	}

	// Imported meshes typically contain only hard edges. Delay the full
	// face adjacency map until an edge actually requests smoothing.
	let edgeFaces: Map<string, string[]> | undefined
	let any = false
	for (const e of Object.values(geo.edges)) {
		if (!e.smooth) continue
		edgeFaces ??= buildEdgeFaceMap(geo)
		const faces = edgeFaces.get(edgeKey(e.v1, e.v2))
		if (!faces || faces.length < 2) continue
		for (let i = 1; i < faces.length; i++) union(faces[0], faces[i])
		any = true
	}
	if (!any) return map

	// Area-weighted normals + vertex → face incidence for faces in components.
	const faceNormal = new Map<string, Vec3>()
	const vertexFaces = new Map<string, string[]>()
	for (const f of Object.values(geo.faces)) {
		if (!parent.has(f.id)) continue // not part of any smooth component
		if (f.vertices.length < 3) continue
		const n = newellNormal(geo, f)
		if (!n) continue
		faceNormal.set(f.id, n)
		for (const vid of f.vertices) {
			const arr = vertexFaces.get(vid)
			if (arr) arr.push(f.id)
			else vertexFaces.set(vid, [f.id])
		}
	}

	// Accumulate per (vertex, component-root) and write the averaged normal
	// back to every participating face-vertex pair.
	for (const [vid, fids] of vertexFaces) {
		if (fids.length < 2) continue
		const groups = new Map<string, string[]>()
		for (const fid of fids) {
			const r = find(fid)
			const arr = groups.get(r)
			if (arr) arr.push(fid)
			else groups.set(r, [fid])
		}
		for (const group of groups.values()) {
			if (group.length < 2) continue
			let x = 0
			let y = 0
			let z = 0
			for (const fid of group) {
				const n = faceNormal.get(fid)
				if (!n) continue
				x += n[0]
				y += n[1]
				z += n[2]
			}
			const len = Math.sqrt(x * x + y * y + z * z)
			if (len < 1e-12) continue
			const n: Vec3 = [x / len, y / len, z / len]
			for (const fid of group) map.set(`${fid}|${vid}`, n)
		}
	}

	return map
}

/**
 * Batch-update edge display flags (soft/smooth/hidden). Returns the SAME
 * model object when nothing actually changes, so callers can skip re-renders.
 */
export function updateEdges(
	model: SceneModel,
	updates: Record<string, Partial<Pick<Edge, 'soft' | 'smooth' | 'hidden'>>>,
): SceneModel {
	let edges = model.edges
	let changed = false
	for (const [id, u] of Object.entries(updates)) {
		const e = model.edges[id]
		if (!e) continue
		const merged: Edge = { ...e, ...u }
		if (merged.soft === e.soft && merged.smooth === e.smooth && merged.hidden === e.hidden) continue
		if (!changed) {
			edges = { ...model.edges }
			changed = true
		}
		edges[id] = merged
	}
	return changed ? { ...model, edges } : model
}

/**
 * SketchUp "Soften Edges" rule: for every edge in scope with EXACTLY two
 * adjacent faces, set soft+smooth when the dihedral angle between the two
 * stored face normals is ≤ threshold (and clear both when it is not).
 * Coplanar edges (angle ≈ 0) only soften when `softenCoplanar` is set.
 * Edges with ≠ 2 adjacent faces are never touched.
 *
 * `edgeIds` null = all edges in the model. Returns [model, changedCount];
 * the model object is unchanged (same reference) when changedCount is 0.
 */
export function softenEdgesByAngle(
	model: SceneModel,
	edgeIds: string[] | null,
	thresholdRad: number,
	softenCoplanar: boolean,
): [SceneModel, number] {
	const edgeFaces = buildEdgeFaceMap(model)
	const ids = edgeIds ?? Object.keys(model.edges)
	let edges = model.edges
	let changed = 0
	for (const id of ids) {
		const e = model.edges[id]
		if (!e) continue
		const adj = edgeFaces.get(edgeKey(e.v1, e.v2))
		if (!adj || adj.length !== 2) continue
		const f1 = model.faces[adj[0]]
		const f2 = model.faces[adj[1]]
		if (!f1 || !f2) continue
		const angle = dihedralBetween(f1.normal as Vec3, f2.normal as Vec3)
		const coplanar = angle <= COPLANAR_EPS
		const soften = angle <= thresholdRad && (softenCoplanar || !coplanar)
		if (e.soft === soften && e.smooth === soften) continue
		if (edges === model.edges) edges = { ...model.edges }
		edges[id] = { ...e, soft: soften, smooth: soften }
		changed++
	}
	return changed > 0 ? [{ ...model, edges }, changed] : [model, 0]
}

/** Angle (radians) between two unit face normals; 0 = coplanar. */
export function dihedralBetween(n1: Vec3, n2: Vec3): number {
	const d = n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2]
	return Math.acos(Math.max(-1, Math.min(1, d)))
}

/**
 * Panel scope stats: of the given edge ids (null = all), how many are
 * eligible (exactly 2 adjacent faces) and how many are currently softened.
 */
export function softenStats(
	model: SceneModel,
	edgeIds: string[] | null,
): { eligible: number; softened: number } {
	const edgeFaces = buildEdgeFaceMap(model)
	const ids = edgeIds ?? Object.keys(model.edges)
	let eligible = 0
	let softened = 0
	for (const id of ids) {
		const e = model.edges[id]
		if (!e) continue
		const adj = edgeFaces.get(edgeKey(e.v1, e.v2))
		if (!adj || adj.length !== 2) continue
		eligible++
		if (e.soft || e.smooth) softened++
	}
	return { eligible, softened }
}
