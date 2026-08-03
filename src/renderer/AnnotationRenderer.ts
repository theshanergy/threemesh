/**
 * AnnotationRenderer — draws the SCREEN-SPACE parts of annotations on a 2D
 * canvas overlay: dimension label pills at the dimension-line midpoint, and
 * text annotations (leader line from the projected anchor + label pill at
 * anchor + screenOffset).
 *
 * WIRING DECISION (P2.6): the inference overlay is cleared/redrawn by tools
 * on mousemove only, so persistent labels cannot ride on it — they would be
 * wiped between events and would not track camera motion. Instead this class
 * owns a SECOND overlay canvas (below the inference canvas) and is redrawn
 * every frame from ViewportRenderer's rAF loop (onAfterRender hook). A frame
 * with a handful of annotations costs a canvas clear plus a few text draws —
 * negligible — and labels re-project automatically on every camera change.
 */

import type * as THREE from 'three'
import type { SceneModel } from '@/types'
import {
	annotationLabelText,
	dimensionLayout,
	getAnnotations,
	isAnnotationVisible,
	textLabelScreenPos,
} from '@/core/Annotations'
import { worldToScreen } from '@/utils/math3d'

// Concrete font stack matching the app's --font-family-sans (index.css) —
// CSS var() references do not resolve inside canvas font strings (P4.4).
const FONT = '11px "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
const PADDING_X = 6
const PILL_H = 18

export class AnnotationRenderer {
	private overlay: HTMLCanvasElement
	private ctx: CanvasRenderingContext2D
	private camera: THREE.Camera | null = null
	// Canvas size in CSS pixels; the backing store is scaled by devicePixelRatio
	// (P4.4 HiDPI) and a dpr-scaled transform keeps all drawing in CSS pixels.
	private cssWidth = 0
	private cssHeight = 0
	private dpr = 1
	private dprMedia: MediaQueryList | null = null
	private readonly onDprChange = (): void => {
		this.applySize()
		this.watchDpr()
	}

	constructor(container: HTMLElement) {
		this.overlay = document.createElement('canvas')
		this.overlay.style.position = 'absolute'
		this.overlay.style.top = '0'
		this.overlay.style.left = '0'
		this.overlay.style.pointerEvents = 'none'
		// Below the inference overlay (z 10): snap cues draw over labels.
		this.overlay.style.zIndex = '9'
		container.appendChild(this.overlay)
		this.ctx = this.overlay.getContext('2d')!
		this.watchDpr()
	}

	resize(width: number, height: number): void {
		// 0×0 (hidden / not-yet-laid-out container) would wipe the backing store
		// and make every subsequent draw a no-op — skip, like ViewportRenderer.
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
		this.cssWidth = width
		this.cssHeight = height
		this.applySize()
	}

	/** (Re)apply the CSS size × devicePixelRatio to the canvas backing store. */
	private applySize(): void {
		if (this.cssWidth <= 0 || this.cssHeight <= 0) return
		this.dpr = window.devicePixelRatio || 1
		this.overlay.width = Math.round(this.cssWidth * this.dpr)
		this.overlay.height = Math.round(this.cssHeight * this.dpr)
		this.overlay.style.width = `${this.cssWidth}px`
		this.overlay.style.height = `${this.cssHeight}px`
		// Draw in CSS pixel coordinates on the HiDPI backing store.
		this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
	}

	/** Re-arm a matchMedia listener that fires when devicePixelRatio changes. */
	private watchDpr(): void {
		this.dprMedia?.removeEventListener('change', this.onDprChange)
		this.dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
		this.dprMedia.addEventListener('change', this.onDprChange)
	}

	setCamera(camera: THREE.Camera): void {
		this.camera = camera
	}

	/** Clear + draw all visible annotation labels. Called once per rendered frame. */
	draw(model: SceneModel, selectedIds: ReadonlyArray<string>): void {
		const { ctx } = this
		ctx.clearRect(0, 0, this.cssWidth, this.cssHeight)
		if (!this.camera) return

		const annotations = Object.values(getAnnotations(model))
		if (annotations.length === 0) return

		const w = this.cssWidth
		const h = this.cssHeight
		ctx.font = FONT

		for (const ann of annotations) {
			if (!isAnnotationVisible(model, ann)) continue
			const selected = selectedIds.includes(ann.id)

			if (ann.kind === 'dimension') {
				const mid = worldToScreen(dimensionLayout(ann).mid, this.camera, w, h)
				if (!this.onScreenish(mid)) continue
				this.drawLabel(mid, annotationLabelText(ann), selected)
			} else {
				const anchor = worldToScreen(ann.anchor, this.camera, w, h)
				const label = textLabelScreenPos(ann, this.camera, w, h)
				if (!this.onScreenish(anchor) && !this.onScreenish(label)) continue
				if (ann.leader) {
					ctx.beginPath()
					ctx.strokeStyle = selected ? '#528bff' : '#7a7a84'
					ctx.lineWidth = 1
					ctx.moveTo(anchor[0], anchor[1])
					ctx.lineTo(label[0], label[1])
					ctx.stroke()
					// Small dot at the anchored point (SketchUp leader arrow stand-in)
					ctx.beginPath()
					ctx.arc(anchor[0], anchor[1], 2.5, 0, Math.PI * 2)
					ctx.fillStyle = selected ? '#528bff' : '#7a7a84'
					ctx.fill()
				}
				this.drawLabel(label, ann.text, selected)
			}
		}
	}

	/** Loose visibility test — reject points projected far outside the canvas. */
	private onScreenish(p: [number, number]): boolean {
		const m = 200
		return Number.isFinite(p[0]) && Number.isFinite(p[1]) &&
			p[0] > -m && p[0] < this.cssWidth + m && p[1] > -m && p[1] < this.cssHeight + m
	}

	private drawLabel(center: [number, number], text: string, selected: boolean): void {
		const { ctx } = this
		const metrics = ctx.measureText(text)
		const bw = metrics.width + PADDING_X * 2
		const x = center[0] - bw / 2
		const y = center[1] - PILL_H / 2

		ctx.fillStyle = 'rgba(22, 22, 24, 0.85)'
		ctx.beginPath()
		ctx.roundRect(x, y, bw, PILL_H, 4)
		ctx.fill()
		ctx.strokeStyle = selected ? '#528bff' : 'rgba(255, 255, 255, 0.15)'
		ctx.lineWidth = selected ? 1.5 : 1
		ctx.stroke()

		ctx.fillStyle = selected ? '#9dbeff' : '#ededed'
		ctx.textBaseline = 'middle'
		ctx.fillText(text, x + PADDING_X, center[1] + 0.5)
		ctx.textBaseline = 'alphabetic'
	}

	dispose(): void {
		this.dprMedia?.removeEventListener('change', this.onDprChange)
		this.dprMedia = null
		this.overlay.remove()
	}
}
