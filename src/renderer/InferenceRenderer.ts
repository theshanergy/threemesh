/**
 * InferenceRenderer — renders visual snap/inference cues on top of the scene.
 * Uses a 2D canvas overlay for crisp rendering without depth issues.
 */

import type { InferenceResult, Vec3 } from '@/types'
import * as THREE from 'three'
import { toThree } from '@/utils/math3d'

// Concrete font stack matching the app's --font-family-sans (index.css) —
// CSS var() references do not resolve inside canvas font strings (P4.4).
const OVERLAY_FONT = '11px "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'

export class InferenceRenderer {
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
    this.overlay.style.zIndex = '10'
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

  clear(): void {
    this.ctx.clearRect(0, 0, this.cssWidth, this.cssHeight)
  }

  render(
    inference: InferenceResult | null,
    _mouseX: number,
    _mouseY: number,
    startPoint?: Vec3,
    autoClear = true,
  ): void {
    if (autoClear) this.clear()
    if (!inference || inference.type === 'none' || !this.camera) return

    const snappedScreen = this.worldToScreen(inference.position)
    if (!snappedScreen) return

    const { ctx } = this

    // Draw the inference line from the start point: axis-colored for axis
    // locks/alignments, magenta for parallel/perpendicular (SketchUp).
    // A locked inference (Shift / axis keys) renders thicker.
    const directional =
      inference.type === 'onAxis' ||
      inference.type === 'parallel' ||
      inference.type === 'perpendicular'
    if (directional && startPoint) {
      const startScreen = this.worldToScreen(startPoint)
      if (startScreen) {
        const axisColors: Record<string, string> = {
          red: '#ff2200',
          green: '#00aa44',
          blue: '#2244cc',
        }
        const color =
          inference.type === 'onAxis'
            ? axisColors[inference.axisColor ?? 'blue'] ?? '#2244cc'
            : '#cc00cc'
        ctx.beginPath()
        ctx.strokeStyle = color
        ctx.lineWidth = inference.locked ? 3 : 1.5
        ctx.setLineDash([6, 4])
        ctx.moveTo(startScreen[0], startScreen[1])
        ctx.lineTo(snappedScreen[0], snappedScreen[1])
        ctx.stroke()
        ctx.setLineDash([])
      }
    }

    // Draw line from start point to snapped point
    if (startPoint) {
      const startScreen = this.worldToScreen(startPoint)
      if (startScreen) {
        ctx.beginPath()
        ctx.strokeStyle = 'rgba(82, 139, 255, 0.6)'
        ctx.lineWidth = 1
        ctx.moveTo(startScreen[0], startScreen[1])
        ctx.lineTo(snappedScreen[0], snappedScreen[1])
        ctx.stroke()
      }
    }

    // Draw constrained snap guide line (magenta dashed, SketchUp convention)
    if (inference.guideSource) {
      const guideScreen = this.worldToScreen(inference.guideSource)
      if (guideScreen) {
        ctx.beginPath()
        ctx.strokeStyle = '#cc00cc'
        ctx.lineWidth = 1.5
        ctx.setLineDash([4, 3])
        ctx.moveTo(guideScreen[0], guideScreen[1])
        ctx.lineTo(snappedScreen[0], snappedScreen[1])
        ctx.stroke()
        ctx.setLineDash([])
        // small dot at the guide source geometry
        ctx.beginPath()
        ctx.arc(guideScreen[0], guideScreen[1], 3, 0, Math.PI * 2)
        ctx.fillStyle = '#cc00cc'
        ctx.fill()
      }
    }

    // Draw snap indicator dot
    const dotColors: Partial<Record<InferenceResult['type'], string>> = {
      endpoint: '#00cc44',
      midpoint: '#00bbdd',
      onEdge: '#cc2200',
      onFace: '#2244cc',
      onAxis: '#8800cc',
      intersection: '#ddaa00',
      parallel: '#cc00cc',
      perpendicular: '#cc00cc',
    }

    const color = dotColors[inference.type] ?? '#00cc44'
    const radius = inference.type === 'endpoint' ? 5 : 4

    // Outer ring
    ctx.beginPath()
    ctx.arc(snappedScreen[0], snappedScreen[1], radius + 2, 0, Math.PI * 2)
    ctx.strokeStyle = 'white'
    ctx.lineWidth = 2
    ctx.stroke()

    // Colored dot
    ctx.beginPath()
    ctx.arc(snappedScreen[0], snappedScreen[1], radius, 0, Math.PI * 2)
    ctx.fillStyle = color
    ctx.fill()

    // Special shapes for different inference types
    if (inference.type === 'midpoint') {
      // Draw a small diamond instead
      ctx.beginPath()
      ctx.moveTo(snappedScreen[0], snappedScreen[1] - 6)
      ctx.lineTo(snappedScreen[0] + 5, snappedScreen[1])
      ctx.lineTo(snappedScreen[0], snappedScreen[1] + 6)
      ctx.lineTo(snappedScreen[0] - 5, snappedScreen[1])
      ctx.closePath()
      ctx.fillStyle = color
      ctx.fill()
      ctx.strokeStyle = 'white'
      ctx.lineWidth = 1.5
      ctx.stroke()
    }

    // Draw tooltip text
    if (inference.description || (inference.type as string) !== 'none') {
      const label = inference.description ?? this.getInferenceLabel(inference.type)
      if (label) {
        const tx = snappedScreen[0] + 12
        const ty = snappedScreen[1] - 8

        ctx.font = OVERLAY_FONT
        const metrics = ctx.measureText(label)
        const padding = 5

        ctx.fillStyle = 'rgba(22, 22, 24, 0.85)'
        ctx.beginPath()
        ctx.roundRect(tx - padding, ty - 14, metrics.width + padding * 2, 20, 4)
        ctx.fill()
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)'
        ctx.lineWidth = 1
        ctx.stroke()

        ctx.fillStyle = '#ededed'
        ctx.fillText(label, tx, ty)
      }
    }
  }

  renderRubberBand(x1: number, y1: number, x2: number, y2: number): void {
    const ctx = this.ctx
    ctx.beginPath()
    ctx.strokeStyle = 'rgba(82, 139, 255, 0.8)'
    ctx.lineWidth = 1
    ctx.setLineDash([5, 3])
    ctx.rect(
      Math.min(x1, x2),
      Math.min(y1, y2),
      Math.abs(x2 - x1),
      Math.abs(y2 - y1),
    )
    ctx.stroke()
    ctx.setLineDash([])

    ctx.fillStyle = 'rgba(82, 139, 255, 0.08)'
    ctx.fillRect(
      Math.min(x1, x2),
      Math.min(y1, y2),
      Math.abs(x2 - x1),
      Math.abs(y2 - y1),
    )
  }

  renderGizmoLine(worldStart: Vec3, worldEnd: Vec3, color: string, dashed = false): void {
    const s1 = this.worldToScreen(worldStart)
    const s2 = this.worldToScreen(worldEnd)
    if (!s1 || !s2) return

    const ctx = this.ctx
    ctx.beginPath()
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    if (dashed) ctx.setLineDash([5, 3])
    ctx.moveTo(s1[0], s1[1])
    ctx.lineTo(s2[0], s2[1])
    ctx.stroke()
    if (dashed) ctx.setLineDash([])
  }

  private worldToScreen(pos: Vec3): [number, number] | null {
    if (!this.camera) return null
    const vec = toThree(pos).project(this.camera)
    const x = ((vec.x + 1) / 2) * this.cssWidth
    const y = ((-vec.y + 1) / 2) * this.cssHeight
    return [x, y]
  }

  private getInferenceLabel(type: InferenceResult['type']): string {
    switch (type) {
      case 'endpoint': return 'Endpoint'
      case 'midpoint': return 'Midpoint'
      case 'onEdge': return 'On Edge'
      case 'onFace': return 'On Face'
      case 'onAxis': return 'On Axis'
      case 'intersection': return 'Intersection'
      case 'parallel': return 'Parallel'
      case 'perpendicular': return 'Perpendicular'
      default: return ''
    }
  }

  dispose(): void {
    this.dprMedia?.removeEventListener('change', this.onDprChange)
    this.dprMedia = null
    this.overlay.remove()
  }
}
