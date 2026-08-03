/**
 * ToolManager — registers all tools and routes events to the active tool.
 * Also handles camera navigation (middle mouse / shift+drag) for all tools.
 */

import type { ToolId } from '@/types'
import type { ToolContext } from './BaseTool'
import { BaseTool } from './BaseTool'
import { useSceneStore } from '@/store/sceneStore'
import { SelectTool } from './SelectTool'
import { EraseTool } from './EraseTool'
import { LineTool } from './LineTool'
import { RectangleTool } from './RectangleTool'
import { CircleTool } from './CircleTool'
import { ArcTool } from './ArcTool'
import { PolygonTool } from './PolygonTool'
import { PushPullTool } from './PushPullTool'
import { MoveTool } from './MoveTool'
import { RotateTool } from './RotateTool'
import { ScaleTool } from './ScaleTool'
import { PaintTool } from './PaintTool'
import { TapeMeasureTool } from './TapeMeasureTool'
import { OrbitTool } from './OrbitTool'
import { OffsetTool } from './OffsetTool'
import { useToolStore } from '@/store/toolStore'
import { useUIStore } from '@/store/uiStore'
import { getViewportRenderer } from '@/utils/globals'

export class ToolManager {
  private tools = new Map<ToolId, BaseTool>()
  private activeTool: BaseTool | null = null
  private ctx: ToolContext | null = null

  // Camera navigation state (works in all tools)
  private isNavigating = false
  private navMode: 'orbit' | 'pan' = 'orbit'
  private lastNavX = 0
  private lastNavY = 0

  constructor() {
    this.registerTools()
  }

  private registerTools(): void {
    const toolList: BaseTool[] = [
      new SelectTool(),
      new EraseTool(),
      new LineTool(),
      new RectangleTool(),
      new CircleTool(),
      new ArcTool(),
      new PolygonTool(),
      new PushPullTool(),
      new MoveTool(),
      new RotateTool(),
      new ScaleTool(),
      new PaintTool(),
      new TapeMeasureTool(),
      new OrbitTool(),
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

  handleMouseDown(e: MouseEvent): void {
    if (!this.ctx) return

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

    this.activeTool?.onMouseDown(e)
  }

  handleMouseMove(e: MouseEvent): void {
    if (!this.ctx) return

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

  handleMouseUp(e: MouseEvent): void {
    if (!this.ctx) return

    if (this.isNavigating) {
      this.isNavigating = false
      return
    }

    this.activeTool?.onMouseUp(e)
  }

  handleDblClick(e: MouseEvent): void {
    this.activeTool?.onMouseDblClick(e)
  }

  handleKeyDown(e: KeyboardEvent): void {
    if (!this.ctx) return

    // Global keyboard shortcuts
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      if (e.shiftKey) {
        useSceneStore.getState().redo()
      } else {
        useSceneStore.getState().undo()
      }
      return
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'y') {
      e.preventDefault()
      useSceneStore.getState().redo()
      return
    }

    // Tool shortcuts (matching SketchUp Web)
    switch (e.key.toLowerCase()) {
      case ' ':
        e.preventDefault()
        this.setActiveTool('select')
        return
      case 'e':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('eraser')
        return
      case 'l':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('line')
        return
      case 'r':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('rectangle')
        return
      case 'c':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('circle')
        return
      case 'a':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('arc')
        return
      case 'p':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('pushpull')
        return
      case 'm':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('move')
        return
      case 'q':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('rotate')
        return
      case 's':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('scale')
        return
      case 'b':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('paint')
        return
      case 'f':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('offset')
        return
      case 't':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('tapemeasure')
        return
      case 'o':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('orbit')
        return
      case 'h':
        if (!e.ctrlKey && !e.metaKey) this.setActiveTool('orbit') // Pan — mapped to orbit, pan via shift+middle
        return
      case 'k':
        if (!e.ctrlKey && !e.metaKey) {
          const { cameraMode, currentView, setCameraMode, setView } = useUIStore.getState()
          const next = cameraMode === 'perspective' ? 'orthographic' : 'perspective'
          setCameraMode(next)
          // Switching to perspective while a named view is active clears it
          if (next === 'perspective' && currentView !== 'Isometric') setView('Isometric', 'perspective', false)
        }
        return
      case 'z':
        if (!e.ctrlKey && !e.metaKey && e.shiftKey && this.ctx) {
          // Shift+Z = Zoom Extents
          this.ctx.cameraController.zoomExtents(null)
        }
        return
    }

    // Numpad view shortcuts (use e.code to detect numpad regardless of numlock)
    if (!e.ctrlKey && !e.metaKey && this.ctx) {
      const vr = getViewportRenderer()
      const VIEW_MAP: Record<string, { key: Parameters<NonNullable<typeof vr>['setView']>[0]; label: string }> = {
        Numpad1: { key: 'front',     label: 'Front' },
        Numpad2: { key: 'back',      label: 'Back' },
        Numpad3: { key: 'right',     label: 'Right' },
        Numpad4: { key: 'left',      label: 'Left' },
        Numpad5: { key: 'top',       label: 'Top' },
        Numpad6: { key: 'bottom',    label: 'Bottom' },
        Numpad7: { key: 'isometric', label: 'Isometric' },
      }
      const entry = VIEW_MAP[e.code]
      if (entry && vr) {
        const locked = entry.key !== 'isometric'
        vr.setView(entry.key)
        useUIStore.getState().setView(entry.label, locked ? 'orthographic' : 'perspective', locked)
        return
      }
    }

    this.activeTool?.onKeyDown(e)
  }

  handleKeyUp(e: KeyboardEvent): void {
    this.activeTool?.onKeyUp(e)
  }

  dispose(): void {
    this.activeTool?.deactivate()
    this.activeTool = null
  }
}
