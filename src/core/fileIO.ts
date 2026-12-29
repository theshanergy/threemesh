/**
 * fileIO — save/open/new for the native format, real exporters (STL/OBJ/GLB/
 * PNG/SVG) and foreign-format import (STL/OBJ/FBX/glTF/SVG → component
 * definition).
 *
 * 3D exporters rebuild a fresh THREE.Group from model data (same triangulation
 * SceneSync uses). Image exporters capture the viewport or its synced model
 * groups so editor-only helpers do not leak into exchanged geometry.
 */

import * as THREE from 'three'
import type { SceneModel, Vertex, Edge, Face } from '@/types'
import { insertInstance } from './EditContext'
import { isSceneCurrent } from '@/store/sceneRevision'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { getViewportRenderer } from '@/utils/globals'
import { IDENTITY_MAT4 } from './GroupOperations'
import { genId } from '@/utils/id'
import { formatLength } from '@/utils/math3d'
import { UNIT_TO_INCHES } from '@/utils/units'
import { buildExportGroup, type ExportTextureContext } from './modelMeshes'
import { serializeModel, deserializeModel, validateStoredModel, FILE_EXTENSION } from '@/core/fileFormat'
export { buildExportGroup, buildDefinitionGroup } from './modelMeshes'
import { showToast, showPromptDialog, showChoiceDialog, showSVGImportDialog } from '@/store/dialogStore'

const MAX_NATIVE_FILE_BYTES = 50 * 1024 * 1024
const MAX_FOREIGN_FILE_BYTES = 100 * 1024 * 1024

// ─── Download helper ─────────────────────────────────────────────────────────

export function downloadBlob(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob)
	const a = document.createElement('a')
	a.href = url
	a.download = filename
	try {
		a.click()
	} finally {
		// Let the browser consume the URL before releasing it.
		setTimeout(() => URL.revokeObjectURL(url), 0)
	}
}

function pickFile(accept: string): Promise<File | null> {
	return new Promise((resolve) => {
		const input = document.createElement('input')
		input.type = 'file'
		input.accept = accept
		input.onchange = () => resolve(input.files?.[0] ?? null)
		input.oncancel = () => resolve(null)
		input.click()
	})
}

// ─── Native format: Save / Save As / Open / New ─────────────────────────────

function downloadModel(name: string): boolean {
	// A live drag or slider preview is uncommitted. Save the same document
	// revision as autosave, without changing the tool's transient state.
	const { history, historyIndex } = useSceneStore.getState()
	const model = history[historyIndex].model
	const ui = useUIStore.getState()
	try {
		validateStoredModel(model)
		const json = serializeModel(model, name)
		const blob = new Blob([json], { type: 'application/json' })
		if (blob.size > MAX_NATIVE_FILE_BYTES) {
			throw new Error('The model exceeds the native file size limit. Remove unused components or textures and try again.')
		}
		downloadBlob(blob, `${name}${FILE_EXTENSION}`)
		ui.setFileName(name)
		ui.markSaved()
		return true
	} catch (error) {
		showToast(`Could not save "${name}". ${error instanceof Error ? error.message : String(error)}`, 'error')
		return false
	}
}

export function saveModel(): boolean {
	return downloadModel(useUIStore.getState().fileName)
}

export async function saveModelAs(): Promise<void> {
	const name = await showPromptDialog({
		title: 'Save As',
		label: 'File name',
		initial: useUIStore.getState().fileName,
		confirmLabel: 'Save',
	})
	if (name?.trim()) downloadModel(name.trim())
}

/** Parse first so canceling the picker or choosing a broken file never
 * prompts to discard work. Recheck the live document after async reads. */
async function canReplaceModel(opening: boolean): Promise<boolean> {
	const ui = useUIStore.getState()
	if (!ui.hasUnsavedChanges) return true
	const before = useSceneStore.getState().model
	const choice = await showChoiceDialog({
		title: opening ? 'Open Model' : 'New Model',
		message: `Save changes to "${ui.fileName}" before ${opening ? 'opening another model' : 'starting a new model'}?`,
		buttons: [
			{ label: 'Save', value: 'save', kind: 'primary' },
			{ label: "Don't Save", value: 'discard', kind: 'danger' },
			{ label: 'Cancel', value: 'cancel' },
		],
	})
	if (before !== useSceneStore.getState().model) return false
	return choice === 'discard' || (choice === 'save' && saveModel())
}

