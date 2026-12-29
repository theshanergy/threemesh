import { create } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'
import type { RenderStyle, SceneStyleState } from '@/types'
import { DARK_BACKGROUND_COLORS, type BackgroundColorMode } from '@/utils/systemColorScheme'

/**
 * Default display style settings (P3.8 — Styles panel). The color defaults
 * match the previous hardcoded ViewportRenderer/SceneSync constants; the sun
 * defaults approximate the old fixed light position (50, 100, 50) at the
 * SUN_DISTANCE used by the repositionable light.
 */
export const DEFAULT_STYLE_SETTINGS: SceneStyleState = {
	edgeColor: '#4a4a52',
	skyColor: DARK_BACKGROUND_COLORS.skyColor,
	groundColor: DARK_BACKGROUND_COLORS.groundColor,
	fogEnabled: false,
	fogDensity: 0.002,
	sunAzimuth: 45,
	sunAltitude: 55,
}

export interface BackgroundColorOverrides {
	skyColor: boolean
	groundColor: boolean
}

/**
 * Right-hand panel state (P3.1): ONE source of truth for which tab is open
 * and whether the panel is collapsed. Written by the tab strip, the Window
 * menu and Edit → Soften/Smooth Edges; read by RightPanel and the Window
 * menu checkmarks. (Replaces the old write-only `panels` flags and the
 * P2.11 one-shot `rightPanelTab` request.)
 */
export interface RightPanelState {
	activeTab: RightPanelTab
	collapsed: boolean
}

export interface ViewOptions {
	shadows: boolean
	axes: boolean
	groundPlane: boolean
	skyBackground: boolean
	edgesVisible: boolean
	/** Show section plane WIDGETS (View → Section Planes). Default on. */
	sectionPlanes: boolean
	/** Enable the active section CUT globally (View → Section Cuts). Default on. */
	sectionCuts: boolean
	/**
	 * View → Hidden Geometry (P2.11): render soft/hidden edges as dashed lines
	 * and make them pickable/snappable again. Default off.
	 */
	hiddenGeometry: boolean
}

/** Tabs of the right-hand panel (mirrors RightPanel's tab strip). */
export type RightPanelTab = 'info' | 'tags' | 'materials' | 'scenes' | 'outliner' | 'soften' | 'styles' | 'components'

export const AUTOSAVE_MESSAGES = {
	write: 'Autosave failed. Use File → Save to download a copy. Your next edit will retry autosave.',
	restore: 'Autosave paused because the local model could not be restored. Use File → Save before reloading.',
	conflict: 'Another tab changed the local model. Autosave paused to protect that copy. Use File → Save before reloading.',
}

export interface UIState {
	rightPanel: RightPanelState
	viewOptions: ViewOptions
	/** Display style settings (P3.8 Styles panel). Persisted; scenes may capture them. */
	styleSettings: SceneStyleState
	/** False means the corresponding background color follows the selected palette. */
	backgroundColorOverrides: BackgroundColorOverrides
	/** Palette underneath any per-color overrides. */
	backgroundColorMode: BackgroundColorMode
	renderStyle: RenderStyle
	cameraMode: 'perspective' | 'orthographic'
	activeMenuId: string | null
	fileName: string
	hasUnsavedChanges: boolean

	/** A write can be retried. Restore errors and conflicts pause this session. */
	autosaveIssue: keyof typeof AUTOSAVE_MESSAGES | null

	// Camera view name
	currentView: string

	// Whether orbit is locked (axis-aligned orthographic views)
	isOrbitLocked: boolean

	// Active scene tab (transient, NOT persisted). Highlighted in the scene tab
	// strip and Scenes panel; cleared when the user moves the camera manually.
	activeSceneId: string | null

	/** Model Info dialog visibility (P3.7, transient — not persisted). */
	modelInfoOpen: boolean

	/** Keyboard Shortcuts dialog visibility (P3.10, transient). */
	shortcutsOpen: boolean

	/** Instructor tool-help card visibility (P3.10). Persisted. */
	instructorVisible: boolean

