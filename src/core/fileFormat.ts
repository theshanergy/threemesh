/**
 * fileFormat — versioned, validated native file format for ThreeMesh models.
 *
 * Envelope (version 1):
 *   { format: 'threemesh', version: 1, name, savedAt, model }
 *
 * Legacy (version 0): a bare SceneModel JSON with no envelope — the shape the
 * old "Export as JSON" produced. Still imports if it passes validation.
 *
 * Validation is strict on referential integrity (edges/faces reference
 * existing vertices, instances reference existing definitions, no NaN
 * coordinates — a past bug wrote NaN models) but tolerant of unknown extra
 * fields and missing optional dicts (pre-P1.2 models had no components).
 */

import type {
	SceneModel,
	Vertex,
	Edge,
	Face,
	ComponentDefinition,
	ComponentInstance,
	DefinitionGeometry,
	Material,
	Layer,
	Guide,
	SectionPlane,
	Annotation,
	SceneRecord,
	SceneStyleState,
	RenderStyle,
	ModelAxes,
	ModelUnits,
	Vec3,
} from '@/types'
import { assertComponentGraph } from './ComponentGraph'
import { genId } from '@/utils/id'
import { polygonNormal } from '@/utils/math3d'
import { normalizeUnits } from '@/utils/units'
import { DEFAULT_STYLE_SETTINGS } from '@/store/uiStore'
import { orthonormalizeAxes, isDefaultAxes } from './Axes'

export const FILE_FORMAT = 'threemesh'
export const FILE_VERSION = 1
/** Canonical native extension. Plain `.json` also accepted on open. */
export const FILE_EXTENSION = '.threemesh.json'
const MAX_EMBEDDED_TEXTURE_LENGTH = 8 * 1024 * 1024

export interface FileEnvelope {
	format: typeof FILE_FORMAT
	version: number
	name: string
	savedAt: string
	model: SceneModel
}

// ─── Serialize ───────────────────────────────────────────────────────────────

export function serializeModel(model: SceneModel, fileName: string): string {
	const envelope: FileEnvelope = {
		format: FILE_FORMAT,
		version: FILE_VERSION,
		name: fileName,
		savedAt: new Date().toISOString(),
		model,
	}
	// Whitespace alone pushed ordinary high-resolution imports past the open limit.
	return JSON.stringify(envelope)
}

// ─── Validation helpers ──────────────────────────────────────────────────────

type Dict = Record<string, unknown>

