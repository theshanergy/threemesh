/**
 * OffsetTool — offset a face's boundary inward or outward.
 * Click a face to activate; the offset direction follows the cursor: inside
 * the face = inset, outside = outset. Click to confirm. Double-click a face
 * repeats the last offset distance.
 */

import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import {
	formatLength,
	vec3Dot,
	vec3Sub,
	vec3Add,
	vec3Scale,
	vec3Centroid,
	vec3Normalize,
	distancePointToSegment,
	pointInPlanarPolygon,
} from '@/utils/math3d'
import { getFaceVertexPositions } from '@/core/GeometryModel'
import { offsetFaceComplete } from '@/core/Operations'
import { raycastModel } from '@/core/InferenceEngine'
import type { ParsedMeasurement } from '@/utils/measurement'

interface OffsetState {
	phase: 'hover' | 'active'
	hoveredFaceId: string | null
	activeFaceId: string | null
	/** Face normal (unit) */
	faceNormal: Vec3 | null
	/** A point on the face plane (face centroid) */
	faceCentroid: Vec3 | null
	/** Face boundary points in world (focus) coordinates at activation */
	facePoints: Vec3[] | null
}

const EMPTY_STATE: OffsetState = {
	phase: 'hover',
	hoveredFaceId: null,
	activeFaceId: null,
	faceNormal: null,
	faceCentroid: null,
	facePoints: null,
}

const ACTIVE_HINT = 'Move inside to inset or outside to expand. Click or type a distance to confirm.'
const BLOCKED_HINT = 'The offset would collapse or overlap another boundary. Try a smaller distance.'

export class OffsetTool extends SnapshotBasedTool {
	readonly id: ToolId = 'offset'
	readonly name = 'Offset'
	readonly cursor = 'crosshair'
	readonly statusText = 'Click a face to offset its boundary. Double-click to repeat the last offset.'

	private state: OffsetState = { ...EMPTY_STATE }

	/**
	 * Last previewed offset distance (signed: positive = outward relative to
	 * the face winding). Used to skip empty history entries.
	 */
	private lastDistance = 0

	/** Last committed signed distance — double-click repeats it. */
	private lastAppliedDistance = 0

	/** Params retained after a commit so a typed distance can re-apply it. */
	private lastCommit: { faceId: string; sign: number; historyRevision: number } | null = null

	canReapplyMeasurement(): boolean {
		return this.canReapply(this.lastCommit?.historyRevision)
	}

	deactivate(): void {
		if (this.state.phase === 'active') this.cancel()
		this.lastCommit = null
		super.deactivate()
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const { width, height } = this.ctx.getCanvasSize()

		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()

		if (this.state.phase === 'active') {
			if (!this.modelSnapshot) return this.cancel()
			const distance = this.computeSignedDistance(pos.x, pos.y, width, height) ?? 0
			this.preview(Math.abs(distance) >= 1e-4 ? distance : 0)
			return
		}

		// Hover phase: highlight face under cursor
		const model = this.getEditModel()
		const ray = this.getRay(pos.x, pos.y, width, height)
		const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

		this.state.hoveredFaceId = hit?.type === 'face' ? hit.id : null

		if (this.state.hoveredFaceId) {
			this.highlightFace(model, this.state.hoveredFaceId, 0x1a73e8, 0.25)
			this.tool.setCursor('crosshair')
		} else {
			this.tool.setCursor('default')
		}
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const pos = this.getCanvasPos(e)

		if (this.state.phase === 'active') {
			this.commit()
			return
		}

		if (!this.state.hoveredFaceId) {
			// Clicking without a prior mousemove — raycast directly.
			const { width, height } = this.ctx.getCanvasSize()
			const ray = this.getRay(pos.x, pos.y, width, height)
			const hit = raycastModel(this.getEditModel(), ray, this.ctx.camera, width, height, pos.x, pos.y)
			if (hit?.type === 'face') this.state.hoveredFaceId = hit.id
		}
		if (!this.state.hoveredFaceId) return

		this.activateFace(this.state.hoveredFaceId)
	}

	onMouseUp(_e: MouseEvent): void {}

	/** Double-click repeats the last offset distance on the face under the cursor. */
	onMouseDblClick(e: MouseEvent): void {
		if (Math.abs(this.lastAppliedDistance) < 1e-4) return
		if (this.state.phase === 'active') this.cancel()
		const pos = this.getCanvasPos(e)
		const { width, height } = this.ctx.getCanvasSize()
		const ray = this.getRay(pos.x, pos.y, width, height)
		const hit = raycastModel(this.getEditModel(), ray, this.ctx.camera, width, height, pos.x, pos.y)
		if (hit?.type !== 'face') return

		this.activateFace(hit.id)
		if (this.preview(this.lastAppliedDistance)) this.commit()
		else {
			this.cancel()
			this.tool.setStatusText(BLOCKED_HINT)
		}
	}

