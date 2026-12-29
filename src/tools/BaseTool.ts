/**
 * BaseTool — abstract base class for all drawing/editing tools.
 * Tools receive mouse and keyboard events and interact with stores.
 */

import type { ToolId, InferenceResult, Vec3, SceneModel } from '@/types'
import type { CameraController } from '@/renderer/CameraController'
import type * as THREE from 'three'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { computeInference } from '@/core/InferenceEngine'
import type { AxisLock } from '@/core/InferenceEngine'
import { rayFromCamera, screenToNDC, worldToScreen } from '@/utils/math3d'
import { getFocusModel, withEditContext } from '@/core/EditContext'
import { getFaceVertexPositions } from '@/core/GeometryModel'
import { getFaceHoleLoops } from '@/core/FaceGeometry'
import type { ParsedMeasurement } from '@/utils/measurement'

/** Methods tools may call on the preview/temp-object layer. */
export interface ToolPreviewAPI {
	clearTemp(): void
	addTempLine(p1: Vec3, p2: Vec3, color?: number): THREE.Line
	addTempPoint(pos: Vec3, color?: number, size?: number): THREE.Mesh
	addTempPolygon(points: Vec3[], color?: number, opacity?: number, holes?: Vec3[][]): THREE.Mesh
	addTempCircle(center: Vec3, radius: number, segments?: number, color?: number, normal?: Vec3): THREE.Line
	addTempBox(min: Vec3, max: Vec3, color?: number): THREE.LineSegments
}

/** Methods tools may call on the inference/overlay renderer. */
export interface ToolInferenceAPI {
	clear(): void
	render(inference: InferenceResult | null, mouseX: number, mouseY: number, startPoint?: Vec3, autoClear?: boolean): void
	renderGizmoLine(worldStart: Vec3, worldEnd: Vec3, color: string, dashed?: boolean): void
	renderRubberBand(x1: number, y1: number, x2: number, y2: number): void
}

export interface ToolContext {
	camera: THREE.Camera
	sceneSync: ToolPreviewAPI
	cameraController: CameraController
	inferenceRenderer: ToolInferenceAPI
	canvas: HTMLCanvasElement
	getCanvasSize(): { width: number; height: number }
	isPointInsideEditBoundary(x: number, y: number): boolean
}

export abstract class BaseTool {
	abstract readonly id: ToolId
	abstract readonly name: string
	abstract readonly cursor: string
	abstract readonly statusText: string

	protected ctx!: ToolContext
	protected axisLock: AxisLock = 'none'
	protected lastInference: InferenceResult | null = null
	protected mouseX = 0
	protected mouseY = 0
	/** True while the current axisLock was engaged by holding Shift. */
	private shiftLocked = false

	activate(ctx: ToolContext): void {
		this.ctx = ctx
		useToolStore.getState().setCursor(this.cursor)
		useToolStore.getState().setStatusText(this.statusText)
		useToolStore.getState().setMeasurement('')
	}

	deactivate(): void {
		this.axisLock = 'none'
		this.shiftLocked = false
		this.lastInference = null
		if (this.ctx) {
			this.ctx.inferenceRenderer.clear()
			this.ctx.sceneSync.clearTemp()
		}
	}

	// Override in subclasses
	onMouseDown(_e: MouseEvent): void {}
	onMouseMove(_e: MouseEvent): void {}
	onMouseUp(_e: MouseEvent): void {}
	onMouseDblClick(_e: MouseEvent): void {}
	onKeyDown(_e: KeyboardEvent): void {
		this.handleAxisLock(_e)
	}
	onKeyUp(e: KeyboardEvent): void {
		// Releasing Shift ends a shift-held inference lock (SketchUp behavior).
		if (e.key === 'Shift' && this.shiftLocked) {
			this.shiftLocked = false
			this.axisLock = 'none'
		}
	}

	/**
	 * Apply a typed VCB measurement to the operation in progress, or re-apply
	 * it to the just-committed operation (SketchUp behavior). Returns false if
	 * the value is not applicable in the tool's current state — the VCB field
	 * flashes to signal invalid input.
	 */
	applyMeasurement(_parsed: ParsedMeasurement): boolean {
		return false
	}