let openRequest = 0

export async function openModelFile(fileArg?: File): Promise<void> {
	const file = fileArg ?? (await pickFile('.json,.threemesh'))
	if (!file) return
	const request = ++openRequest
	try {
		if (file.size > MAX_NATIVE_FILE_BYTES) {
			throw new Error(`File is larger than the ${MAX_NATIVE_FILE_BYTES / 1024 / 1024} MiB safety limit.`)
		}
		const text = await file.text()
		if (request !== openRequest) return
		const { model, name } = deserializeModel(text)
		if (!(await canReplaceModel(true)) || request !== openRequest) return
		useSceneStore.getState().loadModel(model)
		const baseName = file.name.replace(/\.threemesh\.json$|\.json$/i, '')
		useUIStore.getState().setFileName(name ?? baseName)
		useUIStore.getState().markSaved()
		showToast(`Opened "${name ?? baseName}".`, 'success')
	} catch (e) {
		showToast(`Could not open "${file.name}": ${e instanceof Error ? e.message : String(e)}`, 'error')
	}
}

export async function newModel(): Promise<void> {
	if (!(await canReplaceModel(false))) return
	openRequest++
	useSceneStore.getState().resetModel()
	const ui = useUIStore.getState()
	ui.setFileName('Untitled')
	ui.markSaved()
}

// ─── Exporters ───────────────────────────────────────────────────────────────

/** Snapshot the committed document before any lazy module or image loads. */
async function exportMesh(ext: 'stl' | 'obj' | 'glb'): Promise<void> {
	const { history, historyIndex } = useSceneStore.getState()
	const model = history[historyIndex].model
	const fileName = useUIStore.getState().fileName
	const textureCtx: ExportTextureContext = { cache: new Map(), pending: [] }
	try {
		const group = ext === 'glb' ? buildExportGroup(model, textureCtx, 'gltf') : buildExportGroup(model)
		if (!group.getObjectByProperty('isMesh', true)) throw new Error('The model has no visible faces.')
		let blob: Blob
		if (ext === 'stl') {
			const { STLExporter } = await import('three/addons/exporters/STLExporter.js')
			const data = new STLExporter().parse(group, { binary: true }) as DataView<ArrayBuffer>
			blob = new Blob([data], { type: 'model/stl' })
		} else if (ext === 'obj') {
			const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js')
			blob = new Blob([new OBJExporter().parse(group)], { type: 'model/obj' })
		} else {
			const [{ GLTFExporter }] = await Promise.all([
				import('three/addons/exporters/GLTFExporter.js'), Promise.all(textureCtx.pending),
			])
			const data = await new GLTFExporter().parseAsync(group, { binary: true })
			if (!(data instanceof ArrayBuffer)) throw new Error('Expected a binary glTF document.')
			blob = new Blob([data], { type: 'model/gltf-binary' })
		}
		downloadBlob(blob, `${fileName}.${ext}`)
	} catch (error) {
		showToast(`Could not export ${ext.toUpperCase()}. ${error instanceof Error ? error.message : String(error)}`, 'error')
	} finally {
		textureCtx.cache.forEach(texture => texture.dispose())
	}
}

export const exportSTL = () => exportMesh('stl')
export const exportOBJ = () => exportMesh('obj')
export const exportGLB = () => exportMesh('glb')

/**
 * PNG snapshot of the viewport. WebGL buffers are cleared after present, so
 * render a fresh frame and read it back synchronously in the same task.
 */
export function exportPNG(): void {
	const vr = getViewportRenderer()
	if (!vr) {
		showToast('Viewport is not ready.', 'error')
		return
	}
	const fileName = useUIStore.getState().fileName
	vr.renderer.render(vr.scene, vr.activeCamera)
	vr.renderer.domElement.toBlob((blob) => {
		if (blob) downloadBlob(blob, `${fileName}.png`)
		else showToast('Could not capture the viewport.', 'error')
	}, 'image/png')
}