function isDict(v: unknown): v is Dict {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isFinite3(v: unknown): v is number {
	return typeof v === 'number' && Number.isFinite(v)
}

function coordError(kind: string, id: string, field: string, value: unknown, where: string): Error {
	if (typeof value === 'number' && Number.isNaN(value)) {
		return new Error(`${kind} "${id}" in ${where} has a NaN ${field} coordinate — file is corrupt.`)
	}
	return new Error(`${kind} "${id}" in ${where} has an invalid ${field} coordinate (${String(value)}).`)
}

// ─── Geometry validation (shared by root model + definition geometry) ────────

interface ValidatedGeometry {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
	instances: Record<string, ComponentInstance>
}

function validateId(id: string): void {
	// Entity IDs double as plain-object keys and parts of composite edge keys.
	if (!id || id in Object.prototype || id.includes('|') || id.includes('\0')) throw new Error(`Invalid entity id "${id}".`)
}

/**
 * Validate one geometry dict set (root soup or a definition's local geometry).
 * `where` labels error messages; `definitionIds` is the set of valid
 * definition ids that instances may reference.
 */
function validateGeometry(raw: Dict, where: string, definitionIds: Set<string>, writing: boolean): ValidatedGeometry {
	if (raw.brep != null) throw new Error('This document contains exact BRep geometry. Open it in a BRep-compatible version of ThreeMesh.')
	// Vertices
	const rawVertices = raw.vertices
	if (rawVertices !== undefined && !isDict(rawVertices)) throw new Error(`${where}: "vertices" is not an object.`)
	// When writing, validate in place without allocating a second copy of
	// every vertex, edge, loop and face. Reads always normalize untrusted input.
	const vertices = (writing ? rawVertices ?? {} : {}) as Record<string, Vertex>
	for (const id of Object.keys(rawVertices ?? {})) {
		validateId(id)
		const v = (rawVertices as Dict)[id]
		if (!isDict(v)) throw new Error(`Vertex "${id}" in ${where} is not an object.`)
		for (const field of ['x', 'y', 'z'] as const) {
			if (!isFinite3(v[field])) throw coordError('Vertex', id, field, v[field], where)
		}
		if (!writing) vertices[id] = { id, x: v.x as number, y: v.y as number, z: v.z as number }
	}

	// Edges
	const rawEdges = raw.edges
	if (rawEdges !== undefined && !isDict(rawEdges)) throw new Error(`${where}: "edges" is not an object.`)
	const edges = (writing ? rawEdges ?? {} : {}) as Record<string, Edge>
	for (const id of Object.keys(rawEdges ?? {})) {
		validateId(id)
		const e = (rawEdges as Dict)[id]
		if (!isDict(e)) throw new Error(`Edge "${id}" in ${where} is not an object.`)
		if (typeof e.v1 !== 'string' || typeof e.v2 !== 'string') {
			throw new Error(`Edge "${id}" in ${where} has invalid vertex references.`)
		}
		if (!Object.prototype.hasOwnProperty.call(vertices, e.v1)) throw new Error(`Edge "${id}" in ${where} references missing vertex "${e.v1}".`)
		if (!Object.prototype.hasOwnProperty.call(vertices, e.v2)) throw new Error(`Edge "${id}" in ${where} references missing vertex "${e.v2}".`)
		if (writing) continue
		edges[id] = {
			id,
			v1: e.v1,
			v2: e.v2,
			soft: e.soft === true,
			smooth: e.smooth === true,
			layerId: typeof e.layerId === 'string' ? e.layerId : '',
			hidden: e.hidden === true,
			...(e.curve === true ? { curve: true } : {}),
		}
	}

	// Faces
	const rawFaces = raw.faces
	if (rawFaces !== undefined && !isDict(rawFaces)) throw new Error(`${where}: "faces" is not an object.`)
	const faces = (writing ? rawFaces ?? {} : {}) as Record<string, Face>
	for (const id of Object.keys(rawFaces ?? {})) {
		validateId(id)
		const f = (rawFaces as Dict)[id]
		if (!isDict(f)) throw new Error(`Face "${id}" in ${where} is not an object.`)
		if (!Array.isArray(f.vertices) || f.vertices.length < 3) {
			throw new Error(`Face "${id}" in ${where} needs at least 3 vertices.`)
		}
		for (const vid of f.vertices) {
			if (typeof vid !== 'string') throw new Error(`Face "${id}" in ${where} has a non-string vertex reference.`)
			if (!Object.prototype.hasOwnProperty.call(vertices, vid)) throw new Error(`Face "${id}" in ${where} references missing vertex "${vid}".`)
		}
		const loop = f.vertices as string[]
		// Silently dropping a broken loop caps a real opening on the next
		// save. Preserve the original file and report the offending face.
		const holes: string[][] = []
		if (f.holes !== undefined) {
			if (!Array.isArray(f.holes)) throw new Error(`Face "${id}" in ${where} has invalid holes.`)
			for (const loop of f.holes) {
				if (!Array.isArray(loop) || loop.length < 3 ||
					!loop.every(vid => typeof vid === 'string' && Object.prototype.hasOwnProperty.call(vertices, vid))) {
					throw new Error(`Face "${id}" in ${where} has an invalid hole boundary.`)
				}
				if (!writing) holes.push([...loop])
			}
		}
		if (f.uvs !== undefined && (!Array.isArray(f.uvs) || f.uvs.length !== 6 || !f.uvs.every(isFinite3))) {
			throw new Error(`Face "${id}" has invalid texture coordinates.`)
		}
		if (writing) continue
		// Normal: keep if valid, recompute otherwise (the old NaN bug also
		// corrupted normals — recoverable, unlike positions).
		let normal: [number, number, number]
		if (Array.isArray(f.normal) && f.normal.length === 3 && f.normal.every(isFinite3)) {
			normal = [f.normal[0] as number, f.normal[1] as number, f.normal[2] as number]
		} else {
			const positions = loop.map((vid) => {
				const v = vertices[vid]
				return [v.x, v.y, v.z] as [number, number, number]
			})
			normal = polygonNormal(positions)
		}
		faces[id] = {
			id,
			vertices: loop,
			...(Array.isArray(f.uvs) && loop.length === 3 ? { uvs: [...f.uvs] } : {}),
			normal,
			materialId: typeof f.materialId === 'string' ? f.materialId : null,
			layerId: typeof f.layerId === 'string' ? f.layerId : '',
			hidden: f.hidden === true,
			reversed: f.reversed === true,
			...(holes.length > 0 ? { holes } : {}),
		}
	}

	// Nested component instances (optional — absent in pre-P1.2 files)
	const rawInstances = raw.instances ?? raw.componentInstances
	if (rawInstances !== undefined && !isDict(rawInstances)) throw new Error(`${where}: instances dict is not an object.`)
	const instances: Record<string, ComponentInstance> = {}
	for (const [id, inst] of Object.entries(rawInstances ?? {})) {
		validateId(id)
		instances[id] = validateInstance(id, inst, where, definitionIds)
	}

	return { vertices, edges, faces, instances }
}

function validateInstance(id: string, inst: unknown, where: string, definitionIds: Set<string>): ComponentInstance {
	if (!isDict(inst)) throw new Error(`Component instance "${id}" in ${where} is not an object.`)
	if (typeof inst.definitionId !== 'string' || !definitionIds.has(inst.definitionId)) {
		throw new Error(`Component instance "${id}" in ${where} references missing definition "${String(inst.definitionId)}".`)
	}
	const t = inst.transform
	if (!Array.isArray(t) || t.length !== 16 || !t.every(isFinite3)) {
		const hasNaN = Array.isArray(t) && t.some((n) => typeof n === 'number' && Number.isNaN(n))
		throw new Error(
			hasNaN
				? `Component instance "${id}" in ${where} has NaN values in its transform — file is corrupt.`
				: `Component instance "${id}" in ${where} has an invalid transform (expected 16 finite numbers).`,
		)
	}
	return {
		id,
		definitionId: inst.definitionId,
		name: typeof inst.name === 'string' ? inst.name : '',
		transform: t as number[],
		layerId: typeof inst.layerId === 'string' ? inst.layerId : '',
		hidden: inst.hidden === true,
		locked: inst.locked === true,
	}
}

// ─── Full model validation ───────────────────────────────────────────────────

function validateSceneModel(raw: unknown, writing = false): SceneModel {
	if (!isDict(raw)) throw new Error('Model is not an object.')
	if (!isDict(raw.vertices) && !isDict(raw.edges) && !isDict(raw.faces)) {
		throw new Error('Missing model geometry. Open a ThreeMesh document.')
	}

	// Definitions first — instances everywhere need the id set.
	const rawDefs = raw.componentDefinitions
	if (rawDefs !== undefined && !isDict(rawDefs)) throw new Error('"componentDefinitions" is not an object.')
	const definitionIds = new Set(Object.keys(rawDefs ?? {}))

	const componentDefinitions: Record<string, ComponentDefinition> = {}
	for (const [id, def] of Object.entries(rawDefs ?? {})) {
		validateId(id)
		if (!isDict(def)) throw new Error(`Component definition "${id}" is not an object.`)
		if (!isDict(def.geometry)) throw new Error(`Component definition "${id}" has no geometry.`)
		const name = typeof def.name === 'string' ? def.name : 'Component'
		const geo = validateGeometry(def.geometry, `definition "${name}"`, definitionIds, writing)
		const geometry: DefinitionGeometry = {
			vertices: geo.vertices,
			edges: geo.edges,
			faces: geo.faces,
			instances: geo.instances,
		}
		componentDefinitions[id] = {
			id,
			name,
			description: typeof def.description === 'string' ? def.description : '',
			isGroup: def.isGroup === true,
			geometry,
		}
	}

	// Root geometry + root-level instances
	const rootGeo = validateGeometry(raw, 'model', definitionIds, writing)
	assertComponentGraph(componentDefinitions, rootGeo.instances)

	// Materials
	if (raw.materials !== undefined && !isDict(raw.materials)) throw new Error('"materials" is not an object.')
	const materials: Record<string, Material> = {}
	for (const [id, m] of Object.entries((raw.materials as Dict) ?? {})) {
		validateId(id)
		if (!isDict(m)) throw new Error(`Material "${id}" is not an object.`)
		const opacity = isFinite3(m.opacity) ? Math.min(1, Math.max(0, m.opacity as number)) : 1
		// Textures must be embedded data: URLs — a model file must never trigger
		// external fetches (http(s)/blob/file URLs are rejected outright).
		if (m.textureUrl !== undefined && m.textureUrl !== null) {
			if (
				typeof m.textureUrl !== 'string' ||
				m.textureUrl.length > MAX_EMBEDDED_TEXTURE_LENGTH ||
				!/^data:image\/(?:png|jpeg);base64,/i.test(m.textureUrl)
			) {
				throw new Error(`Material "${id}" has an invalid textureUrl — textures must be embedded PNG or JPEG data URLs under 8 MB.`)
			}
		}
		// Texture scales: positive finite numbers (world units per repeat);
		// invalid values are dropped so the renderer falls back to the default.
		const scaleValid = (v: unknown): v is number => isFinite3(v) && (v as number) > 0
		materials[id] = {
			id,
			name: typeof m.name === 'string' ? m.name : 'Material',
			color: typeof m.color === 'string' ? m.color : '#d4d4d4',
			opacity,
			...(m.doubleSided === true ? { doubleSided: true } : {}),
			...(m.blendTexture === true ? { blendTexture: true } : {}),
			...(isFinite3(m.alphaCutoff) && m.alphaCutoff > 0 && m.alphaCutoff <= 1 ? { alphaCutoff: m.alphaCutoff } : {}),
			...(typeof m.textureUrl === 'string' ? { textureUrl: m.textureUrl } : {}),
			...(scaleValid(m.textureScaleU) ? { textureScaleU: m.textureScaleU } : {}),
			...(scaleValid(m.textureScaleV) ? { textureScaleV: m.textureScaleV } : {}),
		}
	}

	// Layers
	if (raw.layers !== undefined && !isDict(raw.layers)) throw new Error('"layers" is not an object.')
	const layers: Record<string, Layer> = {}
	for (const [id, l] of Object.entries((raw.layers as Dict) ?? {})) {
		validateId(id)
		if (!isDict(l)) throw new Error(`Layer "${id}" is not an object.`)
		layers[id] = {
			id,
			name: typeof l.name === 'string' ? l.name : 'Layer',
			visible: l.visible !== false,
			locked: l.locked === true,
			color: typeof l.color === 'string' ? l.color : '#000000',
		}
	}
	// A model must have at least one layer (draw target); synthesize if absent.
	if (Object.keys(layers).length === 0) {
		const id = genId()
		layers[id] = { id, name: 'Layer0', visible: true, locked: false, color: '#000000' }
	}
	const activeLayerId =
		typeof raw.activeLayerId === 'string' && layers[raw.activeLayerId] ? raw.activeLayerId : Object.keys(layers)[0]

	// Guides (shape-checked lightly; malformed entries dropped)
	const guides: Record<string, Guide> = {}
	if (raw.guides !== undefined && !isDict(raw.guides)) throw new Error('"guides" is not an object.')
	for (const [id, g] of Object.entries((raw.guides as Dict) ?? {})) {
		validateId(id)
		if (!isDict(g)) continue
		if (g.type === 'point' && isFinite3(g.x) && isFinite3(g.y) && isFinite3(g.z)) {
			const anchor =
				Array.isArray(g.anchor) && g.anchor.length === 3 && g.anchor.every(isFinite3)
					? (g.anchor as [number, number, number])
					: undefined
			guides[id] = { id, type: 'point', x: g.x as number, y: g.y as number, z: g.z as number, ...(anchor ? { anchor } : {}) }
		} else if (
			g.type === 'line' &&
			Array.isArray(g.origin) && g.origin.length === 3 && g.origin.every(isFinite3) &&
			Array.isArray(g.direction) && g.direction.length === 3 && g.direction.every(isFinite3)
		) {
			guides[id] = {
				id,
				type: 'line',
				origin: g.origin as [number, number, number],
				direction: g.direction as [number, number, number],
			}
		}
	}

	// Section planes (tolerant: absent in pre-P2.5 files → {}; malformed entries
	// dropped; zero-length normals dropped; the single-active invariant is
	// re-enforced — only the first active plane stays active).
	const sectionPlanes: Record<string, SectionPlane> = {}
	if (raw.sectionPlanes !== undefined && !isDict(raw.sectionPlanes)) throw new Error('"sectionPlanes" is not an object.')
	let sawActive = false
	for (const [id, sp] of Object.entries((raw.sectionPlanes as Dict) ?? {})) {
		validateId(id)
		if (!isDict(sp)) continue
		if (!Array.isArray(sp.origin) || sp.origin.length !== 3 || !sp.origin.every(isFinite3)) continue
		if (!Array.isArray(sp.normal) || sp.normal.length !== 3 || !sp.normal.every(isFinite3)) continue
		const n = sp.normal as Vec3
		const len = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2])
		if (len < 1e-9) continue
		const active = sp.active === true && !sawActive
		if (active) sawActive = true
		sectionPlanes[id] = {
			id,
			name: typeof sp.name === 'string' && sp.name.trim().length > 0 ? sp.name : 'Section Plane',
			origin: [sp.origin[0] as number, sp.origin[1] as number, sp.origin[2] as number],
			normal: [n[0] / len, n[1] / len, n[2] / len],
			active,
			hidden: sp.hidden === true,
		}
	}

	// Annotations (P2.6 — tolerant: absent in pre-P2.6 files → {}; malformed
	// entries dropped; layerIds falling outside the layer dict fall back to the
	// active layer so visibility rules stay well-defined).
	const annotations: Record<string, Annotation> = {}
	if (raw.annotations !== undefined && !isDict(raw.annotations)) throw new Error('"annotations" is not an object.')
	const vec3Of = (v: unknown): Vec3 | null =>
		Array.isArray(v) && v.length === 3 && v.every(isFinite3) ? [v[0] as number, v[1] as number, v[2] as number] : null
	for (const [id, a] of Object.entries((raw.annotations as Dict) ?? {})) {
		validateId(id)
		if (!isDict(a)) continue
		const layerId = typeof a.layerId === 'string' && layers[a.layerId] ? a.layerId : activeLayerId
		if (a.kind === 'dimension') {
			const pa = vec3Of(a.a)
			const pb = vec3Of(a.b)
			const offset = vec3Of(a.offset)
			if (!pa || !pb || !offset) continue
			annotations[id] = {
				kind: 'dimension',
				id,
				a: pa,
				b: pb,
				offset,
				...(typeof a.text === 'string' ? { text: a.text } : {}),
				layerId,
				hidden: a.hidden === true,
			}
		} else if (a.kind === 'text') {
			const anchor = vec3Of(a.anchor)
			if (!anchor || typeof a.text !== 'string') continue
			const so = a.screenOffset
			const screenOffset: [number, number] =
				Array.isArray(so) && so.length === 2 && so.every(isFinite3) ? [so[0] as number, so[1] as number] : [40, -40]
			annotations[id] = {
				kind: 'text',
				id,
				anchor,
				leader: a.leader !== false,
				screenOffset,
				text: a.text,
				layerId,
				hidden: a.hidden === true,
			}
		}
	}

	// Scenes (tolerant: absent in pre-P1.8 files → []; per-scene missing fields
	// fall back to defaults; malformed entries are dropped; thumbnails are NOT
	// size-limited and tolerated missing)
	const RENDER_STYLES = new Set<string>(['shaded', 'wireframe', 'hiddenLine', 'monochrome', 'xray', 'colorbytag'])
	const vec3Or = (v: unknown, fallback: Vec3): Vec3 =>
		Array.isArray(v) && v.length === 3 && v.every(isFinite3) ? [v[0] as number, v[1] as number, v[2] as number] : fallback
	if (raw.scenes !== undefined && !Array.isArray(raw.scenes)) throw new Error('"scenes" is not an array.')
	const scenes: SceneRecord[] = []
	const sceneIds = new Set<string>()
	for (const s of (raw.scenes as unknown[]) ?? []) {
		if (!isDict(s)) continue
		let id = typeof s.id === 'string' && s.id.length > 0 ? s.id : genId()
		if (sceneIds.has(id)) id = genId()
		sceneIds.add(id)
		const cam = isDict(s.camera) ? s.camera : {}
		const vo = isDict(s.viewOptions) ? s.viewOptions : {}
		const layerVisibility: Record<string, boolean> = {}
		if (isDict(s.layerVisibility)) {
			for (const [layerId, visible] of Object.entries(s.layerVisibility)) {
				if (layers[layerId] && typeof visible === 'boolean') layerVisibility[layerId] = visible
			}
		}
		scenes.push({
			id,
			name: typeof s.name === 'string' && s.name.trim().length > 0 ? s.name : `Scene ${scenes.length + 1}`,
			camera: {
				position: vec3Or(cam.position, [15, 10, 15]),
				target: vec3Or(cam.target, [0, 0, 0]),
				up: vec3Or(cam.up, [0, 1, 0]),
				mode: cam.mode === 'orthographic' ? 'orthographic' : 'perspective',
			},
			renderStyle: typeof s.renderStyle === 'string' && RENDER_STYLES.has(s.renderStyle) ? (s.renderStyle as RenderStyle) : 'shaded',
			viewOptions: {
				shadows: vo.shadows === true,
				axes: vo.axes !== false,
				groundPlane: vo.groundPlane !== false,
				skyBackground: vo.skyBackground !== false,
				edgesVisible: vo.edgesVisible !== false,
			},
			layerVisibility,
			includeCamera: s.includeCamera !== false,
			includeStyle: s.includeStyle !== false,
			includeLayers: s.includeLayers !== false,
			// Per-scene section state (P2.5): tolerated absent; a dangling
			// activePlaneId falls back to null (scene restores "no cut").
			...(isDict(s.sectionState)
				? {
						sectionState: {
							activePlaneId:
								typeof s.sectionState.activePlaneId === 'string' && sectionPlanes[s.sectionState.activePlaneId]
									? s.sectionState.activePlaneId
									: null,
						},
					}
				: {}),
			// Per-scene display style (P3.8): tolerated absent (pre-P3.8 scenes
			// leave the current style untouched); per-field fallbacks to defaults.
			...(isDict(s.styleState) ? { styleState: validateStyleState(s.styleState) } : {}),
			...(typeof s.thumbnail === 'string' && s.thumbnail.startsWith('data:image/') ? { thumbnail: s.thumbnail } : {}),
		})
	}

	// Custom drawing axes (P2.10 — tolerant: absent in older files → world
	// default; malformed/degenerate entries fall back to the default with no
	// error. Directions are RE-ORTHONORMALIZED on load (yDir projected
	// perpendicular to xDir, zDir recomputed as xDir × yDir) so a hand-edited
	// or drifted file can never install a skewed basis).
	let axes: ModelAxes | undefined
	if (isDict(raw.axes)) {
		const origin = vec3Of(raw.axes.origin)
		const xDir = vec3Of(raw.axes.xDir)
		const yDir = vec3Of(raw.axes.yDir)
		if (origin && xDir && yDir) {
			const ortho = orthonormalizeAxes(origin, xDir, yDir)
			if (ortho && !isDefaultAxes(ortho)) axes = ortho
		}
	}

	// Units (P3.7 — tolerant: absent in older files → undefined = imperial
	// ft-in default; malformed fields normalized, never an error).
	let units: ModelUnits | undefined
	if (isDict(raw.units)) {
		units = normalizeUnits(raw.units as Partial<ModelUnits>)
	}

	return {
		vertices: rootGeo.vertices,
		edges: rootGeo.edges,
		faces: rootGeo.faces,
		componentDefinitions,
		componentInstances: rootGeo.instances,
		materials,
		layers,
		guides,
		sectionPlanes,
		annotations,
		scenes,
		...(axes ? { axes } : {}),
		...(units ? { units } : {}),
		activeLayerId,
	}
}

