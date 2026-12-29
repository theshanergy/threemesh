/**
 * OffsetTool — offset a face's boundary inward or outward.
 * Click a face to activate; the offset direction follows the cursor: inside
 * the face = inset, outside = outset. Click to confirm. Double-click a face
 * repeats the last offset distance.
 */

import type { ToolId, Vec3 } from '@/types'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import {
	formatLength,
	vec3Dot,
	vec3Sub,
	vec3Add,
	vec3Scale,
	vec3Centroid,
	vec3Normalize,
	distancePointToSegment,
	buildPlaneAxes,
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

export class OffsetTool extends SnapshotBasedTool {
	readonly id: ToolId = 'offset'
	readonly name = 'Offset'
	readonly cursor = 'crosshair'
	readonly statusText = 'Offset: Click a face; cursor inside = inset, outside = outset. Double-click repeats the last offset.'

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

		if (this.state.phase === 'active' && this.state.activeFaceId && this.modelSnapshot) {
			const distance = this.computeSignedDistance(pos.x, pos.y, width, height)
			if (distance !== null && Math.abs(distance) > 1e-4) {
				const faceId = this.state.activeFaceId
				this.previewFromSnapshot(m => offsetFaceComplete(m, faceId, distance))
				this.lastDistance = distance
				useToolStore.getState().setMeasurement(formatLength(Math.abs(distance)), true)
			} else {
				this.previewFromSnapshot(m => m)
				this.lastDistance = 0
			}
			return
		}

		// Hover phase: highlight face under cursor
		const model = this.getEditModel()
		const ray = this.getRay(pos.x, pos.y, width, height)
		const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

		this.state.hoveredFaceId = hit?.type === 'face' ? hit.id : null

		if (this.state.hoveredFaceId) {
			this.highlightFace(model, this.state.hoveredFaceId, 0x1a73e8, 0.25)
			useToolStore.getState().setCursor('crosshair')
		} else {
			useToolStore.getState().setCursor('default')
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
		const pos = this.getCanvasPos(e)
		const { width, height } = this.ctx.getCanvasSize()
		const ray = this.getRay(pos.x, pos.y, width, height)
		const hit = raycastModel(this.getEditModel(), ray, this.ctx.camera, width, height, pos.x, pos.y)
		if (hit?.type !== 'face') return

		const faceId = hit.id
		const distance = this.lastAppliedDistance
		this.applyEdit(m => offsetFaceComplete(m, faceId, distance))
		useSceneStore.getState().pushToHistory('Offset')
		this.lastCommit = {
			faceId,
			sign: Math.sign(distance) || 1,
			historyRevision: useSceneStore.getState().historyRevision,
		}
		useToolStore.getState().setMeasurement(formatLength(Math.abs(distance)))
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

		useToolStore.getState().setStatusText('Offset: Move the cursor (inside = inset, outside = outset), click to confirm.')
	}

	private commit(): void {
		// Only record history if an offset was actually applied
		if (Math.abs(this.lastDistance) > 1e-4) {
			useSceneStore.getState().pushToHistory('Offset')
			this.lastAppliedDistance = this.lastDistance
			if (this.state.activeFaceId) {
				this.lastCommit = {
					faceId: this.state.activeFaceId,
					sign: Math.sign(this.lastDistance) || 1,
					historyRevision: useSceneStore.getState().historyRevision,
				}
			}
		} else {
			this.restoreSnapshot()
		}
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
		useToolStore.getState().setMeasurement('')
		useToolStore.getState().setStatusText(this.statusText)
		this.ctx.sceneSync.clearTemp()
	}

	onKeyDown(e: KeyboardEvent): void {
		super.onKeyDown(e)
		if (e.key === 'Escape') this.cancel()
	}

	applyMeasurement(parsed: ParsedMeasurement): boolean {
		if (parsed.kind !== 'length') return false
		const value = parsed.value
		if (Math.abs(value) < 1e-4) return false

		// Mid-operation: positive = same direction as the current preview
		// (defaulting to inset), negative = opposite direction.
		if (this.state.phase === 'active' && this.state.activeFaceId && this.modelSnapshot) {
			const baseSign = Math.sign(this.lastDistance) || -1
			const distance = baseSign * value
			const faceId = this.state.activeFaceId
			this.previewFromSnapshot(m => offsetFaceComplete(m, faceId, distance))
			this.lastDistance = distance
			this.commit()
			useToolStore.getState().setMeasurement(formatLength(Math.abs(distance)))
			return true
		}

		// Just committed: re-apply relative to the committed direction —
		// negative flips to the other side.
		if (this.lastCommit) {
			const { faceId, sign, historyRevision } = this.lastCommit
			const distance = sign * value
			const ok = this.reapplyLastCommit(historyRevision, 'Offset', (base) =>
				base.faces[faceId] ? offsetFaceComplete(base, faceId, distance) : null,
			)
			if (!ok) return false
			this.lastAppliedDistance = distance
			useToolStore.getState().setMeasurement(formatLength(Math.abs(distance)))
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

		const inside = pointInPolygon2D(q, facePoints, faceNormal)
		return inside ? -dist : dist
	}
}

/**
 * Point-in-polygon for an arbitrary (possibly concave) planar polygon:
 * project into the plane's 2D basis and run a crossing-number test.
 */
function pointInPolygon2D(point: Vec3, polygon: Vec3[], normal: Vec3): boolean {
	const { xAxis, yAxis } = buildPlaneAxes(normal)
	const px = vec3Dot(point, xAxis)
	const py = vec3Dot(point, yAxis)
	let inside = false
	const n = polygon.length
	for (let i = 0, j = n - 1; i < n; j = i++) {
		const xi = vec3Dot(polygon[i], xAxis)
		const yi = vec3Dot(polygon[i], yAxis)
		const xj = vec3Dot(polygon[j], xAxis)
		const yj = vec3Dot(polygon[j], yAxis)
		if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
			inside = !inside
		}
	}
	return inside
}
