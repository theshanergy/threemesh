/**
 * Type-safe global accessors for renderer and tool manager references.
 * These are set in the Viewport component after initialization.
 */

import type { ToolManager } from '@/tools/ToolManager'
import type { ViewportRenderer } from '@/renderer/ViewportRenderer'

// Use a typed global object to avoid window casting issues
const g = globalThis as typeof globalThis & {
  __toolManager?: ToolManager
  __viewportRenderer?: ViewportRenderer
}

export function getToolManager(): ToolManager | undefined {
  return g.__toolManager
}

export function setToolManager(tm: ToolManager): void {
  g.__toolManager = tm
}

export function getViewportRenderer(): ViewportRenderer | undefined {
  return g.__viewportRenderer
}

export function setViewportRenderer(vr: ViewportRenderer): void {
  g.__viewportRenderer = vr
}

/** Only the viewport that installed these handles may remove them. */
export function releaseViewport(tm: ToolManager, vr: ViewportRenderer): void {
  if (g.__toolManager === tm) delete g.__toolManager
  if (g.__viewportRenderer === vr) delete g.__viewportRenderer
}
