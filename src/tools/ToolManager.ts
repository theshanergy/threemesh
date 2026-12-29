/**
 * ToolManager — registers all tools and routes events to the active tool.
 * Also handles camera navigation (middle mouse / shift+drag) for all tools.
 *
 * P4.3: the public event API takes POINTER events (PointerEvent extends
 * MouseEvent, so tool onMouseDown/Move/Up signatures are unchanged — tools
 * only read clientX/clientY/button/buttons/modifiers, all compatible).
 * Synthetic test harnesses must dispatch PointerEvents ('pointerdown' etc.);
 * MouseEvent('mousedown') no longer reaches the viewport handlers.
 *
 * Touch input mapping (P4.3):
 * - ONE finger drives the active tool as the left button. The pointerdown is
 *   DEFERRED: forwarded only once the finger moves past TOUCH_SLOP (drag) or
 *   lifts (tap = down+up at once), so a near-simultaneous second finger can
 *   start two-finger navigation without the tool ever seeing a stray click.
 * - LONG-PRESS (500ms, movement < TOUCH_SLOP) opens the context menu via the
 *   onLongPress hook (SketchUp Web touch convention).
 * - TWO fingers = pan (midpoint translation) + pinch zoom (distance ratio),
 *   applied simultaneously via CameraController.touchPinchPan. ANNOTATED
 *   DECISION: SketchUp Web maps two-finger drag to orbit — here orbiting is
 *   the one-finger Orbit tool; see touchPinchPan for the switch spot.
 * - A second finger landing AFTER a tool drag started is IGNORED (annotated
 *   decision: no cancel-into-navigation mid-draw), as are third+ fingers.
 */

import type { ToolId } from '@/types'
import type { ToolContext } from './BaseTool'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { SelectTool } from './SelectTool'
import { EraseTool } from './EraseTool'
import { LineTool } from './LineTool'
import { FreehandTool } from './FreehandTool'
import { RectangleTool } from './RectangleTool'
import { RotatedRectangleTool } from './RotatedRectangleTool'
import { CircleTool } from './CircleTool'
import { ArcTool } from './ArcTool'
import { CenterArcTool, PieTool } from './CenterArcTool'
import { PolygonTool } from './PolygonTool'
import { PushPullTool } from './PushPullTool'
import { FollowMeTool } from './FollowMeTool'
import { MoveTool } from './MoveTool'
import { RotateTool } from './RotateTool'
import { ScaleTool } from './ScaleTool'
import { PaintTool } from './PaintTool'
import { TapeMeasureTool } from './TapeMeasureTool'
import { ProtractorTool } from './ProtractorTool'
import { AxesTool } from './AxesTool'
import { DimensionTool } from './DimensionTool'
import { TextTool } from './TextTool'
import { ThreeDTextTool } from './ThreeDTextTool'
import { SectionPlaneTool } from './SectionPlaneTool'
import { OrbitTool } from './OrbitTool'
import { PanTool } from './PanTool'
import { ZoomWindowTool } from './ZoomWindowTool'
import { WalkTool } from './WalkTool'
import { LookAroundTool } from './LookAroundTool'
import { PositionCameraTool } from './PositionCameraTool'
import { OffsetTool } from './OffsetTool'
import { useToolStore } from '@/store/toolStore'
import { useUIStore } from '@/store/uiStore'
import { getViewportRenderer } from '@/utils/globals'
import { parseMeasurement } from '@/utils/measurement'
import { getFocusModel } from '@/core/EditContext'
import { collectSelectableIds } from '@/core/InferenceEngine'
import { copySelectionToClipboard, cutSelection, pasteClipboard } from '@/core/Clipboard'
import { saveModel } from '@/core/fileIO'
import { TOOL_SHORTCUT_MAP, NUMPAD_VIEWS } from './shortcuts'

export class ToolManager {
  private tools = new Map<ToolId, BaseTool>()
  private activeTool: BaseTool | null = null
  private ctx: ToolContext | null = null