	/** Switch the right panel's active tab (tab strip clicks). */
	setRightPanelTab(tab: RightPanelTab): void
	/** Collapse/expand the right panel. */
	setRightPanelCollapsed(collapsed: boolean): void
	/** Menu → panel: focus a tab AND expand the panel (Window menu items). */
	openRightPanelTab(tab: RightPanelTab): void
	setRenderStyle(style: RenderStyle): void
	/** Merge partial style settings (P3.8 Styles panel writes; scene activation applies full snapshots). */
	setStyleSettings(updates: Partial<SceneStyleState>): void
	/** Set a user-selected background color, overriding the selected palette for that field. */
	setBackgroundColor(key: keyof BackgroundColorOverrides, color: string): void
	/** Select a preset palette and clear user color overrides. */
	setBackgroundColorMode(mode: BackgroundColorMode): void
	/** Mark background colors as explicit (scene activation) or palette-derived. */
	setBackgroundColorOverrides(overrides: Partial<BackgroundColorOverrides>): void
	toggleViewOption(key: keyof ViewOptions): void
	setViewOption(key: keyof ViewOptions, value: boolean): void
	setCameraMode(mode: 'perspective' | 'orthographic'): void
	setView(viewName: string, mode: 'perspective' | 'orthographic', locked: boolean): void
	setActiveMenu(id: string | null): void
	setFileName(name: string): void
	markUnsaved(): void
	markSaved(): void
	setAutosaveIssue(issue: UIState['autosaveIssue']): void
	setActiveScene(id: string | null): void
	setModelInfoOpen(open: boolean): void
	setShortcutsOpen(open: boolean): void
	toggleInstructor(): void
}

// Preference storage is optional. A full or inaccessible localStorage must
// never interrupt editing, a file download or an IndexedDB restore.
function preferenceStorage(): StateStorage {
	let saved: string | null = null
	return {
		getItem(key) {
			try {
				saved = window.localStorage.getItem(key)
				return saved
			} catch {
				return null
			}
		},
		setItem(key, value) {
			if (value === saved) return
			try {
				window.localStorage.setItem(key, value)
				saved = value
			} catch {
				// Keep the in-memory UI usable. A later change can retry.
			}
		},
		removeItem(key) {
			saved = null
			try { window.localStorage.removeItem(key) } catch { /* unavailable */ }
		},
	}
}

