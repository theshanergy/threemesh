/**
 * shortcuts — the ONE source of truth for keyboard bindings (P3.10).
 *
 * ToolManager dispatches tool-activation keys from TOOL_SHORTCUT_MAP and the
 * numpad view keys from NUMPAD_VIEWS below; the Keyboard Shortcuts dialog
 * (Window → Keyboard Shortcuts) renders SHORTCUT_SECTIONS, which is BUILT
 * from the same tables — so the reference can't drift from the real
 * bindings. Command/chord entries (Ctrl+Z, G, K, Shift+Z, …) are dispatched
 * by hand in ToolManager for flow-control reasons but their display rows
 * live here in COMMAND_SHORTCUTS next to everything else.
 */

import type { ToolId } from '@/types'

// ─── Tool activation keys (ToolManager dispatches from this map) ────────────

export interface ToolShortcut {
	/** Lowercased KeyboardEvent.key. */
	key: string
	toolId: ToolId
	/** Display label for the key. */
	keyLabel: string
	/** Human tool name shown in the reference dialog. */
	name: string
}

export const TOOL_SHORTCUTS: readonly ToolShortcut[] = [
	{ key: ' ', toolId: 'select', keyLabel: 'Space', name: 'Select' },
	{ key: 'e', toolId: 'eraser', keyLabel: 'E', name: 'Eraser' },
	{ key: 'l', toolId: 'line', keyLabel: 'L', name: 'Line' },
	{ key: 'r', toolId: 'rectangle', keyLabel: 'R', name: 'Rectangle' },
	{ key: 'c', toolId: 'circle', keyLabel: 'C', name: 'Circle' },
	{ key: 'a', toolId: 'arc', keyLabel: 'A', name: '2 Point Arc' },
	{ key: 'p', toolId: 'pushpull', keyLabel: 'P', name: 'Push/Pull' },
	{ key: 'm', toolId: 'move', keyLabel: 'M', name: 'Move' },
	{ key: 'q', toolId: 'rotate', keyLabel: 'Q', name: 'Rotate' },
	{ key: 's', toolId: 'scale', keyLabel: 'S', name: 'Scale' },
	{ key: 'b', toolId: 'paint', keyLabel: 'B', name: 'Paint Bucket' },
	{ key: 'f', toolId: 'offset', keyLabel: 'F', name: 'Offset' },
	{ key: 't', toolId: 'tapemeasure', keyLabel: 'T', name: 'Tape Measure' },
	{ key: 'o', toolId: 'orbit', keyLabel: 'O', name: 'Orbit' },
	{ key: 'h', toolId: 'pan', keyLabel: 'H', name: 'Pan' },
]

/** key (lowercased) → tool id, used by ToolManager.handleKeyDown. */
export const TOOL_SHORTCUT_MAP: Readonly<Record<string, ToolId>> = Object.fromEntries(
	TOOL_SHORTCUTS.map((s) => [s.key, s.toolId]),
)

// ─── Numpad standard views (ToolManager dispatches from this map) ───────────

export interface NumpadView {
	/** KeyboardEvent.code. */
	code: string
	view: 'top' | 'front' | 'right' | 'back' | 'left' | 'bottom' | 'isometric'
	label: string
	keyLabel: string
}

export const NUMPAD_VIEWS: readonly NumpadView[] = [
	{ code: 'Numpad1', view: 'top', label: 'Top', keyLabel: 'Num 1' },
	{ code: 'Numpad2', view: 'front', label: 'Front', keyLabel: 'Num 2' },
	{ code: 'Numpad3', view: 'right', label: 'Right', keyLabel: 'Num 3' },
	{ code: 'Numpad4', view: 'back', label: 'Back', keyLabel: 'Num 4' },
	{ code: 'Numpad5', view: 'left', label: 'Left', keyLabel: 'Num 5' },
	{ code: 'Numpad6', view: 'bottom', label: 'Bottom', keyLabel: 'Num 6' },
	{ code: 'Numpad7', view: 'isometric', label: 'Isometric', keyLabel: 'Num 7' },
]

// ─── Command / modifier shortcuts (dispatched by hand in ToolManager) ────────

export interface CommandShortcut {
	keyLabel: string
	name: string
}

export const COMMAND_SHORTCUTS: readonly CommandShortcut[] = [
	{ keyLabel: 'Ctrl+Z', name: 'Undo' },
	{ keyLabel: 'Ctrl+Shift+Z / Ctrl+Y', name: 'Redo' },
	{ keyLabel: 'Ctrl+A', name: 'Select All' },
	{ keyLabel: 'Ctrl+C', name: 'Copy' },
	{ keyLabel: 'Ctrl+X', name: 'Cut' },
	{ keyLabel: 'Ctrl+V', name: 'Paste' },
	{ keyLabel: 'Ctrl+Shift+V', name: 'Paste In Place' },
	{ keyLabel: 'Ctrl+S', name: 'Save' },
	{ keyLabel: 'G', name: 'Make Group' },
	{ keyLabel: 'K', name: 'Toggle Perspective / Orthographic' },
	{ keyLabel: 'Shift+Z', name: 'Zoom Extents' },
	{ keyLabel: 'Delete / Backspace', name: 'Delete selection' },
	{ keyLabel: 'Escape', name: 'Cancel operation / close group' },
]

export const MODIFIER_SHORTCUTS: readonly CommandShortcut[] = [
	{ keyLabel: 'X / Y / Z', name: 'Lock red / green / blue axis' },
	{ keyLabel: 'Arrow → / ← / ↑', name: 'Lock red / green / blue axis' },
	{ keyLabel: 'Arrow ↓', name: 'Lock parallel/perpendicular reference' },
	{ keyLabel: 'Shift (hold)', name: 'Lock the current inference' },
	{ keyLabel: 'Ctrl (Move/Rotate)', name: 'Toggle copy' },
	{ keyLabel: 'Ctrl (Scale)', name: 'Scale about center' },
	{ keyLabel: 'Middle mouse drag', name: 'Orbit' },
	{ keyLabel: 'Shift + middle drag', name: 'Pan' },
	{ keyLabel: 'Type numbers + Enter', name: 'Exact measurement (VCB)' },
]

// ─── Reference dialog sections (derived — cannot drift) ─────────────────────

export interface ShortcutSection {
	title: string
	rows: Array<{ keyLabel: string; name: string }>
}

export function buildShortcutSections(): ShortcutSection[] {
	return [
		{
			title: 'Tools',
			rows: TOOL_SHORTCUTS.map((s) => ({ keyLabel: s.keyLabel, name: s.name })),
		},
		{
			title: 'Commands',
			rows: COMMAND_SHORTCUTS.map((s) => ({ keyLabel: s.keyLabel, name: s.name })),
		},
		{
			title: 'Camera Views',
			rows: NUMPAD_VIEWS.map((v) => ({ keyLabel: v.keyLabel, name: `${v.label} view` })),
		},
		{
			title: 'Modifiers & Input',
			rows: MODIFIER_SHORTCUTS.map((s) => ({ keyLabel: s.keyLabel, name: s.name })),
		},
	]
}