  // Camera navigation state (works in all tools)
  private isNavigating = false
  private navMode: 'orbit' | 'pan' = 'orbit'
  private lastNavX = 0
  private lastNavY = 0

  /** Mouse/pen pointer whose click was consumed to leave an edit context. */
  private editExitPointerId: number | null = null

  // ── Touch state (P4.3) ──────────────────────────────────────────────────
  /** Latest client coords of every active touch pointer. */
  private touchPoints = new Map<number, { x: number; y: number }>()
  /** The first finger down — the one that may drive the active tool. */
  private primaryTouch: {
    pointerId: number
    downEvent: PointerEvent
    startX: number
    startY: number
    /** pending = down not yet forwarded; tool = tool drag active; consumed = long-press/nav ate it. */
    phase: 'pending' | 'tool' | 'consumed'
    longPressTimer: number | null
  } | null = null
  /** Two-finger pan/pinch gesture state (client coords). */
  private touchNav: { idA: number; idB: number; lastMidX: number; lastMidY: number; lastDist: number } | null = null
  /** Set by the Viewport — opens the context menu at client coords on long-press. */
  onLongPress: ((clientX: number, clientY: number) => void) | null = null

  private static readonly TOUCH_SLOP = 8 // px of movement before a touch becomes a tool drag
  private static readonly LONG_PRESS_MS = 500

  constructor() {
    this.registerTools()
  }

  private registerTools(): void {
    const toolList: BaseTool[] = [
      new SelectTool(),
      new EraseTool(),
      new LineTool(),
      new FreehandTool(),
      new RectangleTool(),
      new RotatedRectangleTool(),
      new CircleTool(),
      new ArcTool(),
      new CenterArcTool(),
      new PieTool(),
      new PolygonTool(),
      new PushPullTool(),
      new FollowMeTool(),
      new MoveTool(),
      new RotateTool(),
      new ScaleTool(),
      new PaintTool(),
      new TapeMeasureTool(),
      new ProtractorTool(),
      new AxesTool(),
      new DimensionTool(),
      new TextTool(),
      new ThreeDTextTool(),
      new SectionPlaneTool(),
      new OrbitTool(),
      new PanTool(),
      new ZoomWindowTool(),
      new WalkTool(),
      new LookAroundTool(),
      new PositionCameraTool(),
      new OffsetTool(),
    ]
    for (const tool of toolList) {
      this.tools.set(tool.id, tool)
    }
  }

  setContext(ctx: ToolContext): void {
    this.ctx = ctx
    this.setActiveTool('select')
  }

  setActiveTool(id: ToolId): void {
    if (!this.ctx) return

    const tool = this.tools.get(id)
    if (!tool) return

    if (this.activeTool) {
      this.activeTool.deactivate()
    }

    this.activeTool = tool
    this.activeTool.activate(this.ctx)
    useToolStore.getState().setActiveTool(id)
  }

  getActiveTool(): BaseTool | null {
    return this.activeTool
  }

  getTool(id: ToolId): BaseTool | undefined {
    return this.tools.get(id)
  }

  getPaintTool(): PaintTool | undefined {
    return this.tools.get('paint') as PaintTool
  }

  // ─── Event Routing ─────────────────────────────────────────────────────────