/**
 * Vector snapshot of the current camera view. SVGRenderer has no WebGL depth
 * buffer or texture/shadow support, so export only the synced model groups and
 * lights: faces retain their display colors and visible edges stay editable as
 * SVG paths, while axes, guides, section widgets, and tool previews are omitted.
 */
export async function exportSVG(): Promise<void> {
	const vr = getViewportRenderer()
	if (!vr) {
		showToast('Viewport is not ready.', 'error')
		return
	}

	const { SVGRenderer } = await import('three/addons/renderers/SVGRenderer.js')
	const viewportSize = vr.renderer.getSize(new THREE.Vector2())
	const width = Math.max(1, Math.round(viewportSize.x))
	const height = Math.max(1, Math.round(viewportSize.y))

	const scene = new THREE.Scene()
	for (const group of [vr.sceneSync.faceGroup, vr.sceneSync.edgeGroup, vr.sceneSync.instanceGroup]) {
		scene.add(group.clone(true))
	}
	for (const object of vr.scene.children) {
		if (object instanceof THREE.Light) scene.add(object.clone())
	}
	scene.updateMatrixWorld(true)

	const camera = vr.activeCamera
	camera.updateMatrixWorld(true)
	const renderer = new SVGRenderer()
	renderer.setSize(width, height)
	renderer.setQuality('high')
	renderer.setPrecision(2)
	renderer.render(scene, camera)

	const svg = renderer.domElement
	svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
	svg.setAttribute('viewBox', `${-width / 2} ${-height / 2} ${width} ${height}`)
	// SVGRenderer applies an opaque black CSS background when it clears. A
	// transparent canvas is more portable for vector editing and compositing.
	svg.style.removeProperty('background-color')
	const title = document.createElementNS('http://www.w3.org/2000/svg', 'title')
	const fileName = useUIStore.getState().fileName
	title.textContent = `${fileName} — ThreeMesh vector export`
	svg.prepend(title)

	const markup = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(svg)}`
	downloadBlob(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }), `${fileName}.svg`)
}

// ─── Foreign import (STL / OBJ / FBX / glTF / SVG → component definition) ────────

const MAX_IMPORT_TRIANGLES = 50_000
const WELD_TOLERANCE = 1e-4

interface ImportedGeometry {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
	triangleCount: number
}

interface SVGPathStyle {
	fill?: string
	fillOpacity?: number
	stroke?: string
	strokeOpacity?: number
}

interface ParsedSVG {
	object: THREE.Group
	widthInches: number
	heightInches: number
	sizingDescription: string
}

interface SVGLength {
	inches: number
	kind: 'physical' | 'pixels'
}

interface SVGViewBox {
	minX: number
	minY: number
	width: number
	height: number
}

const SVG_CSS_PX_PER_INCH = 96

/** Parse an SVG/CSS absolute length into model inches. Percentages are viewport-dependent. */
function parseSVGLength(value: string | null): SVGLength | null {
	if (!value || value.trim().endsWith('%')) return null
	const match = value.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|in|cm|mm|q|pt|pc)?$/i)
	if (!match) return null
	const amount = Number(match[1])
	if (!Number.isFinite(amount) || amount <= 0) return null
	const unit = (match[2]?.toLowerCase() ?? 'px') as 'px' | 'in' | 'cm' | 'mm' | 'q' | 'pt' | 'pc'
	const factors: Record<typeof unit, number> = {
		px: 1 / SVG_CSS_PX_PER_INCH,
		in: 1,
		cm: 1 / 2.54,
		mm: 1 / 25.4,
		q: 1 / 101.6,
		pt: 1 / 72,
		pc: 1 / 6,
	}
	return { inches: amount * factors[unit], kind: unit === 'px' ? 'pixels' : 'physical' }
}

function parseSVGViewBox(value: string | null): SVGViewBox | null {
	if (!value) return null
	const values = value.trim().split(/[\s,]+/).map(Number)
	if (values.length !== 4 || values.some((v) => !Number.isFinite(v)) || values[2] <= 0 || values[3] <= 0) return null
	return { minX: values[0], minY: values[1], width: values[2], height: values[3] }
}

/** Reverse triangles so correctly oriented SVG artwork still has its front face toward world +Y. */
function reverseTriangleWinding(geometry: THREE.BufferGeometry): void {
	const position = geometry.getAttribute('position')
	if (!position) return
	const index = geometry.getIndex()
	if (index) {
		for (let i = 0; i + 2 < index.count; i += 3) {
			const b = index.getX(i + 1)
			index.setX(i + 1, index.getX(i + 2))
			index.setX(i + 2, b)
		}
		index.needsUpdate = true
		return
	}
	const reversed: number[] = []
	for (let i = 0; i + 2 < position.count; i += 3) reversed.push(i, i + 2, i + 1)
	geometry.setIndex(reversed)
}

function svgViewportTransform(
	root: Element,
	viewBox: SVGViewBox,
	widthInches: number,
	heightInches: number,
): { scaleX: number; scaleY: number; offsetX: number; offsetY: number } {
	const raw = root.getAttribute('preserveAspectRatio')?.trim().replace(/^defer\s+/, '') ?? 'xMidYMid meet'
	const [align = 'xMidYMid', mode = 'meet'] = raw.split(/\s+/)
	const sx = widthInches / viewBox.width
	const sy = heightInches / viewBox.height
	if (align === 'none') return { scaleX: sx, scaleY: sy, offsetX: 0, offsetY: 0 }

	const scale = mode === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy)
	const spareX = widthInches - viewBox.width * scale
	const spareY = heightInches - viewBox.height * scale
	const offsetX = align.includes('xMax') ? spareX : align.includes('xMid') ? spareX / 2 : 0
	const offsetY = align.includes('YMax') ? spareY : align.includes('YMid') ? spareY / 2 : 0
	return { scaleX: scale, scaleY: scale, offsetX, offsetY }
}

/**
 * Turn SVG fills (and stroke-only artwork) into meshes for the shared foreign
 * import pipeline. SVG's Y-down canvas is mapped to ThreeMesh's XZ ground
 * plane, which makes the resulting faces immediately useful with Push/Pull.
 */
async function parseSVG(text: string): Promise<ParsedSVG> {
	const { SVGLoader } = await import('three/addons/loaders/SVGLoader.js')
	const loader = new SVGLoader()
	// SVG 2/CSS defines 96 CSS pixels per inch. Three.js defaults to the older 90 DPI convention.
	loader.defaultDPI = SVG_CSS_PX_PER_INCH
	const result = loader.parse(text)
	const artwork = new THREE.Group()

	for (const path of result.paths) {
		const style = (path.userData.style ?? {}) as SVGPathStyle
		const hasVisibleFill = style.fill !== 'none' && (style.fillOpacity ?? 1) > 0
		const hasVisibleStroke = style.stroke !== undefined && style.stroke !== 'none' && (style.strokeOpacity ?? 1) > 0

		if (hasVisibleFill) {
			for (const shape of path.toShapes()) {
				const geometry = new THREE.ShapeGeometry(shape)
				reverseTriangleWinding(geometry)
				artwork.add(new THREE.Mesh(geometry))
			}
			continue
		}

		// A filled path already contributes its complete editable silhouette.
		// Only turn strokes into ribbons when there is no fill, avoiding
		// overlapping coplanar faces around ordinary filled-and-stroked artwork.
		if (hasVisibleStroke) {
			for (const subPath of path.subPaths) {
				const strokeStyle = path.userData.style as Parameters<typeof SVGLoader.pointsToStroke>[1]
				const geometry = SVGLoader.pointsToStroke(subPath.getPoints(), strokeStyle)
				if (geometry) {
					reverseTriangleWinding(geometry)
					artwork.add(new THREE.Mesh(geometry))
				}
			}
		}
	}

	const document = new DOMParser().parseFromString(text, 'image/svg+xml')
	const root = document.documentElement
	const viewBox = parseSVGViewBox(root.getAttribute('viewBox'))
	const width = parseSVGLength(root.getAttribute('width'))
	const height = parseSVGLength(root.getAttribute('height'))
	const sourceSize = new THREE.Box3().setFromObject(artwork).getSize(new THREE.Vector3())
	const fallbackWidth = Number.isFinite(sourceSize.x) && sourceSize.x > 0 ? sourceSize.x : SVG_CSS_PX_PER_INCH
	const fallbackHeight = Number.isFinite(sourceSize.y) && sourceSize.y > 0 ? sourceSize.y : SVG_CSS_PX_PER_INCH
	const aspect = viewBox ? viewBox.width / viewBox.height : fallbackWidth / fallbackHeight

	let widthInches: number
	let heightInches: number
	let sizingDescription: string
	if (width && height) {
		widthInches = width.inches
		heightInches = height.inches
		sizingDescription =
			width.kind === 'physical' || height.kind === 'physical'
				? 'Physical document size read from the SVG. You can override it before importing.'
				: 'SVG pixel dimensions are interpreted at the CSS standard of 96 px per inch.'
	} else if (width) {
		widthInches = width.inches
		heightInches = widthInches / aspect
		sizingDescription = 'Width was read from the SVG; height was inferred from its aspect ratio.'
	} else if (height) {
		heightInches = height.inches
		widthInches = heightInches * aspect
		sizingDescription = 'Height was read from the SVG; width was inferred from its aspect ratio.'
	} else if (viewBox) {
		widthInches = viewBox.width / SVG_CSS_PX_PER_INCH
		heightInches = viewBox.height / SVG_CSS_PX_PER_INCH
		sizingDescription = 'No physical document size was found, so the viewBox uses 96 SVG units per inch.'
	} else {
		widthInches = fallbackWidth / SVG_CSS_PX_PER_INCH
		heightInches = fallbackHeight / SVG_CSS_PX_PER_INCH
		sizingDescription = 'No document size or viewBox was found, so the artwork bounds use 96 SVG units per inch.'
	}

	if (viewBox) {
		const viewport = svgViewportTransform(root, viewBox, widthInches, heightInches)
		artwork.scale.set(viewport.scaleX, viewport.scaleY, 1)
		artwork.position.set(
			-viewBox.minX * viewport.scaleX + viewport.offsetX,
			-viewBox.minY * viewport.scaleY + viewport.offsetY,
			0,
		)
	} else {
		artwork.scale.setScalar(1 / SVG_CSS_PX_PER_INCH)
	}

	const group = new THREE.Group()
	group.add(artwork)
	// SVG +Y points down. On ThreeMesh's ground plane, screen-down in Top view
	// is world +Z. Reversed triangle winding keeps the visible/front face +Y.
	group.rotation.x = Math.PI / 2
	return { object: group, widthInches, heightInches, sizingDescription }
}

/** Convert every mesh in an Object3D tree into welded ThreeMesh geometry. */
function object3DToGeometry(object: THREE.Object3D, layerId: string): ImportedGeometry {
	object.updateMatrixWorld(true)

	// Pre-count triangles so we can refuse oversized meshes before doing work.
	let triangleCount = 0
	object.traverse((child) => {
		if (child instanceof THREE.Mesh && child.geometry instanceof THREE.BufferGeometry) {
			const g = child.geometry
			triangleCount += Math.floor((g.index ? g.index.count : g.getAttribute('position')?.count ?? 0) / 3)
		}
	})
	if (triangleCount === 0) throw new Error('The file contains no triangle geometry.')
	if (triangleCount > MAX_IMPORT_TRIANGLES) {
		throw new Error(
			`This mesh has ${triangleCount.toLocaleString()} triangles — the current renderer handles up to ${MAX_IMPORT_TRIANGLES.toLocaleString()}. Please simplify it and try again.`,
		)
	}

	const vertices: Record<string, Vertex> = {}
	const edges: Record<string, Edge> = {}
	const faces: Record<string, Face> = {}
	const vertexByKey = new Map<string, string>()
	const edgeByKey = new Set<string>()

	const getVertexId = (x: number, y: number, z: number): string => {
		const key = `${Math.round(x / WELD_TOLERANCE)},${Math.round(y / WELD_TOLERANCE)},${Math.round(z / WELD_TOLERANCE)}`
		const existing = vertexByKey.get(key)
		if (existing) return existing
		const id = genId()
		vertices[id] = { id, x, y, z }
		vertexByKey.set(key, id)
		return id
	}

	const ensureEdge = (a: string, b: string): void => {
		const key = a < b ? `${a}|${b}` : `${b}|${a}`
		if (edgeByKey.has(key)) return
		edgeByKey.add(key)
		const id = genId()
		edges[id] = { id, v1: a, v2: b, soft: false, smooth: false, layerId, hidden: false }
	}

	const pa = new THREE.Vector3()
	const pb = new THREE.Vector3()
	const pc = new THREE.Vector3()

	const addTriangle = (): void => {
		const va = getVertexId(pa.x, pa.y, pa.z)
		const vb = getVertexId(pb.x, pb.y, pb.z)
		const vc = getVertexId(pc.x, pc.y, pc.z)
		if (va === vb || vb === vc || vc === va) return // degenerate after welding
		const ab = new THREE.Vector3().subVectors(pb, pa)
		const ac = new THREE.Vector3().subVectors(pc, pa)
		const n = new THREE.Vector3().crossVectors(ab, ac)
		if (n.lengthSq() < 1e-12) return
		n.normalize()
		const id = genId()
		faces[id] = {
			id,
			vertices: [va, vb, vc],
			normal: [n.x, n.y, n.z],
			materialId: null,
			layerId,
			hidden: false,
			reversed: false,
		}
		ensureEdge(va, vb)
		ensureEdge(vb, vc)
		ensureEdge(vc, va)
	}

	object.traverse((child) => {
		if (!(child instanceof THREE.Mesh) || !(child.geometry instanceof THREE.BufferGeometry)) return
		const geom = child.geometry
		const pos = geom.getAttribute('position')
		if (!pos) return
		const index = geom.index
		const count = index ? index.count : pos.count
		const mirrored = child.matrixWorld.determinant() < 0
		for (let i = 0; i + 2 < count; i += 3) {
			const i0 = index ? index.getX(i) : i
			const second = i + (mirrored ? 2 : 1)
			const third = i + (mirrored ? 1 : 2)
			const i1 = index ? index.getX(second) : second
			const i2 = index ? index.getX(third) : third
			pa.fromBufferAttribute(pos, i0).applyMatrix4(child.matrixWorld)
			pb.fromBufferAttribute(pos, i1).applyMatrix4(child.matrixWorld)
			pc.fromBufferAttribute(pos, i2).applyMatrix4(child.matrixWorld)
			addTriangle()
		}
	})

	if (Object.keys(faces).length === 0) throw new Error('The file contains no usable (non-degenerate) triangles.')
	return { vertices, edges, faces, triangleCount }
}

interface ParsedForeignFile {
	object: THREE.Object3D
	svg?: Omit<ParsedSVG, 'object'>
}

/** Prevent imported model files from causing background network requests. */
function createLocalOnlyLoadingManager(): THREE.LoadingManager {
	const manager = new THREE.LoadingManager()
	manager.setURLModifier((url) => (/^(?:blob|data):/i.test(url) ? url : 'data:application/octet-stream;base64,'))
	return manager
}

function assertGLTFResourcesAreEmbedded(text: string): void {
	let document: unknown
	try {
		document = JSON.parse(text)
	} catch {
		throw new Error('glTF file is not valid JSON.')
	}
	if (typeof document !== 'object' || document === null) throw new Error('glTF file does not contain a JSON object.')
	const gltf = document as { buffers?: Array<{ uri?: unknown }>; images?: Array<{ uri?: unknown }> }
	const resources = [...(Array.isArray(gltf.buffers) ? gltf.buffers : []), ...(Array.isArray(gltf.images) ? gltf.images : [])]
	if (resources.some((resource) => typeof resource?.uri === 'string' && !resource.uri.startsWith('data:'))) {
		throw new Error('External glTF resources are blocked for privacy. Use a self-contained GLB or a glTF with embedded data URLs.')
	}
}

async function parseForeignFile(file: File): Promise<ParsedForeignFile> {
	const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
	if (ext === 'stl') {
		const { STLLoader } = await import('three/addons/loaders/STLLoader.js')
		const geometry = new STLLoader().parse(await file.arrayBuffer())
		return { object: new THREE.Mesh(geometry) }
	}
	if (ext === 'obj') {
		const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js')
		return { object: new OBJLoader().parse(await file.text()) }
	}
	if (ext === 'fbx') {
		const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js')
		return { object: new FBXLoader(createLocalOnlyLoadingManager()).parse(await file.arrayBuffer(), '') }
	}
	if (ext === 'glb' || ext === 'gltf') {
		const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')
		const source = ext === 'gltf' ? await file.text() : await file.arrayBuffer()
		if (typeof source === 'string') assertGLTFResourcesAreEmbedded(source)
		const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
			new GLTFLoader(createLocalOnlyLoadingManager()).parse(source, '', resolve, reject)
		})
		// glTF world distances are meters. Apply the conversion outside the
		// node hierarchy so translations and mesh positions scale together.
		const root = new THREE.Group()
		root.scale.setScalar(UNIT_TO_INCHES.m)
		root.add(gltf.scene)
		return { object: root }
	}
	if (ext === 'svg') {
		const parsed = await parseSVG(await file.text())
		return {
			object: parsed.object,
			svg: {
				widthInches: parsed.widthInches,
				heightInches: parsed.heightInches,
				sizingDescription: parsed.sizingDescription,
			},
		}
	}
	throw new Error(`Unsupported file type ".${ext}" — supported: STL, OBJ, FBX, glTF (.gltf/.glb), SVG.`)
}

/**
 * Convert a parsed Object3D into a new component definition + one instance
 * placed at the active context origin, commit it to the store and select it.
 * Returns the new instance id. Throws on empty/oversized meshes.
 */
export function importObjectAsComponent(object: THREE.Object3D, name: string, description = ''): string {
	const store = useSceneStore.getState()
	const model = store.model
	const geo = object3DToGeometry(object, model.activeLayerId)

	const defId = genId()
	const instId = genId()
	const newModel: SceneModel = {
		...model,
		componentDefinitions: {
			...model.componentDefinitions,
			[defId]: {
				id: defId,
				name,
				description,
				isGroup: false,
				geometry: { vertices: geo.vertices, edges: geo.edges, faces: geo.faces, instances: {} },
			},
		},
	}
	const placed = insertInstance(newModel, store.editingPath, {
		id: instId, definitionId: defId, name: '', transform: [...IDENTITY_MAT4],
		layerId: model.activeLayerId, hidden: false, locked: false,
	})
	if (!store.applyModel(placed)) throw new Error('Could not place the component in this hierarchy.')
	store.setSelection([instId])
	store.pushToHistory(`Import ${name}`)
	return instId
}

/**
 * Import a foreign mesh file as a new component definition with one instance
 * placed at the origin (named after the file). `fileArg` bypasses the picker
 * (programmatic import, e.g. future drag-and-drop).
 */
export async function importForeignFile(fileArg?: File, accept = '.stl,.obj,.fbx,.glb,.gltf,.svg'): Promise<void> {
	const file = fileArg ?? (await pickFile(accept))
	if (!file) return
	try {
		if (file.size > MAX_FOREIGN_FILE_BYTES) {
			throw new Error('File is larger than the 100 MB safety limit.')
		}
		const start = useSceneStore.getState()
		const parsed = await parseForeignFile(file)
		if (parsed.svg) {
			const settings = await showSVGImportDialog({
				fileName: file.name,
				widthInches: parsed.svg.widthInches,
				heightInches: parsed.svg.heightInches,
				sizingDescription: parsed.svg.sizingDescription,
			})
			if (!settings) return
			parsed.object.scale.multiplyScalar(settings.scale)
		}
		if (!isSceneCurrent(start)) throw new Error('The model or editing context changed. Import the file again.')
		const baseName = file.name.replace(/\.[^.]+$/, '')
		importObjectAsComponent(parsed.object, baseName, `Imported from ${file.name}`)
		const size = parsed.svg
			? ` at ${formatLength(parsed.svg.widthInches * parsed.object.scale.x)} × ${formatLength(parsed.svg.heightInches * parsed.object.scale.y)}`
			: ''
		showToast(`Imported "${file.name}"${size}.`, 'success')
	} catch (e) {
		showToast(`Could not import "${file.name}": ${e instanceof Error ? e.message : String(e)}`, 'error')
	}
}