	/** Accept numeric corrections after an operation, without taking over
	 * the idle numpad view shortcuts. Tools opt in with their commit record. */
	canReapplyMeasurement(): boolean {
		return false
	}

	protected canReapply(expectedRevision: number | undefined): boolean {
		const store = this.scene
		return store.historyRevision === expectedRevision && store.historyIndex >= 1 &&
			store.model === store.history[store.historyIndex].model
	}

	/**
	 * Re-apply a just-committed operation with an exact typed value.
	 *
	 * Recompute from the immutable pre-operation model. Repeated adjustments
	 * replace the same entry. Changing context, navigating history or making
	 * another edit invalidates the revision even if the cursor hasn't moved.
	 */
	protected reapplyLastCommit(
		expectedRevision: number,
		description: string,
		recompute: (baseModel: SceneModel) => SceneModel | null,
		selection?: () => string[],
	): boolean {
		if (!this.canReapply(expectedRevision)) return false
		const store = this.scene
		const base = store.history[store.historyIndex - 1].model
		// Route the recompute through the open edit context (identity at root).
		let recomputed: SceneModel | null = null
		const next = withEditContext(base, store.editingPath, m => {
			recomputed = recompute(m)
			return recomputed ?? m
		})
		if (!recomputed || !store.applyModel(next)) return false
		if (selection) store.setSelection(selection())
		store.replaceTopHistoryEntry(description)
		return true
	}

	// ─── Shared Utilities ──────────────────────────────────────────────────────

	protected getCanvasPos(e: MouseEvent): { x: number; y: number } {
		const rect = this.ctx.canvas.getBoundingClientRect()
		return { x: e.clientX - rect.left, y: e.clientY - rect.top }
	}

	/**
	 * The model tools should read for picking, inference and geometry lookups:
	 * the full model at root, or the open edit context's focus model (context
	 * geometry in world coordinates, everything outside excluded).
	 */
	protected getEditModel(): SceneModel {
		const s = useSceneStore.getState()
		return getFocusModel(s.model, s.editingPath)
	}

	/** Use the same cutouts for a hover overlay as for picking and drawing. */
	protected highlightFace(model: SceneModel, id: string, color: number, opacity: number): void {
		const face = model.faces[id]
		if (!face) return
		this.ctx.sceneSync.addTempPolygon(
			getFaceVertexPositions(model, face), color, opacity, getFaceHoleLoops(model, face).points,
		)
	}

	/**
	 * Apply a pure model operation to the open edit context and store the
	 * resulting full model. At root this is `applyModel(fn(model))` exactly.
	 */
	protected applyEdit(fn: (m: SceneModel) => SceneModel): void {
		const s = useSceneStore.getState()
		s.applyModel(withEditContext(s.model, s.editingPath, fn))
	}

	protected computeInferenceAt(x: number, y: number, startPoint?: Vec3): InferenceResult {
		const { width, height } = this.ctx.getCanvasSize()
		const model = this.getEditModel()
		const result = computeInference({
			camera: this.ctx.camera,
			canvasWidth: width,
			canvasHeight: height,
			model,
			mouseX: x,
			mouseY: y,
			startPoint,
			axisLock: this.axisLock,
			snapRadius: 12,
		})
		this.lastInference = result
		return result
	}

	protected handleAxisLock(e: KeyboardEvent): void {
		// Arrow-key axis locks (SketchUp Web parity). Arrows are mapped to the
		// RENDERED axis colors of this app: X=red, Y=green (vertical), Z=blue.
		switch (e.key) {
			case 'ArrowRight':
				e.preventDefault()
				this.toggleAxisLock('x') // red
				return
			case 'ArrowLeft':
				e.preventDefault()
				this.toggleAxisLock('y') // green
				return
			case 'ArrowUp':
				e.preventDefault()
				this.toggleAxisLock('z') // blue
				return
			case 'ArrowDown':
				e.preventDefault()
				this.toggleDirectionLock()
				return
			case 'Shift':
				if (!e.repeat && !this.shiftLocked) this.engageShiftLock()
				return
		}
		switch (e.key.toLowerCase()) {
			case 'x':
				this.toggleAxisLock('x')
				break
			case 'y':
				this.toggleAxisLock('y')
				break
			case 'z':
				this.toggleAxisLock('z')
				break
			case 'escape':
				this.onEscape()
				break
		}
	}

