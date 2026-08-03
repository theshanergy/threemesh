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

/** Methods tools may call on the preview/temp-object layer. */
export interface ToolPreviewAPI {
	clearTemp(): void
	addTempLine(p1: Vec3, p2: Vec3, color?: number): THREE.Line
	addTempPoint(pos: Vec3, color?: number, size?: number): THREE.Mesh
	addTempPolygon(points: Vec3[], color?: number, opacity?: number): THREE.Mesh
	addTempCircle(center: Vec3, radius: number, segments?: number, color?: number): THREE.Line
	addTempBox(min: Vec3, max: Vec3, color?: number): THREE.LineSegments
	highlightFace(faceId: string, color?: number): void
	resetFaceHighlight(faceId: string, model: SceneModel): void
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

	activate(ctx: ToolContext): void {
		this.ctx = ctx
		useToolStore.getState().setCursor(this.cursor)
		useToolStore.getState().setStatusText(this.statusText)
		useToolStore.getState().setMeasurement('')
	}

	deactivate(): void {
		this.axisLock = 'none'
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
	onKeyUp(_e: KeyboardEvent): void {}

	// ─── Shared Utilities ──────────────────────────────────────────────────────

	protected getCanvasPos(e: MouseEvent): { x: number; y: number } {
		const rect = this.ctx.canvas.getBoundingClientRect()
		return { x: e.clientX - rect.left, y: e.clientY - rect.top }
	}

	protected computeInferenceAt(x: number, y: number, startPoint?: Vec3): InferenceResult {
		const { width, height } = this.ctx.getCanvasSize()
		const model = useSceneStore.getState().model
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
		switch (e.key.toLowerCase()) {
			case 'x':
				this.axisLock = this.axisLock === 'x' ? 'none' : 'x'
				break
			case 'y':
				this.axisLock = this.axisLock === 'y' ? 'none' : 'y'
				break
			case 'z':
				this.axisLock = this.axisLock === 'z' ? 'none' : 'z'
				break
			case 'escape':
				this.onEscape()
				break
		}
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
}