  handlePointerDown(e: PointerEvent): void {
    if (!this.ctx) return
    if (e.pointerType === 'touch') {
      this.handleTouchDown(e)
      return
    }

    // Mouse (and pen, which reports button 0 like a mouse) — behavior
    // identical to the pre-P4.3 mouse path.

    // Middle mouse + Shift = pan
    if (e.button === 1 && e.shiftKey) {
      this.isNavigating = true
      this.navMode = 'pan'
      this.lastNavX = e.clientX
      this.lastNavY = e.clientY
      e.preventDefault()
      return
    }

    // Middle mouse = orbit (skipped when orbit is locked for axis-aligned views)
    if (e.button === 1) {
      const locked = this.ctx?.cameraController.isLocked ?? false
      this.isNavigating = true
      this.navMode = locked ? 'pan' : 'orbit'
      this.lastNavX = e.clientX
      this.lastNavY = e.clientY
      // Starting a free orbit means the camera is leaving any named view position
      if (!locked) {
        const { currentView } = useUIStore.getState()
        if (currentView !== 'Isometric') useUIStore.getState().setView('Isometric', 'perspective', false)
      }
      e.preventDefault()
      return
    }

    // Right mouse is reserved for context menu — do nothing here
    if (e.button === 2) {
      return
    }

    if (e.button === 0 && this.closeEditContextIfOutside(e.clientX, e.clientY)) {
      this.editExitPointerId = e.pointerId
      e.preventDefault()
      return
    }

    this.activeTool?.onMouseDown(e)
  }

  handlePointerMove(e: PointerEvent): void {
    if (!this.ctx) return
    if (e.pointerType === 'touch') {
      this.handleTouchMove(e)
      return
    }

    if (this.editExitPointerId === e.pointerId) return

    if (this.isNavigating) {
      const dx = e.clientX - this.lastNavX
      const dy = e.clientY - this.lastNavY
      this.lastNavX = e.clientX
      this.lastNavY = e.clientY

      if (this.navMode === 'orbit') {
        this.ctx.cameraController.orbit(dx, dy)
      } else {
        this.ctx.cameraController.pan(dx, dy)
      }
      return
    }

    this.activeTool?.onMouseMove(e)
  }

  handlePointerUp(e: PointerEvent): void {
    if (!this.ctx) return
    if (e.pointerType === 'touch') {
      this.handleTouchUp(e, false)
      return
    }

    if (this.editExitPointerId === e.pointerId) {
      this.editExitPointerId = null
      return
    }

    if (this.isNavigating) {
      this.isNavigating = false
      return
    }

    this.activeTool?.onMouseUp(e)
  }

  handlePointerCancel(e: PointerEvent): void {
    if (!this.ctx) return
    if (e.pointerType === 'touch') {
      this.handleTouchUp(e, true)
      return
    }
    if (this.editExitPointerId === e.pointerId) {
      this.editExitPointerId = null
      return
    }
    if (this.isNavigating) this.isNavigating = false
  }

  handleDblClick(e: MouseEvent): void {
    this.activeTool?.onMouseDblClick(e)
  }

  // ─── Touch Routing (P4.3) ──────────────────────────────────────────────────

  private handleTouchDown(e: PointerEvent): void {
    this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (this.touchPoints.size === 1) {
      this.clearLongPress()
      this.primaryTouch = {
        pointerId: e.pointerId,
        downEvent: e,
        startX: e.clientX,
        startY: e.clientY,
        phase: 'pending',
        longPressTimer: window.setTimeout(() => this.fireLongPress(), ToolManager.LONG_PRESS_MS),
      }
      return
    }

    if (this.touchPoints.size === 2 && this.primaryTouch && !this.touchNav) {
      if (this.primaryTouch.phase === 'tool') {
        // ANNOTATED DECISION: a second finger during an active tool drag is
        // ignored — the draw continues under the first finger, no nav jump.
        return
      }
      // The first finger never reached the tool — consume it and start
      // two-finger navigation (pan + pinch zoom).
      this.clearLongPress()
      this.primaryTouch.phase = 'consumed'
      const a = this.touchPoints.get(this.primaryTouch.pointerId)!
      this.touchNav = {
        idA: this.primaryTouch.pointerId,
        idB: e.pointerId,
        lastMidX: (a.x + e.clientX) / 2,
        lastMidY: (a.y + e.clientY) / 2,
        lastDist: Math.hypot(e.clientX - a.x, e.clientY - a.y),
      }
      return
    }
    // Third+ fingers (or touches after nav ended with one finger still down)
    // are tracked for bookkeeping but drive nothing.
  }

