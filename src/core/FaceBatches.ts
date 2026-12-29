import * as THREE from 'three'
import { getFaceTriangulation } from '@/core/FaceGeometry'
import type { VertexSource } from '@/core/GeometryModel'
import type { SmoothNormalMap } from '@/core/SoftenEdges'
import type { Face, Material, SceneModel, Vec3 } from '@/types'
import { planarFaceUVs } from '@/utils/math3d'
import { DEFAULT_TEXTURE_SCALE } from '@/utils/textureImage'

/** Default shaded front color, shared by unpainted draws and interchange. */
export const DEFAULT_FACE_COLOR = 0x888888

/** The first face represents the common display material for this batch. */
export interface FaceBatch {
	geometry: THREE.BufferGeometry
	face: Face
	ranges: { id: string; start: number; count: number }[]
}

// A front/back mesh pair costs about 4 KiB even with shared buffers. Limit
// that overhead to roughly 8 MiB before switching to spatial pages. In a
// 6 x 5,000-face scene, 128 held edit latency close to 256 while offering
// twice as many depth samples.
const SORTED_FACE_LIMIT = 2048
const TRANSPARENT_PAGE_SIZE = 128
const faceCounts = new WeakMap<SceneModel['faces'], { layers: SceneModel['layers']; showHidden: boolean; count: number }>()

/** Estimate the expanded workload once per stored mesh, including repeated subtrees. */
export function needsTransparentPages(model: SceneModel, showHidden: boolean): boolean {
	const count = (faces: SceneModel['faces']) => {
		const cached = faceCounts.get(faces)
		if (cached?.layers === model.layers && cached.showHidden === showHidden) return cached.count
		let n = 0
		for (const id in faces) {
			const face = faces[id]
			if ((!showHidden && face.hidden) || model.layers[face.layerId]?.visible === false) continue
			if (++n > SORTED_FACE_LIMIT) break
		}
		faceCounts.set(faces, { layers: model.layers, showHidden, count: n })
		return n
	}
	const totals = new Map<string, number>()
	function expanded(instances: SceneModel['componentInstances'], total: number): number {
		if (total > SORTED_FACE_LIMIT) return total
		for (const instance of Object.values(instances)) {
			if ((!showHidden && instance.hidden) || model.layers[instance.layerId]?.visible === false) continue
			const id = instance.definitionId
			let size = totals.get(id)
			if (size === undefined) {
				const geo = model.componentDefinitions[id]?.geometry
				if (!geo) continue
				size = expanded(geo.instances ?? {}, count(geo.faces))
				totals.set(id, size)
			}
			total += size
			if (total > SORTED_FACE_LIMIT) break
		}
		return total
	}
	return expanded(model.componentInstances, count(model.faces)) > SORTED_FACE_LIMIT
}

/** Spread ten bits across a 30-bit Morton code, leaving room for the other two axes. */
function spreadBits(value: number): number {
	let n = value & 1023
	n = (n | (n << 16)) & 0x030000ff
	n = (n | (n << 8)) & 0x0300f00f
	n = (n | (n << 4)) & 0x030c30c3
	return (n | (n << 2)) & 0x09249249
}

/**
 * Three sorts transparent objects by their bounds' centers. In dense override
 * styles approximate this with compact spatial pages, keeping opposing sides
 * and hidden faces separate. Sorting in local space lets all copies reuse the
 * same buffers while Three sorts each transformed page independently.
 */
export function transparentPages(source: VertexSource, faces: readonly Face[]): Face[][] {
	type Entry = { face: Face; x: number; y: number; z: number; key: number }
	const buckets = new Map<number, Entry[]>()
	faceLoop: for (const face of faces) {
		if (face.vertices.length < 3) continue
		let x = 0, y = 0, z = 0
		for (const id of face.vertices) {
			const v = source.vertices[id]
			if (!v) continue faceLoop
			x += v.x
			y += v.y
			z += v.z
		}
		const n = face.normal
		let axis = Math.abs(n[0]) > Math.abs(n[1]) ? 0 : 1
		if (Math.abs(n[2]) > Math.abs(n[axis])) axis = 2
		const direction = axis * 2 + (n[axis] < 0 ? 1 : 0) + (face.hidden ? 6 : 0)
		if (!buckets.has(direction)) buckets.set(direction, [])
		const size = face.vertices.length
		buckets.get(direction)!.push({ face, x: x / size, y: y / size, z: z / size, key: 0 })
	}
	const pages: Face[][] = []
	for (const entries of buckets.values()) {
		if (entries.length > TRANSPARENT_PAGE_SIZE) {
			let minX = Infinity, minY = Infinity, minZ = Infinity
			let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
			for (const { x, y, z } of entries) {
				minX = Math.min(minX, x)
				minY = Math.min(minY, y)
				minZ = Math.min(minZ, z)
				maxX = Math.max(maxX, x)
				maxY = Math.max(maxY, y)
				maxZ = Math.max(maxZ, z)
			}
			const sx = 1023 / (maxX - minX || 1), sy = 1023 / (maxY - minY || 1), sz = 1023 / (maxZ - minZ || 1)
			for (const p of entries) {
				p.key = spreadBits((p.x - minX) * sx) |
					(spreadBits((p.y - minY) * sy) << 1) | (spreadBits((p.z - minZ) * sz) << 2)
			}
			entries.sort((a, b) => a.key - b.key)
		}
		for (let i = 0; i < entries.length; i += TRANSPARENT_PAGE_SIZE) {
			pages.push(entries.slice(i, i + TRANSPARENT_PAGE_SIZE).map(entry => entry.face))
		}
	}
	return pages
}

