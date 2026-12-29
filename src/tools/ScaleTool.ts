import type { ToolId, Vec3 } from '@/types'
import type { ToolContext } from './BaseTool'
import { SnapshotBasedTool } from './SnapshotBasedTool'
import { useToolStore } from '@/store/toolStore'
import { vec3Sub, vec3Dot, vec3Normalize, vec3Length, vec3Add, vec3Scale } from '@/utils/math3d'
import { scaleSelection, getSelectionBounds, type BoundingBox } from '@/core/Operations'
import { unitlessValue, type ParsedMeasurement } from '@/utils/measurement'

type Phase = 'idle' | 'drag'

interface Grip {
  pos: Vec3
  /** Scale anchor when Ctrl is NOT held (opposite corner / opposite face). */
  opposite: Vec3
  kind: 'corner' | 'face'
  /** World axis for 1-axis (face-center) grips. */
  axis: 0 | 1 | 2 | null
}

const GRIP_PICK_RADIUS = 14 // px

export class ScaleTool extends SnapshotBasedTool {
  readonly id: ToolId = 'scale'
  readonly name = 'Scale'
  readonly cursor = 'crosshair'
  readonly statusText = 'Scale: Drag a grip. Corners = uniform, face centers = 1 axis. Ctrl = about center.'

  private phase: Phase = 'idle'
  private grips: Grip[] = []
  private bounds: BoundingBox | null = null
  private hoveredGrip: Grip | null = null

  // Drag state
  private drag: {
    grip: Grip
    bounds: BoundingBox
    ids: string[]
    /** Fixed drag direction (anchor → grip); sign flips mirror. */
    axisDir: Vec3
  } | null = null
  /** Factors of the current preview (x, y, z). */
  private lastFactors: [number, number, number] = [1, 1, 1]
  private aboutCenter = false

  /** Params retained after a commit so a typed factor can re-apply it. */
  private lastCommit: {
    ids: string[]
    anchor: Vec3
    kind: 'corner' | 'face'
    axis: 0 | 1 | 2 | null
    /** Original selection size along the dragged axis (absolute typed sizes). */
    axisSize: number
    historyRevision: number
  } | null = null

  activate(ctx: ToolContext): void {
    super.activate(ctx)
    this.drawGizmo()
  }

  canReapplyMeasurement(): boolean {
    return this.canReapply(this.lastCommit?.historyRevision)
  }

  deactivate(): void {
    if (this.phase === 'drag') this.restoreSnapshot()
    super.deactivate()
    this.phase = 'idle'
    this.drag = null
    this.hoveredGrip = null
    this.lastCommit = null
  }

  onMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return
    const store = this.scene
    if (store.selection.ids.length === 0) {
      useToolStore.getState().setStatusText('Scale: Select objects first.')
      return
    }

    const pos = this.getCanvasPos(e)
    this.refreshGizmo()
    const grip = this.findGripAt(pos.x, pos.y)
    if (!grip || !this.bounds) return

    this.aboutCenter = e.ctrlKey
    const anchor = this.currentAnchor(grip, this.bounds)
    const dir = vec3Sub(grip.pos, anchor)
    const len = vec3Length(dir)
    if (len < 1e-6) return

