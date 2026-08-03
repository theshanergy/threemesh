import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { RenderStyle, SceneCamera } from '@/types'

export interface PanelState {
	entityInfo: boolean
	materials: boolean
	tags: boolean
	scenes: boolean
	styles: boolean
	outliner: boolean
}

export interface ViewOptions {
	shadows: boolean
	axes: boolean
	groundPlane: boolean
	skyBackground: boolean
	edgesVisible: boolean
}

export interface UIState {
	panels: PanelState
	viewOptions: ViewOptions
	renderStyle: RenderStyle
	cameraMode: 'perspective' | 'orthographic'
	activeMenuId: string | null
	isLoading: boolean
	fileName: string
	hasUnsavedChanges: boolean

	// Camera view name
	currentView: string

	// Whether orbit is locked (axis-aligned orthographic views)
	isOrbitLocked: boolean

	togglePanel(key: keyof PanelState): void
	setPanelOpen(key: keyof PanelState, open: boolean): void
	setRenderStyle(style: RenderStyle): void
	toggleViewOption(key: keyof ViewOptions): void
	setViewOption(key: keyof ViewOptions, value: boolean): void
	setCameraMode(mode: 'perspective' | 'orthographic'): void
	setView(viewName: string, mode: 'perspective' | 'orthographic', locked: boolean): void
	setActiveMenu(id: string | null): void
	setLoading(loading: boolean): void
	setFileName(name: string): void
	markUnsaved(): void
	markSaved(): void
}

export const useUIStore = create<UIState>()(
	persist(
		(set, get) => ({
			panels: {
				entityInfo: true,
				materials: false,
				tags: true,
				scenes: false,
				styles: false,
				outliner: false,
			},
			viewOptions: {
				shadows: false,
				axes: true,
				groundPlane: true,
				skyBackground: true,
				edgesVisible: true,
			},
			renderStyle: 'shaded',
			cameraMode: 'perspective',
			activeMenuId: null,
			isLoading: false,
			fileName: 'Untitled',
			hasUnsavedChanges: false,
			currentView: 'Isometric',
			isOrbitLocked: false,

			togglePanel(key) {
				set((state) => ({ panels: { ...state.panels, [key]: !state.panels[key] } }))
			},

			setPanelOpen(key, open) {
				set((state) => ({ panels: { ...state.panels, [key]: open } }))
			},

			setRenderStyle(style) {
				set({ renderStyle: style })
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

			setLoading(loading) {
				set({ isLoading: loading })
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
		}),
		{
			name: 'threemesh-ui',
			partialize: (state) => ({
				panels: state.panels,
				viewOptions: state.viewOptions,
				renderStyle: state.renderStyle,
				cameraMode: state.cameraMode,
			}),
		},
	),
)
