/**
 * componentThumbnails (P3.9) — small offscreen renders of component
 * definitions for the Components panel.
 *
 * Unlike the P1.8 scene thumbnails (which capture the whole viewport), each
 * definition renders SOLO: a tiny shared offscreen WebGL renderer, a fresh
 * scene with two lights, and a perspective camera fitted to the definition's
 * bounding sphere from a fixed isometric-ish direction. Rendered on demand
 * when the panel asks (panel open), read back as a PNG data URL in the same
 * task, and cached in a WeakMap keyed by the definition's GEOMETRY object —
 * geometry edits produce a new immutable geometry container (cache miss →
 * re-render), while renames keep the same geometry (cache hit).
 */

import * as THREE from 'three'
import type { SceneModel, DefinitionGeometry } from '@/types'
import { buildDefinitionGroup } from './fileIO'

const THUMB_SIZE = 96
const VIEW_DIR = new THREE.Vector3(1, 0.75, 1).normalize()

let sharedRenderer: THREE.WebGLRenderer | null = null

const cache = new WeakMap<DefinitionGeometry, string>()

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
	if (cached) return cached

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
		cache.set(def.geometry, url)
		return url
	} catch {
		return null
	} finally {
		// Preview meshes are throwaway — free GPU resources immediately.
		group.traverse((obj) => {
			if (obj instanceof THREE.Mesh) {
				obj.geometry.dispose()
				const mat = obj.material
				if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
				else mat.dispose()
			}
		})
	}
}