  private handleTouchMove(e: PointerEvent): void {
    const pt = this.touchPoints.get(e.pointerId)
    if (!pt) return
    pt.x = e.clientX
    pt.y = e.clientY

    const nav = this.touchNav
    if (nav && (e.pointerId === nav.idA || e.pointerId === nav.idB)) {
      const a = this.touchPoints.get(nav.idA)
      const b = this.touchPoints.get(nav.idB)
      if (!a || !b || !this.ctx) return
      const midX = (a.x + b.x) / 2
      const midY = (a.y + b.y) / 2
      const dist = Math.hypot(b.x - a.x, b.y - a.y)
      this.ctx.cameraController.touchPinchPan(nav.lastMidX, nav.lastMidY, nav.lastDist, midX, midY, dist)
      nav.lastMidX = midX
      nav.lastMidY = midY
      nav.lastDist = dist
      return
    }

    const p = this.primaryTouch
    if (!p || e.pointerId !== p.pointerId) return

    if (p.phase === 'pending') {
      const moved = Math.hypot(e.clientX - p.startX, e.clientY - p.startY)
      if (moved >= ToolManager.TOUCH_SLOP) {
        // The finger committed to a drag — forward the deferred down at its
        // ORIGINAL coordinates, then this move.
        this.clearLongPress()
        p.phase = 'tool'
        this.activeTool?.onMouseDown(p.downEvent)
        this.activeTool?.onMouseMove(e)
      }
      return
    }
    if (p.phase === 'tool') this.activeTool?.onMouseMove(e)
  }

  private handleTouchUp(e: PointerEvent, cancelled: boolean): void {
    if (!this.touchPoints.delete(e.pointerId)) return

    const p = this.primaryTouch
    const isPrimary = p !== null && e.pointerId === p.pointerId
    if (isPrimary) {
      this.clearLongPress()
      this.primaryTouch = null
    }

    if (this.touchNav && (e.pointerId === this.touchNav.idA || e.pointerId === this.touchNav.idB)) {
      // End two-finger nav; the remaining finger stays inert until lifted.
      this.touchNav = null
      return
    }

    if (!isPrimary || !p) return
    if (p.phase === 'pending' && !cancelled) {
      // Tap: forward the deferred down, then the up — click semantics.
      if (this.closeEditContextIfOutside(e.clientX, e.clientY)) return
      this.activeTool?.onMouseDown(p.downEvent)
      this.activeTool?.onMouseUp(e)
    } else if (p.phase === 'tool') {
      // pointercancel carries button -1 — synthesize a left-button up so
      // tools' `button !== 0` guards accept it and the drag commits/ends.
      this.activeTool?.onMouseUp(cancelled ? this.synthesizeTouchUp(e) : e)
    }
  }

  private synthesizeTouchUp(e: PointerEvent): PointerEvent {
    return new PointerEvent('pointerup', {
      button: 0,
      buttons: 0,
      clientX: e.clientX,
      clientY: e.clientY,
      pointerId: e.pointerId,
      pointerType: 'touch',
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    })
  }

  private fireLongPress(): void {
    const p = this.primaryTouch
    if (!p || p.phase !== 'pending') return
    p.longPressTimer = null
    // The finger is still (< TOUCH_SLOP for LONG_PRESS_MS) — context menu.
    // The tool never sees this touch.
    p.phase = 'consumed'
    const pt = this.touchPoints.get(p.pointerId)
    this.onLongPress?.(pt?.x ?? p.startX, pt?.y ?? p.startY)
  }

  private clearLongPress(): void {
    if (this.primaryTouch?.longPressTimer != null) {
      window.clearTimeout(this.primaryTouch.longPressTimer)
      this.primaryTouch.longPressTimer = null
    }
  }