/**
 * Build indexed buffers directly, without allocating intermediate geometries.
 * Faces retain distinct vertices so hard normals and planar UV seams survive.
 * Triangles inside one face share vertices, including those around holes.
 */
export function buildFaceBatch(
	source: VertexSource,
	faces: readonly Face[],
	material?: Material,
	smoothNormals?: SmoothNormalMap,
): FaceBatch {
	const scaleU = material?.textureScaleU && material.textureScaleU > 0 ? material.textureScaleU : DEFAULT_TEXTURE_SCALE
	const scaleV = material?.textureScaleV && material.textureScaleV > 0 ? material.textureScaleV : DEFAULT_TEXTURE_SCALE
	let capacity = 0
	for (const face of faces) {
		capacity += face.vertices.length
		for (const hole of face.holes ?? []) capacity += hole.length
	}
	const positions = new Float32Array(capacity * 3)
	const uvs = new Float32Array(capacity * 2)
	const indices: number[] = []
	const ranges: FaceBatch['ranges'] = []
	const smooth = smoothNormals?.size ? new Map<number, Vec3>() : null
	let offset = 0
	for (const face of faces) {
		const tri = getFaceTriangulation(source, face)
		ranges.push({ id: face.id, start: indices.length, count: tri.indices.length })
		for (const index of tri.indices) indices.push(offset + index)
		const baked = tri.positions.length === 3 && face.uvs?.length === 6 ? face.uvs : null
		uvs.set(baked ?? planarFaceUVs(tri.positions, face.normal, scaleU, scaleV), offset * 2)
		for (let i = 0; i < tri.positions.length; i++) {
			const point = tri.positions[i]
			positions[offset * 3] = point[0]
			positions[offset * 3 + 1] = point[1]
			positions[offset * 3 + 2] = point[2]
			if (smooth) {
				const normal = smoothNormals!.get(`${face.id}|${tri.vertexIds[i]}`)
				if (normal) smooth.set(offset, normal)
			}
			offset++
		}
	}
	const geometry = new THREE.BufferGeometry()
	// A broken hole loop is skipped by getFaceTriangulation. Trim any unused
	// tail so stray zeroes cannot pull the bounding box toward the origin.
	geometry.setAttribute('position', new THREE.BufferAttribute(positions.subarray(0, offset * 3), 3))
	geometry.setAttribute('uv', new THREE.BufferAttribute(uvs.subarray(0, offset * 2), 2))
	geometry.setIndex(indices)
	geometry.computeVertexNormals()
	if (smooth?.size) {
		const normals = geometry.getAttribute('normal')
		for (const [i, normal] of smooth) normals.setXYZ(i, normal[0], normal[1], normal[2])
	}
	return { geometry, face: faces[0], ranges }
}

/**
 * Group visible faces by material and preserve transparent faces as separate
 * objects for Three's depth sort. Small X-ray and dimmed contexts request
 * this for every face. Dense override styles use transparentPages instead.
 */
export function buildFaceBatches(
	source: VertexSource,
	faces: readonly Face[],
	materials: SceneModel['materials'],
	smoothNormals?: SmoothNormalMap,
	separateFaces = false,
): FaceBatch[] {
	const batches: FaceBatch[] = []
	const opaque = new Map<string | null, Face[]>()
	for (const face of faces) {
		if (face.vertices.length < 3 || face.vertices.some(id => !source.vertices[id])) continue
		const material = face.materialId ? materials[face.materialId] : undefined
		if (separateFaces || face.hidden || (material && material.opacity < 1)) {
			batches.push(buildFaceBatch(source, [face], material, smoothNormals))
			continue
		}
		const group = opaque.get(face.materialId)
		if (group) group.push(face)
		else opaque.set(face.materialId, [face])
	}
	for (const [id, group] of opaque) {
		batches.push(buildFaceBatch(source, group, id ? materials[id] : undefined, smoothNormals))
	}
	return batches
}

/**
 * Selection in the open component must not mutate the definition's shared
 * buffers. For a partial selection, partition the index into two material
 * groups so even alternating selected faces cost just two draws per side.
 * A private clone owns all its attributes and can safely be disposed alone.
 */
export function partitionSelection(batch: FaceBatch, selected: ReadonlySet<string>): THREE.BufferGeometry | 'all' | 'none' {
	if (!selected.size) return 'none'
	if (batch.ranges.length === 1) return selected.has(batch.face.id) ? 'all' : 'none'
	let selectedCount = 0
	const ranges: FaceBatch['ranges'] = []
	for (const range of batch.ranges) {
		if (!selected.has(range.id)) continue
		selectedCount += range.count
		ranges.push(range)
	}
	if (!selectedCount) return 'none'
	const source = batch.geometry.index!
	if (selectedCount === source.count) return 'all'
	const geometry = batch.geometry.clone()
	const dest = geometry.index!.array
	const split = source.count - selectedCount
	// Copy contiguous runs of unselected faces together. A one-face pick on
	// a large mesh then needs at most three typed-array views and copies.
	let cursor = 0
	let next = 0
	let nextSelected = split
	for (const { start, count } of ranges) {
		if (cursor < start) {
			dest.set(source.array.subarray(cursor, start), next)
			next += start - cursor
		}
		cursor = start + count
		dest.set(source.array.subarray(start, cursor), nextSelected)
		nextSelected += count
	}
	if (cursor < source.count) dest.set(source.array.subarray(cursor), next)
	geometry.addGroup(0, split, 0)
	geometry.addGroup(split, selectedCount, 1)
	return geometry
}
