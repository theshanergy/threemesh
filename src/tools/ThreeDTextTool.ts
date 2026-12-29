/**
 * ThreeDTextTool — place extruded 3D text as a component instance (P2.6).
 *
 * Flow: hover to see the target plane (face/surface via inference, ground
 * fallback — same glue behavior as the Section Plane tool), click → modal
 * text dialog (P3.10) for the text (ONE prompt; height fixed at 12" and
 * extrusion at height/4 — configurable height/depth/font options are deferred)
 * → the text geometry is generated (font lazy-loaded) and placed as
 * a component instance at the click point, oriented to the clicked plane.
 *
 * Placement works at the root only (like other annotation-family tools).
 */

import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { isSceneCurrent } from '@/store/sceneRevision'
import { useToolStore } from '@/store/toolStore'
import { add3DText, DEFAULT_TEXT_HEIGHT } from '@/core/Text3D'
import { AXIS_Y, vec3Length, vec3Normalize } from '@/utils/math3d'
import { showPromptDialog } from '@/store/dialogStore'

export class ThreeDTextTool extends BaseTool {
	readonly id: ToolId = 'threedtext'
	readonly name = '3D Text'
	readonly cursor = 'crosshair'
	readonly statusText = '3D Text: Click a face or the ground to place text (height 12").'

	private placement: symbol | null = null

	deactivate(): void {
		this.placement = null
		super.deactivate()
	}

	protected onEscape(): void {
		this.placement = null
		super.onEscape()
		useToolStore.getState().setStatusText(this.statusText)
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y)
		this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0 || this.placement) return
		if (useSceneStore.getState().editingPath.length > 0) {
			useToolStore.getState().setStatusText('3D Text is placed at the root — close the group/component first.')
			return
		}
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y)
		if (inference.type === 'none') return

		const origin = inference.position
		const normal: Vec3 =
			inference.planeNormal && vec3Length(inference.planeNormal) > 0.5
				? vec3Normalize(inference.planeNormal)
				: AXIS_Y

		void this.place(origin, normal)
	}

	private async place(origin: Vec3, normal: Vec3): Promise<void> {
		const store = useSceneStore.getState()
		const placement = Symbol()
		this.placement = placement
		try {
			const text = await showPromptDialog({ title: '3D Text', label: 'Text (height 12")', initial: '', confirmLabel: 'Place' })
			if (!text?.trim() || this.placement !== placement || !isSceneCurrent(store)) return
			useToolStore.getState().setStatusText('3D Text: Generating…')
			const result = await add3DText(store.model, text, origin, normal, DEFAULT_TEXT_HEIGHT)
			if (this.placement !== placement) return
			if (!isSceneCurrent(store)) {
				useToolStore.getState().setStatusText('The model changed while the font loaded. Click to place text again.')
				return
			}
			if (!result) {
				useToolStore.getState().setStatusText('3D Text: Nothing to place for that text.')
				return
			}
			store.applyModel(result.model)
			store.setSelection([result.instanceId])
			store.pushToHistory('3D Text')
			useToolStore.getState().setStatusText('3D Text placed. Click to place more, or Esc.')
		} catch (err) {
			if (this.placement !== placement || !isSceneCurrent(store)) return
			console.warn('[3dtext] failed to generate text geometry', err)
			useToolStore.getState().setStatusText('3D Text: Failed to generate text geometry.')
		} finally {
			if (this.placement === placement) this.placement = null
		}
	}
}
