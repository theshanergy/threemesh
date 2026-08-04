/**
 * dialogStore — app-modal dialogs + toast notifications (P3.10).
 *
 * Replaces every native window.alert()/confirm()/prompt() call:
 *  - Toasts: bottom-center stack, auto-dismiss after 4s (errors 6s), kinds
 *    info/success/error. `showToast()` is callable from anywhere (tools,
 *    fileIO, panels) — no React context needed.
 *  - Dialogs: promise-based `showPromptDialog` / `showConfirmDialog` /
 *    `showChoiceDialog` helpers push a descriptor onto a queue; DialogHost
 *    renders the head of the queue on the shared Modal shell. The promise
 *    resolves on confirm/cancel/Escape/backdrop, so imperative tool code can
 *    simply `await` (or chain) the user's answer.
 *  - Modal-open depth: Modal.tsx registers every open modal here so the
 *    window-level tool key handler (Viewport) can ignore keys while ANY
 *    modal is open — Escape closes the modal without also firing tool
 *    Escape, and letter keys don't switch tools under a dialog.
 */

import { create } from 'zustand'

// ─── Toasts ──────────────────────────────────────────────────────────────────

export type ToastKind = 'info' | 'success' | 'error'

export interface Toast {
	id: number
	kind: ToastKind
	message: string
}

// ─── Dialogs ─────────────────────────────────────────────────────────────────

export interface PromptDialogSpec {
	type: 'prompt'
	title: string
	/** Optional label rendered above the input. */
	label?: string
	initial: string
	confirmLabel: string
	/** Resolve with the entered string, or null when cancelled. */
	resolve(value: string | null): void
}

export interface ConfirmDialogSpec {
	type: 'confirm'
	title: string
	message: string
	confirmLabel: string
	cancelLabel: string
	/** Style the confirm button as destructive. */
	danger: boolean
	resolve(confirmed: boolean): void
}

export interface ChoiceButton {
	label: string
	value: string
	kind?: 'primary' | 'danger' | 'default'
}

export interface ChoiceDialogSpec {
	type: 'choice'
	title: string
	message: string
	buttons: ChoiceButton[]
	/** Resolve with the chosen button's value, or null when cancelled. */
	resolve(value: string | null): void
}

export interface SVGImportDialogResult {
	/** Uniform multiplier applied after the SVG document-to-inches transform. */
	scale: number
}

export interface SVGImportDialogSpec {
	type: 'svg-import'
	title: string
	fileName: string
	/** Detected SVG document dimensions, already converted to model inches. */
	widthInches: number
	heightInches: number
	/** Human-readable explanation of how the document size was determined. */
	sizingDescription: string
	resolve(value: SVGImportDialogResult | null): void
}

export type DialogSpec = PromptDialogSpec | ConfirmDialogSpec | ChoiceDialogSpec | SVGImportDialogSpec

interface DialogState {
	toasts: Toast[]
	/** FIFO dialog queue — DialogHost renders the head. */
	dialogs: DialogSpec[]

	pushToast(kind: ToastKind, message: string): void
	dismissToast(id: number): void
	pushDialog(spec: DialogSpec): void
	/** Pop the head dialog (after its promise resolved). */
	popDialog(): void
}

let nextToastId = 1

export const useDialogStore = create<DialogState>((set) => ({
	toasts: [],
	dialogs: [],

	pushToast(kind, message) {
		const id = nextToastId++
		set((s) => ({ toasts: [...s.toasts, { id, kind, message }] }))
		// Auto-dismiss; errors linger a little longer.
		const ttl = kind === 'error' ? 6000 : 4000
		setTimeout(() => {
			useDialogStore.getState().dismissToast(id)
		}, ttl)
	},

	dismissToast(id) {
		set((s) => (s.toasts.some((t) => t.id === id) ? { toasts: s.toasts.filter((t) => t.id !== id) } : s))
	},

	pushDialog(spec) {
		set((s) => ({ dialogs: [...s.dialogs, spec] }))
	},

	popDialog() {
		set((s) => ({ dialogs: s.dialogs.slice(1) }))
	},
}))

// ─── Imperative helpers (usable from non-React code) ────────────────────────

/** Show a toast (bottom-center, auto-dismisses). */
export function showToast(message: string, kind: ToastKind = 'info'): void {
	useDialogStore.getState().pushToast(kind, message)
}

/** Modal text-input prompt. Resolves the trimmed-nothing raw value, or null on cancel. */
export function showPromptDialog(opts: {
	title: string
	label?: string
	initial?: string
	confirmLabel?: string
}): Promise<string | null> {
	return new Promise((resolve) => {
		useDialogStore.getState().pushDialog({
			type: 'prompt',
			title: opts.title,
			label: opts.label,
			initial: opts.initial ?? '',
			confirmLabel: opts.confirmLabel ?? 'OK',
			resolve,
		})
	})
}

/** Modal OK/Cancel confirmation. Resolves true on confirm. */
export function showConfirmDialog(opts: {
	title: string
	message: string
	confirmLabel?: string
	cancelLabel?: string
	danger?: boolean
}): Promise<boolean> {
	return new Promise((resolve) => {
		useDialogStore.getState().pushDialog({
			type: 'confirm',
			title: opts.title,
			message: opts.message,
			confirmLabel: opts.confirmLabel ?? 'OK',
			cancelLabel: opts.cancelLabel ?? 'Cancel',
			danger: opts.danger ?? false,
			resolve,
		})
	})
}

/** Modal multi-button choice (e.g. Save / Don't Save / Cancel). Null on Escape/backdrop. */
export function showChoiceDialog(opts: {
	title: string
	message: string
	buttons: ChoiceButton[]
}): Promise<string | null> {
	return new Promise((resolve) => {
		useDialogStore.getState().pushDialog({
			type: 'choice',
			title: opts.title,
			message: opts.message,
			buttons: opts.buttons,
			resolve,
		})
	})
}

/** Confirm or uniformly override the physical size of an SVG import. */
export function showSVGImportDialog(opts: {
	fileName: string
	widthInches: number
	heightInches: number
	sizingDescription: string
}): Promise<SVGImportDialogResult | null> {
	return new Promise((resolve) => {
		useDialogStore.getState().pushDialog({
			type: 'svg-import',
			title: 'Import SVG',
			...opts,
			resolve,
		})
	})
}

// ─── Modal-open depth (window key handler guard) ─────────────────────────────
// Modal.tsx registers on mount/unmount. Not reactive on purpose — the
// Viewport key handler reads it per keystroke via isAnyModalOpen().

let modalDepth = 0

export function registerModalOpen(): void {
	modalDepth++
}

export function registerModalClosed(): void {
	modalDepth = Math.max(0, modalDepth - 1)
}

/** True while any Modal-shell dialog is open (tool shortcuts must not fire). */
export function isAnyModalOpen(): boolean {
	return modalDepth > 0
}
