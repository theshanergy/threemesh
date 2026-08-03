/**
 * Text3D — generate EXTRUDED 3D text as ordinary component geometry (P2.6).
 *
 * Implementation decisions (annotated in TODO.md):
 * - Font: helvetiker_regular (three.js example font) bundled as a JSON asset
 *   in src/assets. The three npm package (r185) no longer ships example
 *   fonts, so the JSON is vendored. Font + FontLoader + TextGeometry are all
 *   LAZY-LOADED via dynamic import — the main chunk does not grow.
 * - EXTRUDED text ships (depth = height / 4, SketchUp-like). The TextGeometry
 *   triangle soup (front/back caps + sides) is converted 1:1 into model
 *   faces: vertices welded positionally, every triangle becomes a 3-vertex
 *   face, and ALL edges are created hidden:true so the text reads as solid
 *   shapes (deriving true outline boundary edges is deferred).
 * - The result is an ORDINARY component definition + instance — no special
 *   casing anywhere (file format, exporters, tools all treat it as geometry).
 * - Orientation: the instance basis maps text-local X/Y/Z to (right, up,
 *   normal) of the clicked plane. Vertical faces keep the text upright
 *   (up = world-up projected into the plane); horizontal planes read with
 *   "up" along −Z/(−X fallback) matching a top-down view.
 */

import type { ComponentDefinition, ComponentInstance, Edge, Face, SceneModel, Vec3, Vertex } from '@/types'
import { genId } from '@/utils/id'
import { polygonNormal, vec3Cross, vec3Length, vec3Normalize, vec3Scale, vec3Sub, vec3Dot } from '@/utils/math3d'

/** Default 3D-text height: 12" (VCB height/extrusion options deferred). */
export const DEFAULT_TEXT_HEIGHT = 12

/** Upright text basis for a plane normal. right × up = normal. */
export function textPlaneBasis(normal: Vec3): { right: Vec3; up: Vec3; normal: Vec3 } {
	const n = vec3Normalize(normal)
	const worldUp: Vec3 = [0, 1, 0]
	let up: Vec3
	if (Math.abs(vec3Dot(n, worldUp)) < 0.99) {
		// Non-horizontal plane: keep the text upright.
		up = vec3Normalize(vec3Sub(worldUp, vec3Scale(n, vec3Dot(worldUp, n))))
	} else {
		// Horizontal plane (ground/ceiling): "up" points −Z (north in top view).
		up = n[1] > 0 ? [0, 0, -1] : [0, 0, 1]
	}
	let right = vec3Cross(up, n)
	if (vec3Length(right) < 1e-9) right = [1, 0, 0]
	right = vec3Normalize(right)
	// Re-orthogonalize up (paranoia for near-degenerate normals).
	up = vec3Normalize(vec3Cross(n, right))
	return { right, up, normal: n }
}

/**
 * Build extruded text geometry and add it to the model as a new component
 * definition + instance positioned at `origin`, oriented to the plane with
 * `normal`. Async — the font and geometry classes are lazy-loaded.
 * Returns null for empty text or if no glyph produced geometry.
 */
export async function add3DText(
	model: SceneModel,
	text: string,
	origin: Vec3,
	normal: Vec3,
	height = DEFAULT_TEXT_HEIGHT,
): Promise<{ model: SceneModel; instanceId: string } | null> {
	const trimmed = text.trim()
	if (!trimmed || !(height > 0)) return null

	const [{ FontLoader }, { TextGeometry }, fontJson] = await Promise.all([
		import('three/addons/loaders/FontLoader.js'),
		import('three/addons/geometries/TextGeometry.js'),
		import('@/assets/helvetiker_regular.typeface.json'),
	])

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const font = new FontLoader().parse(fontJson.default as any)
	const geometry = new TextGeometry(trimmed, {
		font,
		size: height,
		depth: height / 4,
		curveSegments: 4,
		bevelEnabled: false,
	})

	const posAttr = geometry.getAttribute('position')
	if (!posAttr || posAttr.count < 3) {
		geometry.dispose()
		return null
	}

	// ── Triangle soup → welded definition-local geometry ──────────────────────
	const vertices: Record<string, Vertex> = {}
	const edges: Record<string, Edge> = {}
	const faces: Record<string, Face> = {}
	const layerId = model.activeLayerId

	const weld = new Map<string, string>() // rounded position key → vertex id
	const vertexIdAt = (x: number, y: number, z: number): string => {
		const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`
		const existing = weld.get(key)
		if (existing) return existing
		const id = genId()
		vertices[id] = { id, x, y, z }
		weld.set(key, id)
		return id
	}

	const edgeKeys = new Set<string>()
	const addHiddenEdge = (v1: string, v2: string): void => {
		const key = v1 < v2 ? `${v1}|${v2}` : `${v2}|${v1}`
		if (edgeKeys.has(key)) return
		edgeKeys.add(key)
		const id = genId()
		edges[id] = { id, v1, v2, soft: true, smooth: false, layerId, hidden: true }
	}

	for (let i = 0; i + 2 < posAttr.count; i += 3) {
		const ids: string[] = []
		const pts: Vec3[] = []
		for (let k = 0; k < 3; k++) {
			const x = posAttr.getX(i + k)
			const y = posAttr.getY(i + k)
			const z = posAttr.getZ(i + k)
			ids.push(vertexIdAt(x, y, z))
			pts.push([x, y, z])
		}
		// Skip degenerate triangles (zero area or welded-together corners).
		if (ids[0] === ids[1] || ids[1] === ids[2] || ids[0] === ids[2]) continue
		const n = polygonNormal(pts)
		if (vec3Length(n) < 1e-9) continue

		const faceId = genId()
		faces[faceId] = {
			id: faceId,
			vertices: ids,
			normal: [n[0], n[1], n[2]],
			materialId: null,
			layerId,
			hidden: false,
			reversed: false,
		}
		addHiddenEdge(ids[0], ids[1])
		addHiddenEdge(ids[1], ids[2])
		addHiddenEdge(ids[2], ids[0])
	}
	geometry.dispose()

	if (Object.keys(faces).length === 0) return null

	// ── Component definition + plane-oriented instance ────────────────────────
	const definitionId = genId()
	const shortName = trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed
	const definition: ComponentDefinition = {
		id: definitionId,
		name: `3D Text "${shortName}"`,
		description: '',
		isGroup: false,
		geometry: { vertices, edges, faces, instances: {} },
	}

	const { right, up, normal: n } = textPlaneBasis(normal)
	// Column-major: local X → right, local Y → up, local Z → plane normal.
	const transform = [
		right[0], right[1], right[2], 0,
		up[0], up[1], up[2], 0,
		n[0], n[1], n[2], 0,
		origin[0], origin[1], origin[2], 1,
	]

	const instanceId = genId()
	const instance: ComponentInstance = {
		id: instanceId,
		definitionId,
		name: '',
		transform,
		layerId,
		hidden: false,
		locked: false,
	}

	return {
		model: {
			...model,
			componentDefinitions: { ...model.componentDefinitions, [definitionId]: definition },
			componentInstances: { ...model.componentInstances, [instanceId]: instance },
		},
		instanceId,
	}
}