	private toggleAxisLock(axis: 'x' | 'y' | 'z'): void {
		this.axisLock = this.axisLock === axis ? 'none' : axis
		this.shiftLocked = false
	}

	/**
	 * ArrowDown: lock parallel/perpendicular to the active reference direction
	 * (the current magenta inference); pressed again — or with no reference
	 * direction active — it clears any lock.
	 */
	private toggleDirectionLock(): void {
		this.shiftLocked = false
		if (typeof this.axisLock === 'object' && this.axisLock.kind === 'direction') {
			this.axisLock = 'none'
			return
		}
		const inf = this.lastInference
		if (inf && (inf.type === 'parallel' || inf.type === 'perpendicular') && inf.direction) {
			this.axisLock = { kind: 'direction', direction: inf.direction, inferenceType: inf.type }
		} else {
			this.axisLock = 'none'
		}
	}

	/**
	 * Shift press: hold the CURRENT inference as a constraint until release —
	 * axis lock when on-axis, direction lock when parallel/perpendicular,
	 * plane lock when on a face (or the ground).
	 */
	private engageShiftLock(): void {
		const inf = this.lastInference
		if (!inf) return
		let lock: AxisLock = 'none'
		if (inf.type === 'onAxis' && inf.axisColor) {
			lock = inf.axisColor === 'red' ? 'x' : inf.axisColor === 'blue' ? 'z' : 'y'
		} else if ((inf.type === 'parallel' || inf.type === 'perpendicular') && inf.direction) {
			lock = { kind: 'direction', direction: inf.direction, inferenceType: inf.type }
		} else if (inf.type === 'onFace' && inf.planeNormal) {
			lock = { kind: 'plane', normal: inf.planeNormal, origin: inf.position, label: 'On Face (locked)' }
		}
		if (lock === 'none') return
		this.axisLock = lock
		this.shiftLocked = true
	}

	protected onEscape(): void {
		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()
	}

	protected get scene() {
		return useSceneStore.getState()
	}
	protected get tool() {
		return useToolStore.getState()
	}

	// ─── Shared Helpers ─────────────────────────────────────────────────────────

	/** Build a camera ray from canvas pixel coordinates. */
	protected getRay(x: number, y: number, width: number, height: number) {
		return rayFromCamera(...screenToNDC(x, y, width, height), this.ctx.camera)
	}

	/** Project a world position to canvas pixel coordinates. */
	protected worldToScreen(pos: Vec3, width: number, height: number): [number, number] {
		return worldToScreen(pos, this.ctx.camera, width, height)
	}

	/**
	 * Approximate world-units-per-screen-pixel at a world point — used to size
	 * screen-stable gizmos (protractor radius, scale grips).
	 */
	protected worldPerPixel(at: Vec3): number {
		const cam = this.ctx.camera
		// P4.4c: a hidden/not-yet-laid-out canvas reports 0 — clamp so callers
		// never divide by zero (NaN gizmo sizes would poison downstream math).
		const height = Math.max(1, this.ctx.getCanvasSize().height)
		const persp = cam as THREE.PerspectiveCamera
		if (persp.isPerspectiveCamera) {
			const dx = at[0] - persp.position.x
			const dy = at[1] - persp.position.y
			const dz = at[2] - persp.position.z
			const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
			return (2 * dist * Math.tan((persp.fov * Math.PI) / 360)) / height
		}
		const ortho = cam as THREE.OrthographicCamera
		return (ortho.top - ortho.bottom) / (ortho.zoom * height)
	}
}
