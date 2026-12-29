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
	/**
	 * Segment of a drawn curve (arc/circle/polygon perimeter). Curve edges
	 * render and pick like normal edges — unlike `soft`, which hides the
	 * line — but extrusion treats them as curve-like, so the vertical side
	 * edges of a pushed/pulled curve-bounded face become soft+smooth
	 * (SketchUp curve semantics). Optional: absent means false.
	 */
	curve?: boolean
}

export interface Face {
	id: string
	vertices: string[] // ordered vertex ids forming the loop (CCW from outside)
	normal: [number, number, number]
	materialId: string | null
	layerId: string
	hidden: boolean
	reversed: boolean
	/**
	 * Inner hole loops (island subtraction). Each entry is a closed ring of
	 * vertex ids lying strictly inside the outer loop — created when a closed
	 * shape is drawn fully inside this face (SketchUp island behavior: the
	 * island gets its own face on top, this face excludes the island region).
	 * Winding is NOT guaranteed relative to the outer loop — consumers
	 * normalize on use. Optional: absent/empty = solid face.
	 */
	holes?: string[][]
	/** Interleaved UV pairs for an imported triangle. Clear when remeshing. */
	uvs?: number[]
}

// ─── Groups & Components ────────────────────────────────────────────────────
// SketchUp-faithful model: a ComponentDefinition owns its own geometry dicts
// (definition-local sub-model); a ComponentInstance references a definition
// plus a 4x4 world transform. A *Group* is simply a definition flagged
// `isGroup` with a single instance — exactly how SketchUp models groups.

export interface DefinitionGeometry {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
	/**
	 * Child component instances nested inside this definition. Transforms are
	 * local to the definition's own coordinate system. Optional for backward
	 * compatibility with models persisted before nesting existed.
	 */
	instances?: Record<string, ComponentInstance>
}

export interface ComponentDefinition {
	id: string
	name: string
	description: string
	/** True when this definition backs a Group (single-instance wrapper). */
	isGroup: boolean
	/** Definition-local geometry, in the definition's own coordinate system. */
	geometry: DefinitionGeometry
}

export interface ComponentInstance {
	id: string
	definitionId: string
	/** Per-instance name; empty string falls back to the definition name. */
	name: string
	transform: number[] // 16-element column-major 4x4 matrix
	layerId: string
	hidden: boolean
	locked: boolean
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
	/** Imported surface properties. Omitted on ordinary editor paint. */
	doubleSided?: boolean
	alphaCutoff?: number
	blendTexture?: boolean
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
	/**
	 * Measurement start point the guide point was placed from. Rendered as a
	 * dashed connector (SketchUp look). Optional — legacy guide points render
	 * as a bare marker.
	 */
	anchor?: [number, number, number]
}

export interface GuideLine {
	id: string
	type: 'line'
	origin: [number, number, number]
	direction: [number, number, number]
}

export type Guide = GuidePoint | GuideLine

// ─── Annotations (P2.6) ──────────────────────────────────────────────────────
// Dimensions and leader text are MODEL data (persist, undo, tags). Both live
// at the ROOT level in world coordinates (like guides/section planes — the
// SketchUp per-context attachment is deferred). 3D Text is NOT an annotation:
// it generates ordinary component geometry (see tools/ThreeDTextTool).

export interface DimensionAnnotation {
	kind: 'dimension'
	id: string
	/** Measured endpoints (world). Static — not linked to model vertices, so
	 *  the displayed length never re-associates after geometry edits
	 *  (SketchUp dimensions are static once placed; re-association deferred). */
	a: Vec3
	b: Vec3
	/** Offset of the dimension line from the segment ab (perpendicular to ab,
	 *  in the plane containing ab and the placement cursor). */
	offset: Vec3
	/** Text override; undefined = formatted distance |b − a|. */
	text?: string
	layerId: string
	hidden: boolean
}

