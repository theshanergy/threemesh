/**
 * TapeMeasureTool — SketchUp-style measuring + construction guides (P1.6).
 *
 * Semantics:
 *  - Click an EDGE (or a guide line), drag off it, click → infinite guide LINE
 *    parallel to the edge through the destination point; the measurement shown
 *    is the perpendicular offset from the edge line.
 *  - Click a VERTEX / endpoint / midpoint / guide point / origin, drag,
 *    click in free space → guide POINT at the destination with a dashed
 *    connector back to the start.
 *  - Click anywhere else (face/ground), drag, click → plain measurement.
 *  - Both clicks snapped to model VERTICES → plain measurement, and typing a
 *    new length afterwards offers to rescale the ENTIRE model (root only).
 *  - Ctrl toggles measure-only mode (no guides), SketchUp parity.
 *  - Typed VCB distance mid-drag or just after a commit re-places the guide
 *    at the exact distance (reapplyLastCommit pattern).
 *
 * DECISION (P1.6): guides are ROOT-ONLY this pass. SketchUp attaches guides to
 * the open editing context; here, while an edit context is open, the tape
 * measure still measures but creates no guides (status text says so). Guides
 * always live in the root model in world coordinates.
 */

import type { ToolId, Vec3, InferenceResult, SceneModel } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { isSceneCurrent } from '@/store/sceneRevision'
import { useToolStore } from '@/store/toolStore'
import {
	vec3Distance,
	formatLength,
	vec3Sub,
	vec3Add,
	vec3Scale,
	vec3Dot,
	vec3Length,
	vec3Normalize,
} from '@/utils/math3d'
import { addGuide, getVertexPos, GUIDE_EXTENT } from '@/core/GeometryModel'
import { scaleEntireModel } from '@/core/Operations'
import type { ParsedMeasurement } from '@/utils/measurement'
import { showConfirmDialog } from '@/store/dialogStore'

/** What the first click anchored to — decides what a commit creates. */
type AnchorKind = 'edge' | 'point' | 'free'

type TapeCommit =
	| { kind: 'guideLine'; foot: Vec3; perpDir: Vec3; lineDir: Vec3; historyRevision: number }
	| { kind: 'guidePoint'; start: Vec3; dir: Vec3; historyRevision: number }
	/** Vertex-to-vertex measurement — typing a length offers a model rescale. */
	| { kind: 'measure'; distance: number; historyRevision: number; modelVersion: number }

export class TapeMeasureTool extends BaseTool {
	readonly id: ToolId = 'tapemeasure'
	readonly name = 'Tape Measure'
	readonly cursor = 'crosshair'
	readonly statusText = 'Tape Measure: Click a point or edge to measure from. Ctrl toggles guide creation.'

	private startPoint: Vec3 | null = null
	private currentPoint: Vec3 | null = null
	private anchorKind: AnchorKind = 'free'
	/** Unit direction of the anchor edge / guide line (edge anchor only). */
	private anchorDir: Vec3 | null = null
	/** Root-model vertex id the first click snapped to (rescale detection). */
	private startVertexId: string | null = null
	/** Ctrl-toggled: measure only, never create guides. */
	private measureOnly = false
	private lastCommit: TapeCommit | null = null

	activate(ctx: Parameters<BaseTool['activate']>[0]): void {
		super.activate(ctx)
		this.measureOnly = false
		this.updateStatus()
	}

	deactivate(): void {
		super.deactivate()
		this.reset()
		this.measureOnly = false
		this.lastCommit = null
	}

	private reset(): void {
		this.startPoint = null
		this.currentPoint = null
		this.anchorKind = 'free'
		this.anchorDir = null
		this.startVertexId = null
	}

	/** Guides may only be created at root and outside measure-only mode. */
	private guidesAllowed(): boolean {
		return !this.measureOnly && useSceneStore.getState().editingPath.length === 0
	}