    this.drag = {
      grip,
      bounds: this.bounds,
      ids: [...store.selection.ids],
      axisDir: vec3Normalize(dir),
    }
    this.lastFactors = [1, 1, 1]
    this.saveSnapshot()
    this.phase = 'drag'
    this.lastCommit = null
    this.tool.setMeasurement('', true)
    useToolStore.getState().setStatusText('Scale: Drag to scale. Ctrl toggles about-center. Drag through the anchor to mirror.')
  }

  onMouseMove(e: MouseEvent): void {
    const pos = this.getCanvasPos(e)

    if (this.phase !== 'drag' || !this.drag || !this.modelSnapshot) {
      // Idle: keep the gizmo fresh and highlight the grip under the cursor.
      this.refreshGizmo()
      this.hoveredGrip = this.findGripAt(pos.x, pos.y)
      this.drawGizmo()
      useToolStore.getState().setCursor(this.hoveredGrip ? 'pointer' : 'crosshair')
      return
    }

    this.aboutCenter = e.ctrlKey
    const factor = this.factorFromMouse(pos.x, pos.y)
    if (factor === null) return
    this.previewFactor(factor)
  }

  onMouseUp(_e: MouseEvent): void {
    if (this.phase !== 'drag' || !this.drag) return

    const [fx, fy, fz] = this.lastFactors
    const changed = Math.abs(fx - 1) > 1e-6 || Math.abs(fy - 1) > 1e-6 || Math.abs(fz - 1) > 1e-6
    if (this.modelSnapshot && changed) {
      this.scene.pushToHistory('Scale')
      const { grip, bounds, ids } = this.drag
      this.lastCommit = {
        ids,
        anchor: this.currentAnchor(grip, bounds),
        kind: grip.kind,
        axis: grip.axis,
        axisSize: grip.axis !== null ? bounds.size[grip.axis] : vec3Length(bounds.size),
        historyRevision: this.scene.historyRevision,
      }
    } else {
      this.restoreSnapshot()
    }

    this.endDrag()
  }

  onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Control' && this.phase === 'drag') {
      this.aboutCenter = true
      return
    }
    super.onKeyDown(e)
    if (e.key === 'Escape') this.lastCommit = null
    if (e.key === 'Escape' && this.phase === 'drag') {
      this.restoreSnapshot()
      this.endDrag()
    }
  }

  onKeyUp(e: KeyboardEvent): void {
    super.onKeyUp(e)
    if (e.key === 'Control' && this.phase === 'drag') {
      this.aboutCenter = false
    }
  }

  applyMeasurement(parsed: ParsedMeasurement): boolean {
    // Resolve target factors from the typed value.
    let factors: [number, number, number] | null = null

    const context = this.phase === 'drag' && this.drag
      ? { kind: this.drag.grip.kind, axis: this.drag.grip.axis, axisSize: this.dragAxisSize() }
      : this.lastCommit
        ? { kind: this.lastCommit.kind, axis: this.lastCommit.axis, axisSize: this.lastCommit.axisSize }
        : null

    if (parsed.kind === 'length' && !parsed.explicitUnit) {
      // Plain number = scale factor (uniform, or the dragged axis).
      const f = unitlessValue(parsed.value)
      if (Math.abs(f) < 1e-6) return false
      if (context && context.kind === 'face' && context.axis !== null) {
        factors = [1, 1, 1]
        factors[context.axis] = f
      } else {
        factors = [f, f, f]
      }
    } else if (parsed.kind === 'length' && parsed.explicitUnit) {
      // Typed absolute dimension sets the dragged axis' target size.
      if (!context || context.kind !== 'face' || context.axis === null || context.axisSize < 1e-9) return false
      const f = parsed.value / context.axisSize
      if (Math.abs(f) < 1e-9) return false
      factors = [1, 1, 1]
      factors[context.axis] = f
    } else if (parsed.kind === 'pair' && !parsed.explicitUnit) {
      // Two factors: red/green ground axes (x, z).
      factors = [unitlessValue(parsed.a), 1, unitlessValue(parsed.b)]
    } else if (parsed.kind === 'triple' && !parsed.explicitUnit) {
      factors = [unitlessValue(parsed.a), unitlessValue(parsed.b), unitlessValue(parsed.c)]
    }

    if (!factors || !factors.every(Number.isFinite)) return false
    const [fx, fy, fz] = factors
    if (Math.abs(fx) < 1e-9 || Math.abs(fy) < 1e-9 || Math.abs(fz) < 1e-9) return false

    // Mid-drag: commit at the exact typed factor(s)
    if (this.phase === 'drag' && this.drag && this.modelSnapshot) {
      const anchor = this.currentAnchor(this.drag.grip, this.drag.bounds)
      const ids = this.drag.ids
      this.previewFromSnapshot(m => scaleSelection(m, ids, anchor, fx, fy, fz))
      this.scene.pushToHistory('Scale')
      this.lastCommit = {
        ids,
        anchor,
        kind: this.drag.grip.kind,
        axis: this.drag.grip.axis,
        axisSize: this.dragAxisSize(),
        historyRevision: this.scene.historyRevision,
      }
      this.endDrag()
      useToolStore.getState().setMeasurement(this.formatFactors([fx, fy, fz]))
      return true
    }

    // Just committed: re-apply at the exact typed factor(s)
    if (this.lastCommit) {
      const { ids, anchor, historyRevision } = this.lastCommit
      const ok = this.reapplyLastCommit(historyRevision, 'Scale', base => scaleSelection(base, ids, anchor, fx, fy, fz))
      if (!ok) return false
      useToolStore.getState().setMeasurement(this.formatFactors([fx, fy, fz]))
      this.refreshGizmo()
      this.drawGizmo()
      return true
    }

    return false
  }

  // ─── Drag Math ──────────────────────────────────────────────────────────────

  /** Anchor point honoring the current Ctrl (about-center) state. */
  private currentAnchor(grip: Grip, bounds: BoundingBox): Vec3 {
    return this.aboutCenter ? bounds.center : grip.opposite
  }

  /** Original size of the drag along its direction (anchor → grip). */
  private dragAxisSize(): number {
    if (!this.drag) return 0
    const { grip, bounds } = this.drag
    return grip.axis !== null ? bounds.size[grip.axis] : vec3Length(bounds.size)
  }

  /**
   * Scale factor from the mouse: closest point on the anchor→grip line to
   * the pick ray, as a multiple of the original anchor→grip distance.
   * Negative when dragged through the anchor (mirror).
   */
  private factorFromMouse(x: number, y: number): number | null {
    if (!this.drag) return null
    const { grip, bounds, axisDir } = this.drag
    const anchor = this.currentAnchor(grip, bounds)
    const startLen = vec3Dot(vec3Sub(grip.pos, anchor), axisDir)
    if (Math.abs(startLen) < 1e-9) return null

    const { width, height } = this.ctx.getCanvasSize()
    const ray = this.getRay(x, y, width, height)

    // Ray-vs-line closest point (line = anchor + t * axisDir)
    const w0 = vec3Sub(anchor, ray.origin)
    const b = vec3Dot(axisDir, ray.direction)
    const d = vec3Dot(axisDir, w0)
    const e = vec3Dot(ray.direction, w0)
    const denom = 1 - b * b
    if (Math.abs(denom) < 1e-8) return null
    const t = (b * e - d) / denom

    return t / startLen
  }

  /** Preview the scale at the given factor along the grip's semantics. */
  private previewFactor(factor: number): void {
    if (!this.drag || !this.modelSnapshot) return
    const { grip, bounds, ids } = this.drag
    const anchor = this.currentAnchor(grip, bounds)

    let fx = 1, fy = 1, fz = 1
    if (grip.kind === 'corner') {
      fx = fy = fz = factor
    } else if (grip.axis !== null) {
      if (grip.axis === 0) fx = factor
      else if (grip.axis === 1) fy = factor
      else fz = factor
    }

    // Skip degenerate zero-scale previews (collapses geometry irrecoverably
    // within the drag) but keep tracking so passing through zero mirrors.
    if (Math.abs(factor) > 1e-4) {
      this.previewFromSnapshot(m => scaleSelection(m, ids, anchor, fx, fy, fz))
      this.lastFactors = [fx, fy, fz]
    }

    // Feedback: anchor point + guide line
    this.ctx.sceneSync.clearTemp()
    this.ctx.sceneSync.addTempPoint(anchor, 0xcc2200, this.worldPerPixel(anchor) * 4)
    this.ctx.sceneSync.addTempLine(anchor, vec3Add(anchor, vec3Scale(vec3Sub(grip.pos, anchor), factor)), 0x888888)

    useToolStore.getState().setMeasurement(this.formatFactors(this.lastFactors), true)
  }

  private formatFactors(f: [number, number, number]): string {
    const [fx, fy, fz] = f
    if (Math.abs(fx - fy) < 1e-9 && Math.abs(fy - fz) < 1e-9) return `×${fx.toFixed(3)}`
    const parts: string[] = []
    if (Math.abs(fx - 1) > 1e-9) parts.push(`x×${fx.toFixed(3)}`)
    if (Math.abs(fy - 1) > 1e-9) parts.push(`y×${fy.toFixed(3)}`)
    if (Math.abs(fz - 1) > 1e-9) parts.push(`z×${fz.toFixed(3)}`)
    return parts.length > 0 ? parts.join(', ') : '×1.000'
  }

  private endDrag(): void {
    this.phase = 'idle'
    this.drag = null
    this.lastFactors = [1, 1, 1]
    this.aboutCenter = false
    this.clearSnapshot()
    useToolStore.getState().setMeasurement('')
    useToolStore.getState().setStatusText(this.statusText)
    this.refreshGizmo()
    this.drawGizmo()
  }

  // ─── Gizmo ──────────────────────────────────────────────────────────────────

  /** Recompute selection bounds and grip positions. */
  private refreshGizmo(): void {
    const ids = this.scene.selection.ids
    this.bounds = ids.length > 0 ? getSelectionBounds(this.getEditModel(), ids) : null
    this.grips = this.bounds ? buildGrips(this.bounds) : []
  }

  /** Draw the bounding box + grips into the temp layer. */
  private drawGizmo(): void {
    this.ctx.sceneSync.clearTemp()
    if (!this.bounds) return
    this.ctx.sceneSync.addTempBox(this.bounds.min, this.bounds.max, 0x00aa00)
    const size = this.worldPerPixel(this.bounds.center)
    for (const grip of this.grips) {
      const hovered = grip === this.hoveredGrip
      this.ctx.sceneSync.addTempPoint(
        grip.pos,
        hovered ? 0xcc2200 : grip.kind === 'corner' ? 0x00aa00 : 0x1a73e8,
        size * (hovered ? 6 : 4.5),
      )
    }
  }

  /** Nearest grip within the pick radius (screen space). */
  private findGripAt(x: number, y: number): Grip | null {
    const { width, height } = this.ctx.getCanvasSize()
    let best: Grip | null = null
    let bestDist = GRIP_PICK_RADIUS
    for (const grip of this.grips) {
      const [sx, sy] = this.worldToScreen(grip.pos, width, height)
      const d = Math.sqrt((sx - x) ** 2 + (sy - y) ** 2)
      if (d < bestDist) {
        best = grip
        bestDist = d
      }
    }
    return best
  }
}