	private activateFace(faceId: string): void {
		const model = this.getEditModel()
		const face = model.faces[faceId]
		if (!face) return

		const pts = getFaceVertexPositions(model, face) as Vec3[]
		this.saveSnapshot()
		this.lastCommit = null
		this.tool.setMeasurement('', true)
		this.lastDistance = 0

		this.state = {
			phase: 'active',
			hoveredFaceId: faceId,
			activeFaceId: faceId,
			faceNormal: vec3Normalize(face.normal as Vec3),
			faceCentroid: vec3Centroid(pts),
			facePoints: pts,
		}

		this.ctx.sceneSync.clearTemp()
		this.tool.setStatusText(ACTIVE_HINT)
	}

	private preview(distance: number): boolean {
		const faceId = this.state.activeFaceId
		const base = this.modelSnapshot
		if (!base || !faceId) return false
		this.previewFromSnapshot(m => offsetFaceComplete(m, faceId, distance))
		this.lastDistance = distance
		const changed = this.scene.model !== base
		this.tool.setMeasurement(formatLength(Math.abs(distance)), true)
		this.tool.setStatusText(changed || distance === 0 ? ACTIVE_HINT : BLOCKED_HINT)
		return changed
	}

	private commit(): void {
		const faceId = this.state.activeFaceId
		const base = this.modelSnapshot
		if (!base || !faceId || !this.lastDistance) return this.cancel()
		// Stay active on an invalid offset, allowing another distance.
		if (this.scene.model === base) return
		this.scene.pushToHistory('Offset')
		this.lastAppliedDistance = this.lastDistance
		this.lastCommit = { faceId, sign: Math.sign(this.lastDistance), historyRevision: this.scene.historyRevision }
		this.resetState()
	}

	private cancel(): void {
		this.lastCommit = null
		this.restoreSnapshot()
		this.resetState()
	}

	private resetState(): void {
		this.lastDistance = 0
		this.clearSnapshot()
		this.state = { ...EMPTY_STATE }
		this.tool.setMeasurement(this.lastCommit ? formatLength(Math.abs(this.lastAppliedDistance)) : '')
		this.tool.setStatusText(this.statusText)
		this.ctx.sceneSync.clearTemp()
	}

	onKeyDown(e: KeyboardEvent): void {
		super.onKeyDown(e)
		if (e.key === 'Escape') this.cancel()
	}

	applyMeasurement(parsed: ParsedMeasurement): boolean {
		if (parsed.kind !== 'length') return false
		const value = parsed.value
		if (!Number.isFinite(value) || Math.abs(value) < 1e-4) return false

		// Mid-operation: positive = same direction as the current preview
		// (defaulting to inset), negative = opposite direction.
		if (this.state.phase === 'active' && this.state.activeFaceId && this.modelSnapshot) {
			const previous = this.lastDistance
			if (!this.preview((Math.sign(previous) || -1) * value)) {
				this.lastDistance = previous
				return false
			}
			this.commit()
			return true
		}

		// Just committed: re-apply relative to the committed direction —
		// negative flips to the other side.
		if (this.lastCommit) {
			const { faceId, sign, historyRevision } = this.lastCommit
			const distance = sign * value
			const ok = this.reapplyLastCommit(historyRevision, 'Offset', base => {
				const next = offsetFaceComplete(base, faceId, distance)
				if (next !== base) return next
				this.tool.setStatusText(BLOCKED_HINT)
				return null
			})
			if (!ok) return false
			this.lastAppliedDistance = distance
			this.tool.setStatusText(this.statusText)
			this.tool.setMeasurement(formatLength(Math.abs(distance)))
			return true
		}

		return false
	}

	// ─── Geometry ────────────────────────────────────────────────────────────

	/** Project a camera ray onto the face plane, return the intersection point. */
	private projectRayOntoFacePlane(ray: { origin: Vec3; direction: Vec3 }, planePoint: Vec3, planeNormal: Vec3): Vec3 {
		const denom = vec3Dot(planeNormal, ray.direction)
		if (Math.abs(denom) < 1e-8) return planePoint
		const t = vec3Dot(planeNormal, vec3Sub(planePoint, ray.origin)) / denom
		return vec3Add(ray.origin, vec3Scale(ray.direction, t))
	}

	/**
	 * Signed offset distance from the cursor: magnitude = in-plane distance
	 * from the cursor to the face boundary; sign = negative (inset) when the
	 * cursor is inside the face polygon, positive (outset) when outside.
	 * (offsetFaceComplete moves the boundary outward for positive distances.)
	 */
	private computeSignedDistance(x: number, y: number, width: number, height: number): number | null {
		const { facePoints, faceCentroid, faceNormal } = this.state
		if (!facePoints || !faceCentroid || !faceNormal) return null

		const ray = this.getRay(x, y, width, height)
		const q = this.projectRayOntoFacePlane(ray, faceCentroid, faceNormal)

		// Distance to the nearest boundary segment
		let dist = Infinity
		const n = facePoints.length
		for (let i = 0; i < n; i++) {
			const d = distancePointToSegment(q, facePoints[i], facePoints[(i + 1) % n])
			if (d < dist) dist = d
		}
		if (!Number.isFinite(dist)) return null

		const inside = pointInPlanarPolygon(q, facePoints, faceNormal)
		return inside ? -dist : dist
	}
}