	private updateStatus(): void {
		const inContext = useSceneStore.getState().editingPath.length > 0
		const suffix = this.measureOnly
			? ' [measure only — Ctrl to re-enable guides]'
			: inContext
				? ' [editing context open — guides disabled (root only)]'
				: ''
		const base = this.startPoint
			? this.anchorKind === 'edge'
				? 'Tape Measure: Click to place a guide line parallel to the edge.'
				: this.anchorKind === 'point'
					? 'Tape Measure: Click to place a guide point.'
					: 'Tape Measure: Click to set end point.'
			: this.statusText
		useToolStore.getState().setStatusText(base + suffix)
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
		if (inference.type === 'none') return

		const current = inference.position
		this.currentPoint = current
		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()

		if (this.startPoint) {
			this.ctx.sceneSync.addTempLine(this.startPoint, current, 0x888888)
			this.ctx.sceneSync.addTempPoint(this.startPoint, 0x00cc44)
			this.ctx.sceneSync.addTempPoint(current, 0x1a73e8)

			let dist = vec3Distance(this.startPoint, current)
			if (this.anchorKind === 'edge' && this.anchorDir) {
				// Perpendicular offset from the anchor edge line + preview of the
				// prospective parallel guide line through the cursor.
				const foot = this.edgeFoot(current)
				dist = vec3Distance(foot, current)
				if (this.guidesAllowed() && dist > 1e-6) {
					const a = vec3Add(current, vec3Scale(this.anchorDir, -GUIDE_EXTENT))
					const b = vec3Add(current, vec3Scale(this.anchorDir, GUIDE_EXTENT))
					this.ctx.sceneSync.addTempLine(a, b, 0x8a8a94)
				}
			}
			useToolStore.getState().setMeasurement(formatLength(dist), true)
		}

		this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.startPoint ?? undefined)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.startPoint ?? undefined)
		if (inference.type === 'none') return

		if (!this.startPoint) {
			this.beginMeasure(inference)
		} else {
			this.commitMeasure(inference.position, inference)
		}
	}

	/** Classify the first click: edge anchor, point anchor, or free. */
	private beginMeasure(inference: InferenceResult): void {
		const model = this.getEditModel()
		this.startPoint = inference.position
		this.currentPoint = inference.position
		this.anchorKind = 'free'
		this.anchorDir = null
		this.startVertexId = null

		if (inference.type === 'onEdge' && inference.entityId) {
			const edge = model.edges[inference.entityId]
			const guide = model.guides[inference.entityId]
			if (edge) {
				const v1 = getVertexPos(model, edge.v1)
				const v2 = getVertexPos(model, edge.v2)
				const dir = vec3Sub(v2, v1)
				if (vec3Length(dir) > 1e-9) {
					this.anchorKind = 'edge'
					this.anchorDir = vec3Normalize(dir)
				}
			} else if (guide && guide.type === 'line') {
				// Measuring from an existing guide line works like an edge.
				this.anchorKind = 'edge'
				this.anchorDir = vec3Normalize(guide.direction as Vec3)
			}
		} else if (inference.type === 'endpoint' || inference.type === 'midpoint') {
			this.anchorKind = 'point'
			if (inference.type === 'endpoint' && inference.entityId && model.vertices[inference.entityId]) {
				this.startVertexId = inference.entityId
			}
		}

		this.updateStatus()
	}

	/** Closest point to `p` on the infinite line through startPoint along anchorDir. */
	private edgeFoot(p: Vec3): Vec3 {
		const start = this.startPoint!
		const dir = this.anchorDir!
		return vec3Add(start, vec3Scale(dir, vec3Dot(vec3Sub(p, start), dir)))
	}

	private commitMeasure(end: Vec3, endInference: InferenceResult): void {
		const start = this.startPoint!
		const model = this.getEditModel()
		const straightDist = vec3Distance(start, end)
		if (straightDist < 1e-6) return

		const toolStore = useToolStore.getState()
		const endVertexId =
			endInference.type === 'endpoint' && endInference.entityId && model.vertices[endInference.entityId]
				? endInference.entityId
				: null

		// Vertex-to-vertex: pure measurement, arms the model rescale (root only).
		if (this.startVertexId && endVertexId && useSceneStore.getState().editingPath.length === 0) {
			const { historyRevision, modelVersion } = this.scene
			this.lastCommit = { kind: 'measure', distance: straightDist, historyRevision, modelVersion }
			toolStore.setMeasurement(formatLength(straightDist), true)
			toolStore.setStatusText(
				`Tape Measure: Distance = ${formatLength(straightDist)}. Type a new length to resize the model, or click to measure again.`,
			)
			this.finishCommit()
			return
		}

		if (this.guidesAllowed() && this.anchorKind === 'edge' && this.anchorDir) {
			// Guide line parallel to the anchor edge through the destination.
			const foot = this.edgeFoot(end)
			const perpVec = vec3Sub(end, foot)
			const perpDist = vec3Length(perpVec)
			if (perpDist > 1e-6) {
				const lineDir = this.anchorDir
				this.placeGuideLine(end, lineDir)
				this.lastCommit = {
					kind: 'guideLine',
					foot,
					perpDir: vec3Normalize(perpVec),
					lineDir,
					historyRevision: useSceneStore.getState().historyRevision,
				}
				toolStore.setMeasurement(formatLength(perpDist), true)
				toolStore.setStatusText(
					`Tape Measure: Guide line placed at ${formatLength(perpDist)}. Type a distance to re-place it exactly.`,
				)
				this.finishCommit()
				return
			}
			// Destination on the edge line itself — fall through to plain measure.
		}

		if (this.guidesAllowed() && this.anchorKind === 'point' && endInference.type !== 'endpoint') {
			// Guide point at the destination with a dashed connector to the start.
			this.placeGuidePoint(end, start)
			this.lastCommit = {
				kind: 'guidePoint',
				start,
				dir: vec3Normalize(vec3Sub(end, start)),
				historyRevision: useSceneStore.getState().historyRevision,
			}
			toolStore.setMeasurement(formatLength(straightDist), true)
			toolStore.setStatusText(
				`Tape Measure: Guide point placed at ${formatLength(straightDist)}. Type a distance to re-place it exactly.`,
			)
			this.finishCommit()
			return
		}

		// Plain measurement.
		this.lastCommit = null
		toolStore.setMeasurement(formatLength(straightDist), true)
		toolStore.setStatusText(
			`Tape Measure: Distance = ${formatLength(straightDist)}. Click to start a new measurement.`,
		)
		this.finishCommit()
	}

	private finishCommit(): void {
		this.reset()
		this.ctx.sceneSync.clearTemp()
	}

	// ─── Guide Creation (root-only) ────────────────────────────────────────────

	private static buildGuideLineModel(model: SceneModel, origin: Vec3, direction: Vec3): SceneModel {
		const [m] = addGuide(model, {
			type: 'line',
			origin: [origin[0], origin[1], origin[2]],
			direction: [direction[0], direction[1], direction[2]],
		})
		return m
	}

	private static buildGuidePointModel(model: SceneModel, pos: Vec3, anchor: Vec3): SceneModel {
		const [m] = addGuide(model, {
			type: 'point',
			x: pos[0],
			y: pos[1],
			z: pos[2],
			anchor: [anchor[0], anchor[1], anchor[2]],
		})
		return m
	}

	private placeGuideLine(origin: Vec3, direction: Vec3): void {
		const s = useSceneStore.getState()
		s.applyModel(TapeMeasureTool.buildGuideLineModel(s.model, origin, direction))
		s.pushToHistory('Place Guide')
	}

	private placeGuidePoint(pos: Vec3, anchor: Vec3): void {
		const s = useSceneStore.getState()
		s.applyModel(TapeMeasureTool.buildGuidePointModel(s.model, pos, anchor))
		s.pushToHistory('Place Guide')
	}

	// ─── Keyboard ──────────────────────────────────────────────────────────────

	onKeyDown(e: KeyboardEvent): void {
		if (e.key === 'Control' && !e.repeat) {
			this.measureOnly = !this.measureOnly
			this.updateStatus()
			return
		}
		super.onKeyDown(e)
		if (e.key === 'Escape') {
			this.reset()
			this.lastCommit = null
			this.ctx.sceneSync.clearTemp()
			useToolStore.getState().setMeasurement('')
			this.updateStatus()
		}
	}

	// ─── VCB (typed measurement) ───────────────────────────────────────────────

	applyMeasurement(parsed: ParsedMeasurement): boolean {
		if (parsed.kind !== 'length') return false
		const len = parsed.value

		// Mid-drag: commit at the exact typed distance along the current direction.
		if (this.startPoint && this.currentPoint) {
			if (Math.abs(len) < 1e-6) return false
			if (this.anchorKind === 'edge' && this.anchorDir) {
				const foot = this.edgeFoot(this.currentPoint)
				const perpVec = vec3Sub(this.currentPoint, foot)
				if (vec3Length(perpVec) < 1e-6) return false
				const end = vec3Add(foot, vec3Scale(vec3Normalize(perpVec), len))
				this.commitMeasure(end, { type: 'onFace', position: end })
				return true
			}
			const dirVec = vec3Sub(this.currentPoint, this.startPoint)
			if (vec3Length(dirVec) < 1e-6) return false
			const end = vec3Add(this.startPoint, vec3Scale(vec3Normalize(dirVec), len))
			this.commitMeasure(end, { type: 'onFace', position: end })
			return true
		}

		const c = this.lastCommit
		if (!c) return false

		// Just committed a guide: re-place it at the exact typed distance.
		if (c.kind === 'guideLine') {
			if (Math.abs(len) < 1e-6) return false
			const origin = vec3Add(c.foot, vec3Scale(c.perpDir, len))
			const ok = this.reapplyLastCommit(c.historyRevision, 'Place Guide', base =>
				TapeMeasureTool.buildGuideLineModel(base, origin, c.lineDir))
			if (!ok) return false
			useToolStore.getState().setMeasurement(formatLength(Math.abs(len)), true)
			return true
		}

		if (c.kind === 'guidePoint') {
			if (Math.abs(len) < 1e-6) return false
			const pos = vec3Add(c.start, vec3Scale(c.dir, len))
			const ok = this.reapplyLastCommit(c.historyRevision, 'Place Guide', base =>
				TapeMeasureTool.buildGuidePointModel(base, pos, c.start))
			if (!ok) return false
			useToolStore.getState().setMeasurement(formatLength(Math.abs(len)), true)
			return true
		}

		// Vertex-to-vertex measurement: typed length rescales the whole model.
		// The confirmation is a modal dialog (P3.10) — applyMeasurement returns
		// true immediately (the typed input was consumed either way) and the
		// rescale applies asynchronously when the user confirms.
		if (c.kind === 'measure') {
			const s = this.scene
			if (s.historyRevision !== c.historyRevision || s.modelVersion !== c.modelVersion) return false
			if (len <= 1e-9 || c.distance <= 1e-9) return false
			const factor = len / c.distance
			if (!Number.isFinite(factor) || factor <= 0) return false
			void showConfirmDialog({
				title: 'Resize Model',
				message:
					`Resize the entire model by scale factor ${factor.toPrecision(6)}?\n\n` +
					`Measured: ${formatLength(c.distance)} → New: ${formatLength(len)}`,
				confirmLabel: 'Resize',
			}).then((confirmed) => {
				if (!confirmed || this.lastCommit !== c || !isSceneCurrent(s)) return
				s.applyModel(scaleEntireModel(s.model, factor))
				s.pushToHistory('Resize Model')
				useToolStore.getState().setMeasurement(formatLength(len), true)
				useToolStore.getState().setStatusText(
					`Tape Measure: Model resized by factor ${factor.toPrecision(6)}.`,
				)
				const { historyRevision, modelVersion } = this.scene
				this.lastCommit = { kind: 'measure', distance: len, historyRevision, modelVersion }
			})
			// A declined confirm still consumed valid input — clear the buffer.
			return true
		}

		return false
	}
}