// ─── Grip Construction ─────────────────────────────────────────────────────────

/** 8 corner grips (uniform) + 6 face-center grips (1-axis). */
function buildGrips(bounds: BoundingBox): Grip[] {
  const { min, max, center, size } = bounds
  const grips: Grip[] = []

  // Corners — skip duplicates from degenerate (flat) axes.
  const seen = new Set<string>()
  for (const ix of [0, 1]) {
    for (const iy of [0, 1]) {
      for (const iz of [0, 1]) {
        const pos: Vec3 = [ix ? max[0] : min[0], iy ? max[1] : min[1], iz ? max[2] : min[2]]
        const opposite: Vec3 = [ix ? min[0] : max[0], iy ? min[1] : max[1], iz ? min[2] : max[2]]
        const key = pos.map(v => v.toFixed(6)).join(',')
        if (seen.has(key)) continue
        seen.add(key)
        grips.push({ pos, opposite, kind: 'corner', axis: null })
      }
    }
  }

  // Face centers — only for axes with real extent.
  for (const axis of [0, 1, 2] as const) {
    if (size[axis] < 1e-6) continue
    for (const side of [0, 1]) {
      const pos: Vec3 = [...center]
      const opposite: Vec3 = [...center]
      pos[axis] = side ? max[axis] : min[axis]
      opposite[axis] = side ? min[axis] : max[axis]
      grips.push({ pos, opposite, kind: 'face', axis })
    }
  }

  return grips
}