/**
 * Validate a model object that is already parsed (in-memory or from storage).
 * Constructs normalized records and checks integrity before rehydration.
 */
export function validateStoredModel(raw: unknown): SceneModel {
	return validateSceneModel(raw)
}

/** Check the committed snapshot before download or autosave. Never install
 * the result of this pass as a new model. */
export function assertWritableModel(model: SceneModel): void {
	validateSceneModel(model, true)
}

/**
 * Tolerant per-field validation of a scene's display style (P3.8). Malformed
 * fields fall back to the defaults; numbers are clamped to slider ranges.
 */
function validateStyleState(raw: Dict): SceneStyleState {
	const hexOr = (v: unknown, fallback: string): string =>
		typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : fallback
	const numOr = (v: unknown, fallback: number, min: number, max: number): number =>
		isFinite3(v) ? Math.min(max, Math.max(min, v as number)) : fallback
	const d = DEFAULT_STYLE_SETTINGS
	return {
		edgeColor: hexOr(raw.edgeColor, d.edgeColor),
		skyColor: hexOr(raw.skyColor, d.skyColor),
		groundColor: hexOr(raw.groundColor, d.groundColor),
		fogEnabled: raw.fogEnabled === true,
		fogDensity: numOr(raw.fogDensity, d.fogDensity, 0, 0.05),
		sunAzimuth: numOr(raw.sunAzimuth, d.sunAzimuth, 0, 360),
		sunAltitude: numOr(raw.sunAltitude, d.sunAltitude, 5, 90),
	}
}