export const useUIStore = create<UIState>()(
	persist(
		(set, get) => ({
			rightPanel: {
				activeTab: 'info' as RightPanelTab,
				collapsed: true,
			},
			viewOptions: {
				shadows: false,
				axes: true,
				groundPlane: true,
				skyBackground: true,
				edgesVisible: true,
				sectionPlanes: true,
				sectionCuts: true,
				hiddenGeometry: false,
			},
			styleSettings: { ...DEFAULT_STYLE_SETTINGS },
			backgroundColorOverrides: { skyColor: false, groundColor: false },
			backgroundColorMode: 'system',
			renderStyle: 'shaded',
			cameraMode: 'perspective',
			activeMenuId: null,
			fileName: 'Untitled',
			hasUnsavedChanges: false,
			autosaveIssue: null,
			currentView: 'Isometric',
			isOrbitLocked: false,
			activeSceneId: null,
			modelInfoOpen: false,
			shortcutsOpen: false,
			instructorVisible: true,

			setRightPanelTab(tab) {
				set((state) => ({ rightPanel: { ...state.rightPanel, activeTab: tab } }))
			},

			setRightPanelCollapsed(collapsed) {
				set((state) => ({ rightPanel: { ...state.rightPanel, collapsed } }))
			},

			openRightPanelTab(tab) {
				set({ rightPanel: { activeTab: tab, collapsed: false } })
			},

			setRenderStyle(style) {
				set({ renderStyle: style })
			},

			setStyleSettings(updates) {
				set((state) => ({ styleSettings: { ...state.styleSettings, ...updates } }))
			},

			setBackgroundColor(key, color) {
				set((state) => ({
					styleSettings: { ...state.styleSettings, [key]: color },
					backgroundColorOverrides: { ...state.backgroundColorOverrides, [key]: true },
				}))
			},

			setBackgroundColorMode(mode) {
				set({
					backgroundColorMode: mode,
					backgroundColorOverrides: { skyColor: false, groundColor: false },
				})
			},

			setBackgroundColorOverrides(overrides) {
				set((state) => ({ backgroundColorOverrides: { ...state.backgroundColorOverrides, ...overrides } }))
			},

			toggleViewOption(key) {
				set((state) => ({ viewOptions: { ...state.viewOptions, [key]: !state.viewOptions[key] } }))
			},

			setViewOption(key, value) {
				set((state) => ({ viewOptions: { ...state.viewOptions, [key]: value } }))
			},

			setCameraMode(mode) {
				set({ cameraMode: mode, ...(mode === 'perspective' ? { isOrbitLocked: false } : {}) })
			},

			setView(viewName, mode, locked) {
				set({ currentView: viewName, cameraMode: mode, isOrbitLocked: locked })
			},

			setActiveMenu(id) {
				set({ activeMenuId: id })
			},

			setFileName(name) {
				set({ fileName: name })
			},

			markUnsaved() {
				set({ hasUnsavedChanges: true })
			},

			markSaved() {
				set({ hasUnsavedChanges: false })
			},

			setAutosaveIssue(issue) {
				if (get().autosaveIssue !== issue) set({ autosaveIssue: issue })
			},

			setActiveScene(id) {
				// Guard avoids a store write per orbit/wheel tick when already clear.
				if (get().activeSceneId !== id) set({ activeSceneId: id })
			},

			setModelInfoOpen(open) {
				set({ modelInfoOpen: open })
			},

			setShortcutsOpen(open) {
				set({ shortcutsOpen: open })
			},

			toggleInstructor() {
				set((state) => ({ instructorVisible: !state.instructorVisible }))
			},
		}),
		{
			name: 'threemesh-ui',
			storage: createJSONStorage(preferenceStorage),
			// v2 adds viewOptions.sectionPlanes/sectionCuts (P2.5).
			// v3 adds viewOptions.hiddenGeometry (P2.11, default OFF).
			// v4 replaces the write-only `panels` flags with `rightPanel`
			// (activeTab + collapsed, P3.1).
			// v5 adds styleSettings (P3.8 Styles panel).
			// v6 adds instructorVisible (P3.10 Instructor card, default ON).
			// v7 changes the right panel to a compact floating inspector.
			// v8 lets default sky/ground colors follow the OS color scheme.
			// v9 adds explicit light/dark/system background palette selection.
			// The migrate fills missing keys for older payloads.
			version: 9,
			migrate: (persisted) => {
				const state = persisted as Pick<UIState, 'rightPanel' | 'viewOptions' | 'renderStyle' | 'cameraMode'> & {
					panels?: unknown
					styleSettings?: SceneStyleState
					backgroundColorOverrides?: BackgroundColorOverrides
					backgroundColorMode?: BackgroundColorMode
					instructorVisible?: boolean
				}
				if (state?.viewOptions) {
					// v1 payloads lack the two P2.5 keys — fill defaults (ON).
					state.viewOptions.sectionPlanes = state.viewOptions.sectionPlanes ?? true
					state.viewOptions.sectionCuts = state.viewOptions.sectionCuts ?? true
					// v2 payloads lack the P2.11 key — default OFF.
					state.viewOptions.hiddenGeometry = state.viewOptions.hiddenGeometry ?? false
				}
				if (state) {
					// v3 payloads carry the dead `panels` dict — drop it, seed defaults.
					delete state.panels
					state.rightPanel = {
						activeTab: state.rightPanel?.activeTab ?? 'info',
						collapsed: state.rightPanel?.collapsed ?? true,
					}
					// v4 payloads lack styleSettings (P3.8) — fill defaults; partial
					// payloads (future fields) merge over the defaults.
					state.styleSettings = { ...DEFAULT_STYLE_SETTINGS, ...(state.styleSettings ?? {}) }
					// Existing non-default colors were user choices and remain overrides.
					// The old hardcoded dark defaults become system-following colors.
					state.backgroundColorOverrides = state.backgroundColorOverrides ?? {
						skyColor: state.styleSettings.skyColor.toLowerCase() !== DEFAULT_STYLE_SETTINGS.skyColor,
						groundColor: state.styleSettings.groundColor.toLowerCase() !== DEFAULT_STYLE_SETTINGS.groundColor,
					}
					state.backgroundColorMode = state.backgroundColorMode ?? 'system'
					// v5 payloads lack instructorVisible (P3.10) — default ON.
					state.instructorVisible = state.instructorVisible ?? true
				}
				return state as typeof state & {
					styleSettings: SceneStyleState
					backgroundColorOverrides: BackgroundColorOverrides
					backgroundColorMode: BackgroundColorMode
					instructorVisible: boolean
				}
			},
			partialize: (state) => ({
				rightPanel: {
					activeTab: state.rightPanel.activeTab,
					collapsed: state.rightPanel.collapsed,
				},
				viewOptions: state.viewOptions,
				styleSettings: state.styleSettings,
				backgroundColorOverrides: state.backgroundColorOverrides,
				backgroundColorMode: state.backgroundColorMode,
				renderStyle: state.renderStyle,
				cameraMode: state.cameraMode,
				instructorVisible: state.instructorVisible,
			}),
		},
	),
)