  /**
   * Close one edit-context level when a click lands beyond the projected
   * padded enclosure. Reinitializing the active tool around the context
   * change safely cancels any unfinished line/shape/transform operation and
   * rebuilds context-sensitive gizmos against the parent selection.
   */
  private closeEditContextIfOutside(clientX: number, clientY: number): boolean {
    if (!this.ctx) return false
    const scene = useSceneStore.getState()
    if (scene.editingPath.length === 0) return false
    const rect = this.ctx.canvas.getBoundingClientRect()
    if (this.ctx.isPointInsideEditBoundary(clientX - rect.left, clientY - rect.top)) return false

    this.activeTool?.deactivate()
    scene.closeEditContext()
    this.activeTool?.activate(this.ctx)
    return true
  }

  handleKeyDown(e: KeyboardEvent): void {
    if (!this.ctx) return

    // Bare modifier presses route to the active tool (Ctrl toggles copy in
    // Move/Rotate, Shift snaps angles) — they must not be swallowed by the
    // chord handling below.
    if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta') {
      this.activeTool?.onKeyDown(e)
      return
    }

    // Ctrl/Cmd chords — handled explicitly, never treated as tool shortcuts
    if (e.ctrlKey || e.metaKey) {
      switch (e.key.toLowerCase()) {
        case 'z':
          e.preventDefault()
          if (e.shiftKey) {
            useSceneStore.getState().redo()
          } else {
            useSceneStore.getState().undo()
          }
          return
        case 'y':
          e.preventDefault()
          useSceneStore.getState().redo()
          return
        case 'a': {
          e.preventDefault()
          // Select All applies to the open edit context (root when none) and
          // skips hidden / invisible-layer / locked-tag entities (P3.4).
          const s = useSceneStore.getState()
          const model = getFocusModel(s.model, s.editingPath)
          s.setSelection(collectSelectableIds(model))
          return
        }
        // ── Internal clipboard (P3.3) ──
        case 'c':
          e.preventDefault()
          copySelectionToClipboard()
          return
        case 'x':
          e.preventDefault()
          cutSelection()
          return
        case 'v':
          e.preventDefault()
          // Ctrl+Shift+V = Paste In Place (exact original coordinates).
          pasteClipboard({ inPlace: e.shiftKey })
          return
        case 's':
          // Ctrl+S saves the model (and suppresses the browser save dialog)
          e.preventDefault()
          saveModel()
          return
      }
      // Unrecognized chords are left to the browser, not routed to tools
      return
    }

    // ── VCB (measurements) buffer ──────────────────────────────────────────
    // Keyboard routing for numpad camera views and VCB measurements.
    const toolStore = useToolStore.getState()
    const buffer = toolStore.measurementBuffer
    const vr = getViewportRenderer()
    const numpadView = NUMPAD_VIEWS.find(v => v.code === e.code)
    // When no value is applicable, numpad 1–7 are camera shortcuts. During
    // measurement entry the same physical keys are digits instead.
    if (numpadView && vr && !toolStore.measurementEditable && buffer.length === 0) {
      const locked = numpadView.view !== 'isometric'
      vr.setView(numpadView.view)
      useUIStore.getState().setView(numpadView.label, locked ? 'orthographic' : 'perspective', locked)
      return
    }

    // Normalize numpad digits even with Num Lock off, where KeyboardEvent.key
    // may otherwise be "End", "ArrowDown", etc.
    const numpadDigit = /^Numpad([0-9])$/.exec(e.code)?.[1]
    const measurementKey = numpadDigit ?? (e.code === 'NumpadDecimal' ? '.' : e.key)

