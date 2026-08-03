/**
 * OffsetTool — offset a face inward (or outward) by a distance.
 * Click a face to activate, move mouse to set distance, click to confirm.
 */

import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { formatLength, vec3Dot, vec3Sub, vec3Add, vec3Scale, vec3Centroid } from '@/utils/math3d'
import { getFaceVertexPositions, cloneModel } from '@/core/GeometryModel'
import { offsetFaceComplete } from '@/core/Operations'
import { raycastModel } from '@/core/InferenceEngine'

interface OffsetState {
	phase: 'hover' | 'active'
	hoveredFaceId: string | null
	activeFaceId: string | null
	/** Face normal */
	faceNormal: Vec3 | null
	/** A point on the face plane (face centroid) */
	faceCentroid: Vec3 | null
	/** World position where the user clicked to start offset */
	clickFacePoint: Vec3 | null
	startMouseX: number
	startMouseY: number
}

export class OffsetTool extends BaseTool {
	readonly id: ToolId = 'offset'
	readonly name = 'Offset'
	readonly cursor = 'crosshair'
	readonly statusText = 'Offset: Click a face to offset it.'

	private state: OffsetState = {
		phase: 'hover',
		hoveredFaceId: null,
		activeFaceId: null,
		faceNormal: null,
		faceCentroid: null,
		clickFacePoint: null,
		startMouseX: 0,
		startMouseY: 0,
	}

	private savedSnapshot: ReturnType<typeof useSceneStore.getState>['model'] | null = null

	deactivate(): void {
		if (this.state.phase === 'active') this.cancel()
		super.deactivate()
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const { width, height } = this.ctx.getCanvasSize()
		const model = useSceneStore.getState().model

		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()

		if (this.state.phase === 'active' && this.state.activeFaceId) {
			const distance = this.computeDistance(pos.x, pos.y, width, height)
			if (distance !== null && Math.abs(distance) > 1e-4) {
				// Restore snapshot and apply offset for live preview
				if (this.savedSnapshot) {
					useSceneStore.getState().applyModel(this.savedSnapshot)
					const store = useSceneStore.getState()
					const newModel = offsetFaceComplete(store.model, this.state.activeFaceId, distance)
					store.applyModel(newModel)
					useToolStore.getState().setMeasurement(formatLength(Math.abs(distance)), true)
				}
			}
			return
		}

		// Hover phase: highlight face under cursor
		const ray = this.getRay(pos.x, pos.y, width, height)
		const hit = raycastModel(model, ray, this.ctx.camera, width, height, pos.x, pos.y)

		this.state.hoveredFaceId = hit?.type === 'face' ? hit.id : null

		if (this.state.hoveredFaceId) {
			const face = model.faces[this.state.hoveredFaceId]
			if (face) {
				const pts = getFaceVertexPositions(model, face)
				this.ctx.sceneSync.addTempPolygon(pts as Vec3[], 0x1a73e8, 0.25)
			}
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

		if (!this.state.hoveredFaceId) return

		const model = useSceneStore.getState().model
		const face = model.faces[this.state.hoveredFaceId]
		if (!face) return

		// Compute face centroid and capture click point on face plane
		const pts = getFaceVertexPositions(model, face) as Vec3[]
		const centroid = vec3Centroid(pts)

		const { width, height } = this.ctx.getCanvasSize()
		const ray = this.getRay(pos.x, pos.y, width, height)
		const clickPoint = this.projectRayOntoFacePlane(ray, centroid, face.normal as Vec3)

		this.savedSnapshot = cloneModel(model)
		useSceneStore.getState().pushToHistory('Offset')

		this.state.phase = 'active'
		this.state.activeFaceId = this.state.hoveredFaceId
		this.state.faceNormal = face.normal as Vec3
		this.state.faceCentroid = centroid
		this.state.clickFacePoint = clickPoint
		this.state.startMouseX = pos.x
		this.state.startMouseY = pos.y

		useToolStore.getState().setStatusText('Offset: Move mouse to set distance, click to confirm.')
	}

	onMouseUp(_e: MouseEvent): void {}

	private commit(): void {
		this.savedSnapshot = null
		this.state = {
			phase: 'hover',
			hoveredFaceId: null,
			activeFaceId: null,
			faceNormal: null,
			faceCentroid: null,
			clickFacePoint: null,
			startMouseX: 0,
			startMouseY: 0,
		}
		useToolStore.getState().setMeasurement('')
		useToolStore.getState().setStatusText(this.statusText)
		this.ctx.sceneSync.clearTemp()
	}

	private cancel(): void {
		if (this.savedSnapshot) {
			useSceneStore.getState().applyModel(this.savedSnapshot)
		}
		this.savedSnapshot = null
		this.state = {
			phase: 'hover',
			hoveredFaceId: null,
			activeFaceId: null,
			faceNormal: null,
			faceCentroid: null,
			clickFacePoint: null,
			startMouseX: 0,
			startMouseY: 0,
		}
		useToolStore.getState().setMeasurement('')
		useToolStore.getState().setStatusText(this.statusText)
		this.ctx.sceneSync.clearTemp()
	}

	onKeyDown(e: KeyboardEvent): void {
		super.onKeyDown(e)
		if (e.key === 'Escape') this.cancel()
	}

	/** Project a camera ray onto the face plane, return the intersection point. */
	private projectRayOntoFacePlane(ray: { origin: Vec3; direction: Vec3 }, planePoint: Vec3, planeNormal: Vec3): Vec3 {
		const denom = vec3Dot(planeNormal, ray.direction)
		if (Math.abs(denom) < 1e-8) return planePoint
		const t = vec3Dot(planeNormal, vec3Sub(planePoint, ray.origin)) / denom
		return vec3Add(ray.origin, vec3Scale(ray.direction, t))
	}

	/**
	 * Compute offset distance from current mouse position.
	 * Projects mouse onto the face plane and measures distance from the click point.
	 */
	private computeDistance(x: number, y: number, width: number, height: number): number | null {
		const { clickFacePoint, faceCentroid, faceNormal } = this.state
		if (!clickFacePoint || !faceCentroid || !faceNormal) return null

		const ray = this.getRay(x, y, width, height)
		const currentPoint = this.projectRayOntoFacePlane(ray, faceCentroid, faceNormal)

		// Unsigned distance from click point to current mouse position on face plane
		const delta = vec3Sub(currentPoint, clickFacePoint)
		return Math.sqrt(delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2])
	}
}
