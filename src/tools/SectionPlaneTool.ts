/**
 * SectionPlaneTool — place a SketchUp-style section plane.
 *
 * Hovering glues a translucent plane preview (green boundary frame, SketchUp
 * look) to the face/surface under the cursor — the preview takes the hovered
 * face's plane (instance faces included via the inference planeNormal);
 * anywhere else falls back to the ground plane. Click places a SectionPlane
 * at that pose. The new plane cuts immediately; placing it deactivates every
 * other plane (single-active invariant, see core/SectionPlanes.ts). Escape
 * cancels back to the Select tool.
 *
 * Root-only: while an edit context is open the tool refuses to place
 * (SketchUp attaches planes to the open context — deferred).
 */

import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { getToolManager } from '@/utils/globals'
import { addSectionPlane, sectionPlaneFrame, sectionPlaneCorners } from '@/core/SectionPlanes'
import { AXIS_Y, vec3Length, vec3Normalize } from '@/utils/math3d'

const PREVIEW_COLOR = 0x2fbf4a // SketchUp green placement frame

export class SectionPlaneTool extends BaseTool {
	readonly id: ToolId = 'sectionplane'
	readonly name = 'Section Plane'
	readonly cursor = 'crosshair'
	readonly statusText = 'Section Plane: Hover a face to orient the plane, click to place. Esc to cancel.'

	private hoverOrigin: Vec3 | null = null
	private hoverNormal: Vec3 = AXIS_Y

	deactivate(): void {
		this.hoverOrigin = null
		super.deactivate()
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y)
		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)

		if (inference.type === 'none') {
			this.hoverOrigin = null
			return
		}

		// Orientation: hovered face/surface plane (planeNormal covers real faces,
		// instance faces and the ground fallback alike); ground plane otherwise.
		const n = inference.planeNormal && vec3Length(inference.planeNormal) > 0.5 ? vec3Normalize(inference.planeNormal) : AXIS_Y
		this.hoverOrigin = inference.position
		this.hoverNormal = n

		this.drawPreview(this.hoverOrigin, n)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		const store = useSceneStore.getState()
		if (store.editingPath.length > 0) {
			useToolStore.getState().setStatusText('Section planes are placed at the root — close the group/component first.')
			return
		}
		if (!this.hoverOrigin) {
			const pos = this.getCanvasPos(e)
			const inference = this.computeInferenceAt(pos.x, pos.y)
			if (inference.type === 'none') return
			this.hoverOrigin = inference.position
			this.hoverNormal =
				inference.planeNormal && vec3Length(inference.planeNormal) > 0.5 ? vec3Normalize(inference.planeNormal) : AXIS_Y
		}

		const [newModel, id] = addSectionPlane(store.model, this.hoverOrigin, this.hoverNormal)
		store.applyModel(newModel)
		store.setSelection([id])
		store.pushToHistory('Place Section Plane')

		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.clear()
		useToolStore.getState().setStatusText('Section plane placed. Move/Rotate to reposition; double-click toggles the cut.')
	}

	protected onEscape(): void {
		super.onEscape()
		this.hoverOrigin = null
		// Escape cancels placement — back to Select (no plane committed).
		getToolManager()?.setActiveTool('select')
	}

	/** Green boundary frame + translucent quad glued to the hovered surface. */
	private drawPreview(origin: Vec3, normal: Vec3): void {
		const model = this.getEditModel()
		const frame = sectionPlaneFrame(model, {
			id: '__preview__',
			name: '',
			origin,
			normal,
			active: false,
			hidden: false,
		})
		const corners = sectionPlaneCorners(frame)
		this.ctx.sceneSync.addTempPolygon([...corners], PREVIEW_COLOR, 0.12)
		for (let i = 0; i < 4; i++) {
			this.ctx.sceneSync.addTempLine(corners[i], corners[(i + 1) % 4], PREVIEW_COLOR)
		}
	}
}
