/**
 * AxesTool — re-origin/reorient the model's drawing axes (P2.10).
 *
 * SketchUp Axes tool subset:
 *  1. Click 1 places the new ORIGIN (inference-snapped).
 *  2. Click 2 sets the RED (x) direction — origin → click, any plane.
 *  3. Click 3 sets the GREEN (y) direction, projected perpendicular to red;
 *     BLUE (z) = red × green. Commit is one undoable model change.
 *
 * Escape steps back one phase. The committed axes drive the axes helper
 * display and axis-lock inference (see core/Axes.ts for the deliberate
 * partial scope: the ground plane stays the world ground, and axis colors/
 * labels are unchanged). "Reset Axes" lives in the Tools menu and the
 * viewport context menu whenever custom axes exist.
 */

import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { vec3Sub, vec3Add, vec3Scale, vec3Dot, vec3Normalize, vec3Length } from '@/utils/math3d'
import { getModelAxes, orthonormalizeAxes, setModelAxes } from '@/core/Axes'

type Phase = 'origin' | 'xdir' | 'ydir'

// Axis helper tube colors (ViewportRenderer) — the preview matches them.
const COLOR_RED = 0xcc3311
const COLOR_GREEN = 0x22bb55
const COLOR_BLUE = 0x3366dd

export class AxesTool extends BaseTool {
	readonly id: ToolId = 'axes'
	readonly name = 'Axes'
	readonly cursor = 'crosshair'
	readonly statusText = 'Axes: Click to place the new axes origin.'

	private phase: Phase = 'origin'
	private origin: Vec3 | null = null
	private xDir: Vec3 | null = null

	activate(ctx: Parameters<BaseTool['activate']>[0]): void {
		super.activate(ctx)
		this.updateStatus()
	}

	deactivate(): void {
		super.deactivate()
		this.resetOperation()
	}

	private resetOperation(): void {
		this.phase = 'origin'
		this.origin = null
		this.xDir = null
	}

	private updateStatus(): void {
		const text =
			this.phase === 'origin'
				? this.statusText
				: this.phase === 'xdir'
					? 'Axes: Click to set the red (x) axis direction.'
					: 'Axes: Click to set the green (y) axis direction.'
		useToolStore.getState().setStatusText(text)
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.origin ?? undefined)
		if (inference.type === 'none') return

		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()

		if (this.phase === 'origin') {
			// Ghost of the current axes orientation following the cursor.
			this.drawAxesPreview(inference.position, null, null)
		} else if (this.phase === 'xdir' && this.origin) {
			const v = vec3Sub(inference.position, this.origin)
			const x = vec3Length(v) > 1e-9 ? vec3Normalize(v) : null
			this.drawAxesPreview(this.origin, x, null)
			this.ctx.sceneSync.addTempLine(this.origin, inference.position, COLOR_RED)
		} else if (this.phase === 'ydir' && this.origin && this.xDir) {
			const ortho = orthonormalizeAxes(this.origin, this.xDir, vec3Sub(inference.position, this.origin))
			this.drawAxesPreview(this.origin, this.xDir, ortho ? ortho.yDir : null, ortho ? ortho.zDir : null)
			this.ctx.sceneSync.addTempLine(this.origin, inference.position, COLOR_GREEN)
		}

		this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.origin ?? undefined)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.origin ?? undefined)
		if (inference.type === 'none') return
		const p = inference.position

		if (this.phase === 'origin') {
			this.origin = p
			this.phase = 'xdir'
		} else if (this.phase === 'xdir' && this.origin) {
			const v = vec3Sub(p, this.origin)
			if (vec3Length(v) < 1e-6) return
			this.xDir = vec3Normalize(v)
			this.phase = 'ydir'
		} else if (this.phase === 'ydir' && this.origin && this.xDir) {
			const ortho = orthonormalizeAxes(this.origin, this.xDir, vec3Sub(p, this.origin))
			if (!ortho) return // degenerate (parallel to red) — keep waiting
			const s = useSceneStore.getState()
			s.applyModel(setModelAxes(s.model, ortho))
			s.pushToHistory('Set Axes')
			useToolStore.getState().setStatusText('Axes: Drawing axes updated.')
			this.resetOperation()
			this.ctx.sceneSync.clearTemp()
			return
		}
		this.updateStatus()
	}

	/** Escape steps back one phase. */
	protected onEscape(): void {
		super.onEscape()
		if (this.phase === 'ydir') {
			this.phase = 'xdir'
			this.xDir = null
		} else if (this.phase === 'xdir') {
			this.phase = 'origin'
			this.origin = null
		}
		this.updateStatus()
	}

	// ─── Preview ───────────────────────────────────────────────────────────────

	/**
	 * Screen-stable axes trident at `at`. Missing directions fall back to the
	 * model's current axes so the ghost always shows a full frame.
	 */
	private drawAxesPreview(at: Vec3, x: Vec3 | null, y: Vec3 | null, z?: Vec3 | null): void {
		const current = getModelAxes(useSceneStore.getState().model)
		const len = this.worldPerPixel(at) * 90
		const stub = len * 0.25
		const draw = (dir: Vec3, color: number): void => {
			this.ctx.sceneSync.addTempLine(at, vec3Add(at, vec3Scale(dir, len)), color)
			this.ctx.sceneSync.addTempLine(at, vec3Add(at, vec3Scale(dir, -stub)), color)
		}
		draw(x ?? current.xDir, COLOR_RED)
		draw(y ?? (x ? vec3PerpFallback(x, current.yDir) : current.yDir), COLOR_GREEN)
		if (z) {
			draw(z, COLOR_BLUE)
		} else if (!x && !y) {
			draw(current.zDir, COLOR_BLUE)
		}
		this.ctx.sceneSync.addTempPoint(at, 0xffcc00, this.worldPerPixel(at) * 3)
	}
}

/** Best-effort perpendicular ghost for the green axis before it is chosen. */
function vec3PerpFallback(x: Vec3, preferred: Vec3): Vec3 {
	const projected = vec3Sub(preferred, vec3Scale(x, vec3Dot(preferred, x)))
	if (vec3Length(projected) > 1e-6) return vec3Normalize(projected)
	// preferred parallel to x — pick any perpendicular.
	const alt: Vec3 = Math.abs(x[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
	const p = vec3Sub(alt, vec3Scale(x, vec3Dot(alt, x)))
	return vec3Normalize(p)
}