export interface TextAnnotation {
	kind: 'text'
	id: string
	/** 3D point the leader pins to (world). */
	anchor: Vec3
	/** Draw the leader line from anchor to the label. */
	leader: boolean
	/** Label offset from the projected anchor, in screen pixels. */
	screenOffset: [number, number]
	text: string
	layerId: string
	hidden: boolean
}

export type Annotation = DimensionAnnotation | TextAnnotation

// ─── Section Planes ──────────────────────────────────────────────────────────
// SketchUp-style section planes. ROOT-LEVEL ONLY this pass — SketchUp nests
// section planes inside groups/components (each context can carry its own);
// nesting is deferred. Only ONE plane may be `active` (cutting) at a time —
// SketchUp allows one active plane per context; with root-only planes that
// collapses to a single global active plane.

export interface SectionPlane {
	id: string
	name: string
	/** A point on the plane (world coordinates). */
	origin: Vec3
	/** Unit plane normal. Geometry on the side the normal points TO is cut away. */
	normal: Vec3
	/** True while this plane is cutting (at most one active plane at a time). */
	active: boolean
	/** Hides the plane WIDGET only — an active hidden plane still cuts. */
	hidden: boolean
}

// ─── Scenes ──────────────────────────────────────────────────────────────────
// SketchUp-style saved scenes. Scenes are MODEL data (they persist and ride
// through undo/redo). Order matters — the array order is the tab order.

export interface SceneCameraState {
	position: Vec3
	target: Vec3
	up: Vec3
	mode: 'perspective' | 'orthographic'
}

/** Snapshot of the view options a scene restores (mirrors uiStore ViewOptions). */
export interface SceneViewOptions {
	shadows: boolean
	axes: boolean
	groundPlane: boolean
	skyBackground: boolean
	edgesVisible: boolean
}

/**
 * Display style state a scene can capture (P3.8 — Styles panel settings).
 * Mirrors the uiStore styleSettings shape. Optional on SceneRecord: scenes
 * saved before P3.8 have none and leave the current style untouched.
 */
export interface SceneStyleState {
	/** Edge line color override (SceneSync edge material). */
	edgeColor: string
	/** Horizon shader sky color + renderer clear color. */
	skyColor: string
	/** Horizon shader ground color + ground plane material color. */
	groundColor: string
	/** THREE.FogExp2 on the scene, color-matched to the sky. */
	fogEnabled: boolean
	/** FogExp2 density (world units are inches; ~0.002 is a gentle haze). */
	fogDensity: number
	/** Sun azimuth in degrees (0–360, from +X toward +Z). */
	sunAzimuth: number
	/** Sun altitude in degrees above the horizon (5–90). */
	sunAltitude: number
}

export interface SceneRecord {
	id: string
	name: string
	camera: SceneCameraState
	renderStyle: RenderStyle
	viewOptions: SceneViewOptions
	/** layerId → visible, captured at scene save/update time. */
	layerVisibility: Record<string, boolean>
	// SketchUp's per-scene "properties to save" — which aspects activation applies.
	includeCamera: boolean
	includeStyle: boolean
	includeLayers: boolean
	/**
	 * Per-scene section state (SketchUp parity, minimal): which section plane
	 * is active (cutting) when the scene activates. Applied with the
	 * include-style flag. Optional — scenes saved before P2.5 have none and
	 * leave section state untouched on activation. Deeper per-scene section
	 * data (per-plane visibility, per-context planes) is deferred.
	 */
	sectionState?: { activePlaneId: string | null }
	/**
	 * Per-scene display style (P3.8): edge/background colors, fog, sun.
	 * Applied with the include-style flag. Optional — scenes saved before
	 * P3.8 have none and leave the current style settings untouched.
	 */
	styleState?: SceneStyleState
	/** Small PNG data URL shown in the Scenes panel. Optional; kept ~160px wide. */
	thumbnail?: string
}

