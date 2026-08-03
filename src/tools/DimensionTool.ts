/**
 * DimensionTool — SketchUp-style linear dimensions (P2.6).
 *
 * Flow: click point A (inference snapped) → click point B → move the cursor
 * to set the dimension line's offset (perpendicular to AB in the plane
 * containing AB and the cursor) → click places the dimension.
 *
 * The dimension records raw world points, so the measured text is STATIC —
 * editing geometry afterwards never updates a placed dimension (SketchUp
 * parity; re-association is deferred). Double-click a dimension with the
 * Select tool to override its text.
 *
 * ROOT-ONLY: like guides/section planes, dimensions live in the root model;
 * placement is refused while an edit context is open.
 */

import type { ToolId, Vec3 } from '@/types'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { useToolStore } from '@/store/toolStore'
import { addDimension, dimensionLayout } from '@/core/Annotations'
import { formatLength, vec3Distance, vec3Dot, vec3Normalize, vec3Scale, vec3Sub } from '@/utils/math3d'

type Phase = 'pickA' | 'pickB' | 'placeOffset'

export class DimensionTool extends BaseTool {
	readonly id: ToolId = 'dimension'
	readonly name = 'Dimension'
	readonly cursor = 'crosshair'
	readonly statusText = 'Dimension: Click the first point.'

	private phase: Phase = 'pickA'
	private a: Vec3 | null = null
	private b: Vec3 | null = null
	private offset: Vec3 = [0, 0, 0]

	deactivate(): void {
		this.reset()
		super.deactivate()
	}

	private reset(): void {
		this.phase = 'pickA'
		this.a = null
		this.b = null
		this.offset = [0, 0, 0]
		useToolStore.getState().setStatusText(this.statusText)
		useToolStore.getState().setMeasurement('')
	}

	/** Perpendicular component of (p − a) relative to the AB direction. */
	private offsetFromCursor(p: Vec3): Vec3 {
		const a = this.a!
		const b = this.b!
		const u = vec3Normalize(vec3Sub(b, a))
		const d = vec3Sub(p, a)
		const along = vec3Dot(d, u)
		return vec3Sub(d, vec3Scale(u, along))
	}

	onMouseMove(e: MouseEvent): void {
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.a ?? undefined)
		this.ctx.sceneSync.clearTemp()
		this.ctx.inferenceRenderer.render(inference, pos.x, pos.y, this.phase === 'pickB' ? this.a ?? undefined : undefined)
		if (inference.type === 'none') return

		if (this.phase === 'pickB' && this.a) {
			this.ctx.sceneSync.addTempPoint(this.a, 0x00cc44)
			this.ctx.sceneSync.addTempLine(this.a, inference.position, 0x7a7a84)
			useToolStore.getState().setMeasurement(formatLength(vec3Distance(this.a, inference.position)), true)
		} else if (this.phase === 'placeOffset' && this.a && this.b) {
			this.offset = this.offsetFromCursor(inference.position)
			this.drawPreview()
		}
	}

	onMouseDown(e: MouseEvent): void {
		if (e.button !== 0) return
		if (useSceneStore.getState().editingPath.length > 0) {
			useToolStore.getState().setStatusText('Dimensions are placed at the root — close the group/component first.')
			return
		}
		const pos = this.getCanvasPos(e)
		const inference = this.computeInferenceAt(pos.x, pos.y, this.a ?? undefined)
		if (inference.type === 'none') return

		if (this.phase === 'pickA') {
			this.a = inference.position
			this.phase = 'pickB'
			useToolStore.getState().setStatusText('Dimension: Click the second point.')
		} else if (this.phase === 'pickB') {
			if (!this.a || vec3Distance(this.a, inference.position) < 1e-6) return
			this.b = inference.position
			this.phase = 'placeOffset'
			useToolStore.getState().setStatusText('Dimension: Move to position the dimension line, click to place.')
		} else {
			this.commit(inference.position)
		}
	}

	private commit(cursor: Vec3): void {
		if (!this.a || !this.b) return
		this.offset = this.offsetFromCursor(cursor)
		const store = useSceneStore.getState()
		const [newModel, id] = addDimension(store.model, this.a, this.b, this.offset)
		store.applyModel(newModel)
		store.setSelection([id])
		store.pushToHistory('Add Dimension')

		const text = formatLength(vec3Distance(this.a, this.b))
		this.ctx.sceneSync.clearTemp()
		this.reset()
		useToolStore.getState().setMeasurement(text)
		useToolStore.getState().setStatusText(`Dimension placed (${text}). Click the first point of the next dimension.`)
	}

	private drawPreview(): void {
		if (!this.a || !this.b) return
		const layout = dimensionLayout({ a: this.a, b: this.b, offset: this.offset })
		const color = 0x7a7a84
		this.ctx.sceneSync.addTempLine(layout.extA[0], layout.extA[1], color)
		this.ctx.sceneSync.addTempLine(layout.extB[0], layout.extB[1], color)
		this.ctx.sceneSync.addTempLine(layout.lineA, layout.lineB, color)
		for (const [t1, t2] of layout.ticks) this.ctx.sceneSync.addTempLine(t1, t2, color)
		useToolStore.getState().setMeasurement(formatLength(vec3Distance(this.a, this.b)), true)
	}

	protected onEscape(): void {
		super.onEscape()
		this.reset()
	}
}