    // SketchUp behavior: type anywhere, no click needed. While a measurement
    // buffer is active ALL printable characters go to it (so unit letters,
    // quotes, fractions, pairs all work and tool shortcuts don't fire).
    if (buffer.length > 0) {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.applyMeasurementBuffer()
        return
      }
      if (e.key === 'Escape') {
        // First Escape clears the buffer only; a second one reaches the tool
        toolStore.setMeasurementBuffer('')
        return
      }
      if (e.key === 'Backspace') {
        e.preventDefault()
        toolStore.setMeasurementBuffer(buffer.slice(0, -1))
        return
      }
      if (measurementKey.length === 1 && !e.altKey) {
        e.preventDefault()
        toolStore.setMeasurementBuffer(buffer + measurementKey)
        return
      }
      // Non-printable keys (arrows, etc.) fall through to normal handling
    } else if (!e.altKey && /^[0-9.\-]$/.test(measurementKey) &&
      (toolStore.measurementEditable || this.activeTool?.canReapplyMeasurement())) {
      // Empty buffer: only measurement-starter characters begin VCB entry —
      // while drawing or correcting the most recent operation. Letters remain
      // tool shortcuts ('m' = Move tool; '3m' = 3 meters).
      e.preventDefault()
      toolStore.setMeasurementBuffer(measurementKey)
      return
    }

    // Delete/Backspace — delete the current selection regardless of active tool
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const store = useSceneStore.getState()
      if (store.selection.ids.length > 0) {
        store.removeEntitiesAction(store.selection.ids)
        store.clearSelection()
        store.pushToHistory('Delete')
      }
      return
    }

    // Tool shortcuts — dispatched from the shared source-of-truth map
    // (tools/shortcuts.ts) so the Keyboard Shortcuts dialog can't drift.
    const shortcutTool = TOOL_SHORTCUT_MAP[e.key.toLowerCase()]
    if (shortcutTool) {
      if (e.key === ' ') e.preventDefault() // space would scroll the page
      this.setActiveTool(shortcutTool)
      return
    }

    // Non-tool command keys (display rows live in shortcuts.ts).
    switch (e.key.toLowerCase()) {
      case 'g': {
        // Make Group from the current selection (SketchUp G shortcut)
        const store = useSceneStore.getState()
        if (store.selection.ids.length > 0) {
          const instanceId = store.makeGroupAction()
          if (instanceId) store.pushToHistory('Make Group')
        }
        return
      }
      case 'k': {
        const { cameraMode, currentView, setCameraMode, setView } = useUIStore.getState()
        const next = cameraMode === 'perspective' ? 'orthographic' : 'perspective'
        setCameraMode(next)
        // Switching to perspective while a named view is active clears it
        if (next === 'perspective' && currentView !== 'Isometric') setView('Isometric', 'perspective', false)
        return
      }
      case 'z':
        if (e.shiftKey) {
          // Shift+Z = Zoom Extents
          this.ctx.cameraController.zoomExtents(null)
          return
        }
        // Plain Z falls through to the active tool (blue axis lock)
        break
    }

    this.activeTool?.onKeyDown(e)
  }

  handleKeyUp(e: KeyboardEvent): void {
    this.activeTool?.onKeyUp(e)
  }

  /**
   * Parse the VCB buffer and dispatch it to the active tool. On success the
   * buffer is cleared (the tool updates the measurement display); on invalid
   * or inapplicable input the field flashes and keeps the text for editing.
   */
  applyMeasurementBuffer(): void {
    const toolStore = useToolStore.getState()
    const raw = toolStore.measurementBuffer
    if (raw.trim().length === 0) return
    const parsed = parseMeasurement(raw)
    const applied = parsed !== null && (this.activeTool?.applyMeasurement(parsed) ?? false)
    if (applied) {
      toolStore.setMeasurementBuffer('')
    } else {
      toolStore.flashMeasurement()
    }
  }

  private clearGesture(): void {
    this.isNavigating = false
    this.ctx?.cameraController?.stopNavigation()
    this.clearLongPress()
    this.touchPoints.clear()
    this.primaryTouch = null
    this.touchNav = null
    this.editExitPointerId = null
  }

  /** Release drag snapshots before unrelated view changes. A new document
   * must also forget inactive tools' cached hits, anchors and material IDs. */
  resetInteraction(newDocument = false): void {
    this.clearGesture()
    if (newDocument) this.registerTools()
    this.setActiveTool(newDocument ? 'select' : this.activeTool?.id ?? 'select')
  }

  dispose(): void {
    this.clearGesture()
    this.onLongPress = null
    this.activeTool?.deactivate()
    this.activeTool = null
  }
}
