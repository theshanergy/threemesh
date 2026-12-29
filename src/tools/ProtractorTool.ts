/**
 * ProtractorTool — angular construction guides (P2.7).
 *
 * SketchUp flow:
 *  1. Hover orients the protractor to the face under the cursor (ground
 *     fallback), exactly like the Rotate tool's protractor plane.
 *  2. Click 1 sets the VERTEX (protractor center) and locks the plane.
 *  3. Click 2 sets the BASE direction (the protractor's zero).
 *  4. Moving shows the angle readout (Shift = 15° snap, like Rotate);
 *     click 3 creates an infinite GUIDE LINE through the vertex at that
 *     angle in the protractor plane.
 *
 * A typed VCB angle (plain number, degrees) mid-phase-3 commits at the exact
 * angle; typed just after a commit re-places the guide exactly
 * (reapplyLastCommit pattern). Escape steps back one phase at a time.
 *
 * Guides are ordinary model.guides GuideLines (no new entity kind) and are
 * ROOT-ONLY like the Tape Measure's (P1.6 decision): while an edit context is
 * open the protractor still measures angles but creates no guides.
 */

import type { ToolId, Vec3, SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import {
	vec3Sub,
	vec3Add,
	vec3Scale,
	vec3Dot,
	vec3Cross,
	vec3Normalize,
	vec3Length,
	formatAngle,
	buildPlaneAxes,
} from '@/utils/math3d'
import { addGuide, GUIDE_EXTENT } from '@/core/GeometryModel'
import { raycastModel } from '@/core/InferenceEngine'
import { unitlessValue, type ParsedMeasurement } from '@/utils/measurement'

type Phase = 'vertex' | 'base' | 'angle'

const SNAP_STEP = (15 * Math.PI) / 180
const PROTRACTOR_COLOR = 0x1a73e8
const GUIDE_PREVIEW_COLOR = 0x8a8a94

export class ProtractorTool extends BaseTool {
	readonly id: ToolId = 'protractor'
	readonly name = 'Protractor'
	readonly cursor = 'crosshair'
	readonly statusText = 'Protractor: Click to place the center (plane follows the hovered face).'

	private phase: Phase = 'vertex'
	/** Protractor center (guide lines pass through it). */
	private center: Vec3 | null = null
	/** Locked protractor plane normal (face under the click, ground fallback). */
	private normal: Vec3 = [0, 1, 0]
	/** Plane normal inferred from the face under the cursor while hovering. */
	private hoverNormal: Vec3 = [0, 1, 0]
	/** Base (zero-angle) direction in the plane and its in-plane perpendicular. */
	private baseDir: Vec3 | null = null
	private perpDir: Vec3 | null = null
	/** Angle of the current phase-3 preview (radians, CCW about the normal). */
	private currentAngle = 0
	/** Params retained after a commit so a typed angle can re-place the guide. */
	private lastCommit: { center: Vec3; baseDir: Vec3; perpDir: Vec3; historyRevision: number } | null = null

	activate(ctx: Parameters<BaseTool['activate']>[0]): void {
		super.activate(ctx)
		this.updateStatus()
	}

	deactivate(): void {
		super.deactivate()
		this.resetOperation()
		this.lastCommit = null
	}

	private resetOperation(): void {
		this.phase = 'vertex'
		this.center = null
		this.baseDir = null
		this.perpDir = null
		this.currentAngle = 0
	}

	/** Guides may only be created at root (P1.6 decision, tape-measure parity). */
	private guidesAllowed(): boolean {
		return useSceneStore.getState().editingPath.length === 0
	}

	private updateStatus(): void {
		const suffix = this.guidesAllowed() ? '' : ' [editing context open — guides disabled (root only)]'
		const base =
			this.phase === 'vertex'
				? this.statusText
				: this.phase === 'base'
					? 'Protractor: Click to set the base direction (angle zero).'
					: 'Protractor: Click to place the guide line. Shift = 15° snap, or type an angle.'
		useToolStore.getState().setStatusText(base + suffix)
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
		if (inference.type === 'none') return

		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()

		if (this.phase === 'vertex') {
			this.hoverNormal = this.inferPlaneNormal(pos.x, pos.y) ?? [0, 1, 0]
			this.drawProtractor(inference.position, this.hoverNormal)
		} else if (this.phase === 'base' && this.center) {
			const current = this.projectToPlane(inference.position)
			this.drawProtractor(this.center, this.normal)
			this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)
		} else if (this.phase === 'angle' && this.center && this.baseDir && this.perpDir) {
			const current = this.projectToPlane(inference.position)
			let angle = this.computeAngle(current)
			if (e.shiftKey) angle = Math.round(angle / SNAP_STEP) * SNAP_STEP
			this.currentAngle = angle

			// Protractor ticks aligned so the zero tick sits on the base direction.
			this.drawProtractor(this.center, this.normal, this.baseDir, this.perpDir)
			// Base (zero) reference line.
			const r = this.protractorRadius(this.center)
			this.ctx.sceneSync.addTempLine(this.center, vec3Add(this.center, vec3Scale(this.baseDir, r * 1.35)), 0x888888)
			// Prospective infinite guide line through the vertex at the angle.
			const dir = this.angleDirection(angle)
			this.ctx.sceneSync.addTempLine(
				vec3Add(this.center, vec3Scale(dir, -GUIDE_EXTENT)),
				vec3Add(this.center, vec3Scale(dir, GUIDE_EXTENT)),
				GUIDE_PREVIEW_COLOR,
			)
			this.ctx.sceneSync.addTempLine(this.center, current, 0x888888)
			useToolStore.getState().setMeasurement(formatAngle(angle), true)
		}

		this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.center ?? undefined)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.center ?? undefined)
		if (inference.type === 'none') return
		const p = inference.position

		if (this.phase === 'vertex') {
			// Lock the plane from the face at the click position; when the click
			// snapped off any face (e.g. a corner vertex), keep the hover plane.
			const hit = this.inferPlaneHit(pos.x, pos.y)
			this.normal = hit?.normal ?? this.hoverNormal
			// On-face inference is single-sided (backfaces fall through to the
			// ground) while the plane raycast is double-sided — when the click
			// only found the ground fallback but a real face is under the cursor,
			// snap the center onto that face so center and plane agree.
			const weakInference = inference.type === 'onFace' && !inference.entityId
			this.center = weakInference && hit ? hit.point : p
			this.phase = 'base'
			this.lastCommit = null
			this.tool.setMeasurement('')
		} else if (this.phase === 'base' && this.center) {
			const v = vec3Sub(this.projectToPlane(p), this.center)
			if (vec3Length(v) < 1e-6) return
			this.baseDir = vec3Normalize(v)
			this.perpDir = vec3Cross(this.normal, this.baseDir)
			this.currentAngle = 0
			this.phase = 'angle'
			this.tool.setMeasurement('', true)
		} else if (this.phase === 'angle' && this.center && this.baseDir && this.perpDir) {
			let angle = this.computeAngle(this.projectToPlane(p))
			if (e.shiftKey) angle = Math.round(angle / SNAP_STEP) * SNAP_STEP
			this.commitGuide(angle)
		}
		this.updateStatus()
	}

	// ─── Commit ────────────────────────────────────────────────────────────────

	private static buildGuideLineModel(model: SceneModel, origin: Vec3, direction: Vec3): SceneModel {
		const [m] = addGuide(model, {
			type: 'line',
			origin: [origin[0], origin[1], origin[2]],
			direction: [direction[0], direction[1], direction[2]],
		})
		return m
	}

	/** Direction in the protractor plane at `angle` from the base direction. */
	private angleDirection(angle: number, basis?: { baseDir: Vec3; perpDir: Vec3 }): Vec3 {
		const b = basis ?? { baseDir: this.baseDir!, perpDir: this.perpDir! }
		return vec3Normalize(vec3Add(vec3Scale(b.baseDir, Math.cos(angle)), vec3Scale(b.perpDir, Math.sin(angle))))
	}

	private commitGuide(angle: number): void {
		const center = this.center!
		const baseDir = this.baseDir!
		const perpDir = this.perpDir!
		const toolStore = useToolStore.getState()

		if (!this.guidesAllowed()) {
			// Root-only guides (P1.6): inside a context this is measure-only.
			toolStore.setMeasurement(formatAngle(angle))
			toolStore.setStatusText(
				`Protractor: Angle = ${formatAngle(angle)}. No guide created — guides are root-only (close the group/component first).`,
			)
			this.lastCommit = null
			this.finishCommit()
			return
		}

		const dir = this.angleDirection(angle, { baseDir, perpDir })
		const s = useSceneStore.getState()
		s.applyModel(ProtractorTool.buildGuideLineModel(s.model, center, dir))
		s.pushToHistory('Place Guide')

		this.lastCommit = {
			center,
			baseDir,
			perpDir,
			historyRevision: useSceneStore.getState().historyRevision,
		}
		toolStore.setMeasurement(formatAngle(angle), true)
		toolStore.setStatusText(
			`Protractor: Guide line placed at ${formatAngle(angle)}. Type an angle to re-place it exactly.`,
		)
		this.finishCommit()
	}

	private finishCommit(): void {
		this.resetOperation()
		this.ctx.sceneSync.clearTemp()
	}

	// ─── Keyboard / Escape (steps back one phase) ──────────────────────────────

	protected onEscape(): void {
		super.onEscape()
		if (this.phase === 'angle') {
			this.phase = 'base'
			this.baseDir = null
			this.perpDir = null
			this.currentAngle = 0
		} else if (this.phase === 'base') {
			this.phase = 'vertex'
			this.center = null
		} else {
			this.lastCommit = null
		}
		useToolStore.getState().setMeasurement('')
		this.updateStatus()
	}

	// ─── VCB (typed angle in degrees) ──────────────────────────────────────────

	applyMeasurement(parsed: ParsedMeasurement): boolean {
		// Plain number = degrees (Rotate-tool convention). Typed lengths don't apply.
		if (parsed.kind !== 'length' || parsed.explicitUnit) return false
		const radians = (unitlessValue(parsed.value) * Math.PI) / 180
		if (!Number.isFinite(radians)) return false

		// Mid-phase-3: commit at the exact typed angle.
		if (this.phase === 'angle' && this.center && this.baseDir && this.perpDir) {
			this.commitGuide(radians)
			this.updateStatus()
			return true
		}

		// Just committed: re-place the guide at the exact typed angle.
		const c = this.lastCommit
		if (!c) return false
		const dir = this.angleDirection(radians, c)
		const ok = this.reapplyLastCommit(c.historyRevision, 'Place Guide', base =>
			ProtractorTool.buildGuideLineModel(base, c.center, dir))
		if (!ok) return false
		useToolStore.getState().setMeasurement(formatAngle(radians), true)
		return true
	}

	// ─── Helpers ───────────────────────────────────────────────────────────────

	/** Face normal under the cursor, or null when no face is hit. */
	private inferPlaneNormal(x: number, y: number): Vec3 | null {
		return this.inferPlaneHit(x, y)?.normal ?? null
	}

	/** Face normal + hit point under the cursor (double-sided raycast). */
	private inferPlaneHit(x: number, y: number): { normal: Vec3; point: Vec3 } | null {
		const { width, height } = this.ctx.getCanvasSize()
		const model = this.getEditModel()
		const ray = this.getRay(x, y, width, height)
		const hit = raycastModel(model, ray, this.ctx.camera, width, height, x, y)
		if (hit?.type === 'face') {
			const face = model.faces[hit.id]
			if (face) {
				const n = vec3Normalize(face.normal as Vec3)
				if (vec3Length(n) > 0.5) return { normal: n, point: hit.point }
			}
		}
		return null
	}

	/** Project a world point into the protractor plane through the center. */
	private projectToPlane(p: Vec3): Vec3 {
		if (!this.center) return p
		const d = vec3Dot(vec3Sub(p, this.center), this.normal)
		return vec3Sub(p, vec3Scale(this.normal, d))
	}

	/** Signed in-plane angle of `current` relative to the base direction, (-π, π]. */
	private computeAngle(current: Vec3): number {
		const v = vec3Sub(current, this.center!)
		if (vec3Length(v) < 1e-9) return this.currentAngle
		return Math.atan2(vec3Dot(v, this.perpDir!), vec3Dot(v, this.baseDir!))
	}

	private protractorRadius(at: Vec3): number {
		return Math.max(this.worldPerPixel(at) * 70, 1e-4)
	}

	/**
	 * Oriented protractor preview: circle + 15° tick marks + center point.
	 * When xAxis/yAxis are given the zero tick aligns with them (base-direction
	 * aligned in phase 3); otherwise the default plane basis is used.
	 */
	private drawProtractor(center: Vec3, normal: Vec3, xAxis?: Vec3, yAxis?: Vec3): void {
		const r = this.protractorRadius(center)
		const basis = xAxis && yAxis ? { xAxis, yAxis } : buildPlaneAxes(normal)
		this.ctx.sceneSync.addTempCircle(center, r, 48, PROTRACTOR_COLOR, normal)
		for (let i = 0; i < 24; i++) {
			const a = i * SNAP_STEP
			const dir = vec3Add(vec3Scale(basis.xAxis, Math.cos(a)), vec3Scale(basis.yAxis, Math.sin(a)))
			const inner = i % 6 === 0 ? 0.78 : 0.9
			this.ctx.sceneSync.addTempLine(
				vec3Add(center, vec3Scale(dir, r * inner)),
				vec3Add(center, vec3Scale(dir, r)),
				PROTRACTOR_COLOR,
			)
		}
		this.ctx.sceneSync.addTempPoint(center, 0x00cc44, this.worldPerPixel(center) * 3)
	}
}
