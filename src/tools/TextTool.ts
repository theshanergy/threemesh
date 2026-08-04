/**
 * TextTool — SketchUp-style leader text (P2.6).
 *
 * Flow: click an entity/point (inference snapped) to set the anchor → move
 * to position the label (the offset is stored in SCREEN pixels, so the label
 * keeps its placement relative to the projected anchor as the camera moves)
 * → click places → a modal text dialog (P3.10) asks for the text. SketchUp-style default
 * text: face → its area, anything else → the anchored point's coordinates.
 *
 * ROOT-ONLY like dimensions; placement refused inside edit contexts.
 */

import * as THREE from 'three'
import type { ToolId, Vec3, InferenceResult } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { addTextAnnotation } from '@/core/Annotations'
import { getFaceArea } from '@/core/FaceGeometry'
import { formatArea, formatLength, screenToNDC, toThree } from '@/utils/math3d'
import { showPromptDialog } from '@/store/dialogStore'

export class TextTool extends BaseTool {
	readonly id: ToolId = 'text'
	readonly name = 'Text'
	readonly cursor = 'crosshair'
	readonly statusText = 'Text: Click a point or entity to attach a note to.'

	private anchor: Vec3 | null = null
	private defaultText = ''
	private screenOffset: [number, number] = [40, -40]

	deactivate(): void {
		this.reset()
		super.deactivate()
	}

	private reset(): void {
		this.anchor = null
		this.screenOffset = [40, -40]
		useToolStore.getState().setStatusText(this.statusText)
	}

	/** SketchUp-style default text for the clicked target. */
	private defaultTextFor(inference: InferenceResult): string {
		const model = this.getEditModel()
		if (inference.type === 'onFace' && inference.entityId) {
			const face = model.faces[inference.entityId]
			if (face) {
				try {
					// Outer loop minus hole loops (P0.4 island support).
					return formatArea(getFaceArea(model, face))
				} catch {
					/* fall through to coordinates */
				}
			}
		}
		const [x, y, z] = inference.position
		return `${formatLength(x)}, ${formatLength(y)}, ${formatLength(z)}`
	}

	/** World point under the cursor at the anchor's projected depth (leader preview). */
	private cursorAtAnchorDepth(x: number, y: number): Vec3 | null {
		if (!this.anchor) return null
		const { width, height } = this.ctx.getCanvasSize()
		const cam = this.ctx.camera
		const ndcZ = toThree(this.anchor).project(cam).z
		const [nx, ny] = screenToNDC(x, y, width, height)
		const p = new THREE.Vector3(nx, ny, ndcZ).unproject(cam)
		return [p.x, p.y, p.z]
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		this.ctx.sceneSync.clearTemp()

		if (!this.anchor) {
			const inference = this.computeInferenceAt(pos.x, pos.y)
			this.ctx.inferenceRenderer.render(inference, pos.x, pos.y)
			return
		}

		// Positioning phase: leader preview from the anchor to the cursor.
		this.ctx.inferenceRenderer.clear()
		this.ctx.sceneSync.addTempPoint(this.anchor, 0x528bff, 0.12)
		const cursorWorld = this.cursorAtAnchorDepth(pos.x, pos.y)
		if (cursorWorld) this.ctx.sceneSync.addTempLine(this.anchor, cursorWorld, 0x7a7a84)
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		if (useSceneStore.getState().editingPath.length > 0) {
			useToolStore.getState().setStatusText('Text annotations are placed at the root — close the group/component first.')
			return
		}
		const pos = this.getCanvasPos(e)

		if (!this.anchor) {
			const inference = this.computeInferenceAt(pos.x, pos.y)
			if (inference.type === 'none') return
			this.anchor = inference.position
			this.defaultText = this.defaultTextFor(inference)
			useToolStore.getState().setStatusText('Text: Move to position the label, click to place.')
			return
		}

		// Placement click: screen offset = cursor − projected anchor.
		const { width, height } = this.ctx.getCanvasSize()
		const anchorScreen = this.worldToScreen(this.anchor, width, height)
		this.screenOffset = [pos.x - anchorScreen[0], pos.y - anchorScreen[1]]

		// Modal prompt (P3.10) — capture the placement locally so the tool can
		// reset immediately; the annotation lands when the dialog confirms.
		const anchor = this.anchor
		const screenOffset = this.screenOffset
		this.ctx.sceneSync.clearTemp()
		this.reset()
		void showPromptDialog({ title: 'Text', label: 'Label text', initial: this.defaultText, confirmLabel: 'Place' }).then((text) => {
			if (text === null || text.trim().length === 0) return // cancelled — abandon placement
			const store = useSceneStore.getState()
			const [newModel, id] = addTextAnnotation(store.model, anchor, screenOffset, text.trim(), true)
			store.applyModel(newModel)
			store.setSelection([id])
			store.pushToHistory('Add Text')
			useToolStore.getState().setStatusText('Text placed. Click another point to add more, or Esc.')
		})
	}

	protected onEscape(): void {
		super.onEscape()
		this.reset()
	}
}