// ─── Deserialize ─────────────────────────────────────────────────────────────

/**
 * Parse and validate a ThreeMesh file. Accepts the version-1 envelope or a
 * legacy bare SceneModel (version 0). Throws an Error with a descriptive,
 * user-presentable message on any problem.
 */
export function deserializeModel(json: string): { model: SceneModel; name: string | null } {
	let parsed: unknown
	try {
		parsed = JSON.parse(json)
	} catch (e) {
		throw new Error(`File is not valid JSON: ${e instanceof Error ? e.message : String(e)}`)
	}
	if (!isDict(parsed)) throw new Error('File does not contain a JSON object.')

	let rawModel: unknown
	let name: string | null = null

	if ('format' in parsed) {
		if (parsed.format !== FILE_FORMAT) {
			throw new Error(`Unrecognized file format "${String(parsed.format)}" — expected "${FILE_FORMAT}".`)
		}
		const version = parsed.version
		if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
			throw new Error('File has an invalid version field.')
		}
		if (version > FILE_VERSION) {
			throw new Error(`File was saved by a newer version of ThreeMesh (file version ${version}, supported up to ${FILE_VERSION}).`)
		}
		if (!isDict(parsed.model)) throw new Error('File envelope has no "model" object.')
		rawModel = parsed.model
		if (typeof parsed.name === 'string' && parsed.name.trim().length > 0) name = parsed.name
	} else if (isDict(parsed.vertices) || isDict(parsed.faces) || isDict(parsed.edges)) {
		// Legacy version-0 pathway: bare SceneModel JSON (the old export format).
		rawModel = parsed
	} else {
		throw new Error('Not a ThreeMesh file: missing format envelope and model geometry.')
	}

	return { model: validateSceneModel(rawModel), name }
}
