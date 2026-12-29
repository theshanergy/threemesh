import * as THREE from 'three'
import { getFaceTriangulation } from '@/core/FaceGeometry'
import type { VertexSource } from '@/core/GeometryModel'
import type { SmoothNormalMap } from '@/core/SoftenEdges'
import type { Face, Material, SceneModel, Vec3 } from '@/types'
import { planarFaceUVs } from '@/utils/math3d'
import { DEFAULT_TEXTURE_SCALE } from '@/utils/textureImage'

/** All faces in a batch use the same source material. The first represents it. */
export interface FaceBatch {
	geometry: THREE.BufferGeometry
	face: Face
	ranges: { id: string; start: number; count: number }[]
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
 * Group visible faces by material. Transparent and ghost faces need separate
 * objects for Three's depth sort. X-ray and dimmed contexts request this for
 * every face. Callers decide which layers and hidden entities are visible.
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
