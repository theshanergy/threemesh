/**
 * Shared helpers for the camera navigation tools (P2.8 / P2.9).
 */

import { useUIStore } from '@/store/uiStore'

/** SketchUp default eye height: 66" (5'6") above the clicked point. */
export const EYE_HEIGHT = 66

/** Max look-around pitch — clamped just shy of straight up/down. */
export const MAX_PITCH = (89 * Math.PI) / 180

/**
 * Walk / Look Around / Position Camera are first-person tools — they force
 * the camera back to perspective projection (SketchUp does the same). Also
 * clears any locked axis-aligned named view; the Viewport cameraMode effect
 * unlocks orbit via ViewportRenderer.setCameraMode.
 */
export function forcePerspective(): void {
	const ui = useUIStore.getState()
	if (ui.cameraMode === 'orthographic') ui.setView('Isometric', 'perspective', false)
}
