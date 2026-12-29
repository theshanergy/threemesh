/**
 * componentThumbnails (P3.9) — small offscreen renders of component
 * definitions for the Components panel.
 *
 * Unlike the P1.8 scene thumbnails (which capture the whole viewport), each
 * definition renders SOLO: a tiny shared offscreen WebGL renderer, a fresh
 * scene with two lights, and a perspective camera fitted to the definition's
 * bounding sphere from a fixed isometric-ish direction. Rendered on demand
 * when the panel asks (panel open), read back as a PNG data URL in the same
 * task. Cache keys include immutable geometry (including nested definitions),
 * layer visibility and materials. A rename or unrelated instance move is free.
 */

import * as THREE from 'three'
import type { SceneModel, DefinitionGeometry } from '@/types'
import { buildDefinitionGroup } from './modelMeshes'

const THUMB_SIZE = 96
const VIEW_DIR = new THREE.Vector3(1, 0.75, 1).normalize()

let sharedRenderer: THREE.WebGLRenderer | null = null

interface Preview {
	url: string
	materials: SceneModel['materials']
	layers: SceneModel['layers']
	children: Map<string, DefinitionGeometry>
}
const cache = new WeakMap<DefinitionGeometry, Preview>()

function dependencies(model: SceneModel, geometry: DefinitionGeometry, children = new Map<string, DefinitionGeometry>()) {
	for (const { definitionId: id } of Object.values(geometry.instances ?? {})) {
		const child = model.componentDefinitions[id]?.geometry
		if (!child || children.has(id)) continue
		children.set(id, child)
		dependencies(model, child, children)
	}
	return children
}

function current(model: SceneModel, preview: Preview): boolean {
	if (model.materials !== preview.materials || model.layers !== preview.layers) return false
	for (const [id, geometry] of preview.children) {
		if (model.componentDefinitions[id]?.geometry !== geometry) return false
	}
	return true
}

function getRenderer(): THREE.WebGLRenderer | null {
	if (sharedRenderer) return sharedRenderer
	try {
		const canvas = document.createElement('canvas')
		canvas.width = THUMB_SIZE
		canvas.height = THUMB_SIZE
		const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
		renderer.setSize(THUMB_SIZE, THUMB_SIZE, false)
		renderer.outputColorSpace = THREE.SRGBColorSpace
		sharedRenderer = renderer
		return renderer
	} catch {
		return null // WebGL unavailable — panel rows render without thumbnails
	}
}

/**
 * PNG data URL preview of a definition, or null when it can't be rendered
 * (empty geometry, WebGL unavailable). Cached per geometry object.
 */
export function getDefinitionThumbnail(model: SceneModel, def: { geometry: DefinitionGeometry }): string | null {
	const cached = cache.get(def.geometry)
	if (cached && current(model, cached)) return cached.url

	const renderer = getRenderer()
	if (!renderer) return null

	const group = buildDefinitionGroup(model, def)
	try {
		const box = new THREE.Box3().setFromObject(group)
		if (box.isEmpty()) return null
		const sphere = box.getBoundingSphere(new THREE.Sphere())
		if (!(sphere.radius > 0)) return null

		const scene = new THREE.Scene()
		scene.add(new THREE.AmbientLight(0xffffff, 0.85))
		const sun = new THREE.DirectionalLight(0xffffff, 1.6)
		sun.position.set(1, 2, 1.5)
		scene.add(sun)
		scene.add(group)

		const fov = 35
		const dist = (sphere.radius / Math.sin(((fov / 2) * Math.PI) / 180)) * 1.08
		const camera = new THREE.PerspectiveCamera(fov, 1, Math.max(dist - sphere.radius * 2, dist / 100), dist + sphere.radius * 4)
		camera.position.copy(sphere.center).addScaledVector(VIEW_DIR, dist)
		camera.lookAt(sphere.center)
		camera.updateProjectionMatrix()

		// Render + read back in the same task (WebGL buffers clear after present).
		renderer.render(scene, camera)
		const url = renderer.domElement.toDataURL('image/png')
		cache.set(def.geometry, { url, materials: model.materials, layers: model.layers, children: dependencies(model, def.geometry) })
		return url
	} catch {
		return null
	} finally {
		// Preview meshes are throwaway — free GPU resources immediately.
		const buffers = new Set<THREE.BufferGeometry>()
		const paints = new Set<THREE.Material>()
		group.traverse((obj) => {
			if (!(obj instanceof THREE.Mesh)) return
			buffers.add(obj.geometry)
			if (Array.isArray(obj.material)) obj.material.forEach(m => paints.add(m))
			else paints.add(obj.material)
		})
		buffers.forEach(geometry => geometry.dispose())
		paints.forEach(material => material.dispose())
	}
}
