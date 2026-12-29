import * as THREE from 'three'
import type { SceneModel, ComponentInstance, DefinitionGeometry } from '@/types'
import { UNIT_TO_INCHES } from '@/utils/units'
import { assertComponentGraph } from './ComponentGraph'
import { DEFAULT_FACE_COLOR, buildFaceBatches } from './FaceBatches'
import { computeSmoothNormals } from './SoftenEdges'

/**
 * Optional texture support for exporters that can embed images (GLB).
 * Textures decode async — exporters that pass a context must await
 * `Promise.all(ctx.pending)` before parsing the group.
 */
export interface ExportTextureContext {
	cache: Map<string, THREE.Texture>
	pending: Promise<void>[]
}

function getExportTexture(ctx: ExportTextureContext, dataUrl: string): THREE.Texture {
	let texture = ctx.cache.get(dataUrl)
	if (!texture) {
		const tex = new THREE.Texture()
		tex.wrapS = THREE.RepeatWrapping
		tex.wrapT = THREE.RepeatWrapping
		tex.colorSpace = THREE.SRGBColorSpace
		ctx.pending.push(
			new Promise<void>((resolve, reject) => {
				const img = new Image()
				img.onload = () => {
					tex.image = img
					tex.needsUpdate = true
					resolve()
				}
				img.onerror = () => reject(new Error('A material image could not be decoded. Replace or remove the texture before exporting.'))
				img.src = dataUrl
			}),
		)
		ctx.cache.set(dataUrl, tex)
		texture = tex
	}
	return texture
}

type MeshTarget = 'flat' | 'gltf' | 'thumbnail'

/**
 * Build one immutable set of buffers per definition per export. Cloning the
 * node tree shares those buffers and materials, which lets GLTFExporter write
 * repeated components as multiple nodes referencing the same glTF mesh.
 */
function buildMeshes(
	model: SceneModel, source: DefinitionGeometry, instances: Record<string, ComponentInstance>,
	target: MeshTarget, textureCtx?: ExportTextureContext,
): THREE.Group {
	assertComponentGraph(model.componentDefinitions, instances)
	const definitions = new Map<string, THREE.Group>()
	const materials = new Map<string | null, THREE.MeshStandardMaterial>()
	const visible = (entity: { hidden: boolean; layerId: string }) =>
		!entity.hidden && model.layers[entity.layerId]?.visible !== false

	function build(geo: DefinitionGeometry, children: Record<string, ComponentInstance>): THREE.Group {
		const group = new THREE.Group()
		const faces = Object.values(geo.faces).filter(visible)
		const batches = buildFaceBatches(geo, faces, model.materials, computeSmoothNormals(geo))
		for (const { face, geometry } of batches) {
			if (!geometry.index?.count) continue
			let material = materials.get(face.materialId)
			if (!material) {
				const mat = face.materialId ? model.materials[face.materialId] : null
				material = new THREE.MeshStandardMaterial({
					color: new THREE.Color(mat?.color ?? DEFAULT_FACE_COLOR),
					opacity: mat?.opacity ?? 1,
					transparent: (mat?.opacity ?? 1) < 1 || !!mat?.blendTexture,
					alphaTest: mat?.alphaCutoff ?? 0,
					side: THREE.DoubleSide,
				})
				if (textureCtx && mat?.textureUrl) material.map = getExportTexture(textureCtx, mat.textureUrl)
				materials.set(face.materialId, material)
			}
			group.add(new THREE.Mesh(geometry, material))
		}
		for (const instance of Object.values(children)) {
			if (!visible(instance)) continue
			const def = model.componentDefinitions[instance.definitionId]
			if (!def) continue
			const cached = definitions.get(def.id)
			const node = cached ? cached.clone() : build(def.geometry, def.geometry.instances ?? {})
			if (!cached) definitions.set(def.id, node)
			node.name = instance.name || def.name
			node.matrixAutoUpdate = false
			node.matrix.fromArray(instance.transform)
			group.add(node)
		}
		return group
	}

	const root = build(source, instances)
	root.name = 'ThreeMeshModel'
	if (target === 'gltf') root.scale.setScalar(1 / UNIT_TO_INCHES.m)
	root.updateMatrixWorld(true)

	// STL and OBJ bake transforms into coordinates. Correct their triangle
	// winding for mirrored placements without modifying non-mirrored copies.
	// glTF and the thumbnail renderer interpret the node matrix themselves.
	if (target === 'flat') {
		const reversed = new Map<THREE.BufferGeometry, THREE.BufferGeometry>()
		root.traverse(node => {
			if (!(node instanceof THREE.Mesh) || node.matrixWorld.determinant() >= 0) return
			let flipped = reversed.get(node.geometry)
			if (!flipped) {
				flipped = (node.geometry as THREE.BufferGeometry).clone()
				const index = flipped.index!.array
				for (let i = 0; i < index.length; i += 3) {
					const b = index[i + 1]
					index[i + 1] = index[i + 2]
					index[i + 2] = b
				}
				reversed.set(node.geometry, flipped)
			}
			node.geometry = flipped
		})
	}
	return root
}

export function buildExportGroup(
	model: SceneModel, textureCtx?: ExportTextureContext, target: 'flat' | 'gltf' = 'flat',
): THREE.Group {
	return buildMeshes(model, model, model.componentInstances, target, textureCtx)
}

export function buildDefinitionGroup(model: SceneModel, def: { geometry: DefinitionGeometry }): THREE.Group {
	return buildMeshes(model, def.geometry, def.geometry.instances ?? {}, 'thumbnail')
}