// ─── Drawing Axes (P2.10) ────────────────────────────────────────────────────
// SketchUp Axes tool: relocates the model's drawing origin/orientation used by
// the axes helper display and axis-lock inference. Absent = world default
// (origin [0,0,0], x/y/z = world X/Y/Z). Always stored ORTHONORMAL and
// right-handed (zDir = xDir × yDir); fileFormat re-orthonormalizes on load.
// NOTE: the ground-plane drawing fallback intentionally stays the WORLD ground
// (y = 0) — SketchUp's custom axes don't move the ground plane either.

export interface ModelAxes {
	origin: Vec3
	xDir: Vec3
	yDir: Vec3
	zDir: Vec3
}

// ─── Units (P3.7) ────────────────────────────────────────────────────────────
// Display/parse units are MODEL data (they save into the file and ride
// through undo/redo). World units remain INCHES internally everywhere — the
// units setting changes only how lengths/areas are formatted and how plain
// (unit-less) VCB numbers are interpreted. Absent = imperial feet-inches.

/** Display length unit. 'ftin' = SketchUp-style composite feet & inches. */
export type LengthUnit = 'ftin' | 'in' | 'ft' | 'mm' | 'cm' | 'm'

export interface ModelUnits {
	system: 'imperial' | 'metric'
	lengthUnit: LengthUnit
	/** Decimal places for formatted output (0–4). */
	precision: number
}

// ─── Model ───────────────────────────────────────────────────────────────────

export interface SceneModel {
	vertices: Record<string, Vertex>
	edges: Record<string, Edge>
	faces: Record<string, Face>
	componentDefinitions: Record<string, ComponentDefinition>
	componentInstances: Record<string, ComponentInstance>
	materials: Record<string, Material>
	layers: Record<string, Layer>
	guides: Record<string, Guide>
	/** Section planes (ROOT-LEVEL ONLY this pass — see SectionPlane docs). */
	sectionPlanes: Record<string, SectionPlane>
	/** Dimensions + leader text (ROOT-LEVEL ONLY — see Annotation docs). */
	annotations: Record<string, Annotation>
	/** Ordered saved scenes (tab order). */
	scenes: SceneRecord[]
	/** Custom drawing axes (P2.10). Absent = world default. */
	axes?: ModelAxes
	/** Display/parse units (P3.7). Absent = imperial feet-inches, precision 2. */
	units?: ModelUnits
	activeLayerId: string
}

// ─── Selection ───────────────────────────────────────────────────────────────

export type SelectionMode = 'entity' | 'face' | 'edge' | 'vertex' | 'instance'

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
	| 'freehand'
	| 'arc'
	| 'arccenter'
	| 'pie'
	| 'rectangle'
	| 'rotatedrectangle'
	| 'circle'
	| 'polygon'
	| 'pushpull'
	| 'followme'
	| 'move'
	| 'rotate'
	| 'scale'
	| 'offset'
	| 'tapemeasure'
	| 'protractor'
	| 'axes'
	| 'dimension'
	| 'text'
	| 'threedtext'
	| 'sectionplane'
	| 'orbit'
	| 'pan'
	| 'zoomwindow'
	| 'walk'
	| 'lookaround'
	| 'positioncamera'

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
	/** Unit direction of the inference line (onAxis / parallel / perpendicular / from-point) */
	direction?: Vec3
	/** Plane normal for onFace results (real face, instance face, ground, or locked plane) */
	planeNormal?: Vec3
	/** True while the inference is held by an explicit lock (Shift / axis keys) */
	locked?: boolean
}

// ─── Render Style ────────────────────────────────────────────────────────────

export type RenderStyle = 'shaded' | 'wireframe' | 'hiddenLine' | 'monochrome' | 'xray' | 'colorbytag'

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

export type ExportFormat = 'obj' | 'gltf' | 'glb' | 'stl' | 'svg' | 'json'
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
