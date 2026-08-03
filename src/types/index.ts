// ─── Core Geometry Types ────────────────────────────────────────────────────

export interface Vertex {
	id: string
	x: number
	y: number
	z: number
}

export interface Edge {
	id: string
	v1: string // vertex id
	v2: string // vertex id
	soft: boolean
	smooth: boolean
	layerId: string
	hidden: boolean
}

export interface Face {
	id: string
	vertices: string[] // ordered vertex ids forming the loop (CCW from outside)
	normal: [number, number, number]
	materialId: string | null
	layerId: string
	hidden: boolean
	reversed: boolean
}

export interface Group {
	id: string
	name: string
	entities: string[] // entity ids (vertices, edges, faces, nested groups)
	transform: number[] // 16-element column-major 4x4 matrix
	layerId: string
	hidden: boolean
	locked: boolean
}

export interface ComponentDefinition {
	id: string
	name: string
	description: string
	model: {
		vertices: Record<string, Vertex>
		edges: Record<string, Edge>
		faces: Record<string, Face>
	}
}

export interface ComponentInstance {
	id: string
	definitionId: string
	transform: number[] // 16-element column-major 4x4 matrix
	layerId: string
	hidden: boolean
}

// ─── Material ───────────────────────────────────────────────────────────────

export interface Material {
	id: string
	name: string
	color: string // hex color '#rrggbb'
	opacity: number // 0..1
	textureUrl?: string
	textureScaleU?: number
	textureScaleV?: number
}

// ─── Layer / Tag ─────────────────────────────────────────────────────────────

export interface Layer {
	id: string
	name: string
	visible: boolean
	locked: boolean
	color: string // hex color for display
}

// ─── Guide ───────────────────────────────────────────────────────────────────

export interface GuidePoint {
	id: string
	type: 'point'
	x: number
	y: number
	z: number
}

export interface GuideLine {
	id: string
	type: 'line'
	origin: [number, number, number]
	direction: [number, number, number]
}

export type Guide = GuidePoint | GuideLine

// ─── Scene ───────────────────────────────────────────────────────────────────

export interface SceneCamera {
	position: [number, number, number]
	target: [number, number, number]
	up: [number, number, number]
	fov: number
	near: number
	far: number
	orthographic: boolean
}

export interface SceneView {
	id: string
	name: string
	camera: SceneCamera
	shadowsEnabled: boolean
	fogEnabled: boolean
	renderStyle: RenderStyle
}

// ─── Model ───────────────────────────────────────────────────────────────────

export interface SceneModel {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
	groups: Record<string, Group>
	componentDefinitions: Record<string, ComponentDefinition>
	componentInstances: Record<string, ComponentInstance>
	materials: Record<string, Material>
	layers: Record<string, Layer>
	guides: Record<string, Guide>
	activeLayerId: string
}

// ─── Selection ───────────────────────────────────────────────────────────────

export type SelectionMode = 'entity' | 'face' | 'edge' | 'vertex'

export interface Selection {
	ids: string[]
	mode: SelectionMode
}

// ─── Tools ───────────────────────────────────────────────────────────────────

export type ToolId =
	| 'select'
	| 'eraser'
	| 'paint'
	| 'line'
	| 'arc'
	| 'rectangle'
	| 'circle'
	| 'polygon'
	| 'pushpull'
	| 'move'
	| 'rotate'
	| 'scale'
	| 'offset'
	| 'tapemeasure'
	| 'orbit'

// ─── Inference ───────────────────────────────────────────────────────────────

export type InferenceType = 'endpoint' | 'midpoint' | 'onEdge' | 'onFace' | 'onAxis' | 'intersection' | 'parallel' | 'perpendicular' | 'none'

export interface InferenceResult {
	type: InferenceType
	position: [number, number, number]
	entityId?: string
	axisColor?: 'red' | 'green' | 'blue'
	description?: string
	/** World position of the geometry element that drove a constrained snap */
	guideSource?: Vec3
	guideEntityType?: 'face' | 'edge' | 'vertex' | 'midpoint'
}

// ─── Render Style ────────────────────────────────────────────────────────────

export type RenderStyle = 'shaded' | 'wireframe' | 'hiddenLine' | 'monochrome' | 'xray'

// ─── Measurement ─────────────────────────────────────────────────────────────

export interface MeasurementDisplay {
	primary: string
	secondary?: string
	unit: string
}

// ─── History ─────────────────────────────────────────────────────────────────

export interface HistoryEntry {
	description: string
	model: SceneModel
	selection: Selection
}

// ─── Export Formats ──────────────────────────────────────────────────────────

export type ExportFormat = 'obj' | 'gltf' | 'glb' | 'stl' | 'json'
export type ImportFormat = 'obj' | 'gltf' | 'glb' | 'stl' | 'json'

// ─── Events ──────────────────────────────────────────────────────────────────

export interface ToolMouseEvent {
	x: number // canvas x
	y: number // canvas y
	button: number
	buttons: number
	ctrlKey: boolean
	shiftKey: boolean
	altKey: boolean
	metaKey: boolean
}

export interface ToolKeyEvent {
	key: string
	code: string
	ctrlKey: boolean
	shiftKey: boolean
	altKey: boolean
	metaKey: boolean
}

// ─── Vector Helpers ──────────────────────────────────────────────────────────

export type Vec3 = [number, number, number]
export type Vec2 = [number, number]
export type Mat4 = number[] // 16 elements, column-major
