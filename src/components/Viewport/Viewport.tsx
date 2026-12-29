import React, { useEffect, useRef, useCallback, useState } from 'react'
import { ViewportRenderer } from '@/renderer/ViewportRenderer'
import { ToolManager } from '@/tools/ToolManager'
import { InferenceRenderer } from '@/renderer/InferenceRenderer'
import { AnnotationRenderer } from '@/renderer/AnnotationRenderer'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import type { ToolContext } from '@/tools/BaseTool'
import { setToolManager, setViewportRenderer } from '@/utils/globals'
import { ContextMenu } from './ContextMenu'
import { resolveContextHit, buildContextMenuItems } from './contextMenuBuilder'
import type { ContextHit } from './contextMenuBuilder'
import { getPathInstances } from '@/core/EditContext'
import { instanceDisplayName } from '@/core/GroupOperations'
import { setHiddenGeometryPickable, setPickingSectionCuts } from '@/core/InferenceEngine'
import { isAnyModalOpen } from '@/store/dialogStore'
import { getBackgroundColors, type SystemColorScheme } from '@/utils/systemColorScheme'

export const Viewport: React.FC = () => {
	const canvasRef = useRef<HTMLCanvasElement>(null)
	const containerRef = useRef<HTMLDivElement>(null)
	const rendererRef = useRef<ViewportRenderer | null>(null)
	const toolManagerRef = useRef<ToolManager | null>(null)
	const inferenceRendererRef = useRef<InferenceRenderer | null>(null)

	const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hit: ContextHit } | null>(null)
	// Match the server fallback for hydration; the effect immediately applies the live OS preference.
	const [systemColorScheme, setSystemColorScheme] = useState<SystemColorScheme>('dark')
	const prevModelVersionRef = useRef(-1)

	const modelVersion = useSceneStore((s) => s.modelVersion)
	const selection = useSceneStore((s) => s.selection)
	const editingPath = useSceneStore((s) => s.editingPath)
	const model = useSceneStore((s) => s.model)
	const viewOptions = useUIStore((s) => s.viewOptions)
	const styleSettings = useUIStore((s) => s.styleSettings)
	const backgroundColorOverrides = useUIStore((s) => s.backgroundColorOverrides)
	const backgroundColorMode = useUIStore((s) => s.backgroundColorMode)
	const renderStyle = useUIStore((s) => s.renderStyle)
	const cameraMode = useUIStore((s) => s.cameraMode)

	useEffect(() => {
		const media = window.matchMedia('(prefers-color-scheme: light)')
		const update = () => setSystemColorScheme(media.matches ? 'light' : 'dark')
		update()
		media.addEventListener('change', update)
		return () => media.removeEventListener('change', update)
	}, [])

	// Initialize renderer
	useEffect(() => {
		if (!canvasRef.current || !containerRef.current) return

		const canvas = canvasRef.current
		const container = containerRef.current

		const vr = new ViewportRenderer(canvas)
		rendererRef.current = vr

		const inferenceRenderer = new InferenceRenderer(container)
		inferenceRendererRef.current = inferenceRenderer
		inferenceRenderer.setCamera(vr.activeCamera)

		// Annotation labels (P2.6): a second overlay canvas redrawn every frame
		// from the render loop so labels re-project on camera moves.
		const annotationRenderer = new AnnotationRenderer(container)
		annotationRenderer.setCamera(vr.activeCamera)
		vr.onAfterRender = () => {
			// activeCamera flips between perspective/ortho — keep it current.
			annotationRenderer.setCamera(vr.activeCamera)
			const s = useSceneStore.getState()
			annotationRenderer.draw(s.model, s.selection.ids)
		}

		const toolManager = new ToolManager()
		toolManagerRef.current = toolManager

		// Any manual camera move (orbit/pan/zoom/named view) leaves the active
		// scene's saved view — clear the scene tab highlight.
		vr.cameraController.onUserCameraMove = () => {
			useUIStore.getState().setActiveScene(null)
		}

		const ctx: ToolContext = {
			get camera() { return vr.activeCamera },
			sceneSync: vr.sceneSync,
			cameraController: vr.cameraController,
			inferenceRenderer,
			canvas,
			getCanvasSize: () => ({ width: canvas.clientWidth, height: canvas.clientHeight }),
			isPointInsideEditBoundary: (x, y) => vr.isPointInsideEditBoundary(x, y),
		}
		toolManager.setContext(ctx)

		// Initial resize
		const { offsetWidth: w, offsetHeight: h } = container
		vr.resize(w, h)
		inferenceRenderer.resize(w, h)
		annotationRenderer.resize(w, h)

		// Sync persisted model state on mount (handles page refresh case where
		// the model is already loaded before the renderer is initialized)
		const { model: initialModel, selection: initialSelection } = useSceneStore.getState()
		const initialSelectedSet = new Set(initialSelection.ids)
		vr.sceneSync.sync(initialModel, initialSelectedSet)
		vr.setAxesTransform(initialModel.axes ?? null)
		prevModelVersionRef.current = useSceneStore.getState().modelVersion

		// ResizeObserver
		const ro = new ResizeObserver((entries) => {
			for (const entry of entries) {
				const { width, height } = entry.contentRect
				vr.resize(width, height)
				inferenceRenderer.resize(width, height)
				annotationRenderer.resize(width, height)
			}
		})
		ro.observe(container)

		return () => {
			ro.disconnect()
			toolManager.dispose()
			vr.onAfterRender = null
			annotationRenderer.dispose()
			inferenceRenderer.dispose()
			vr.dispose()
		}
	}, [])

	// Sync view options
	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		vr.setShowAxes(viewOptions.axes)
		vr.setShowGrid(viewOptions.groundPlane)
		vr.setShadows(viewOptions.shadows)
		vr.setShowSky(viewOptions.skyBackground)
		vr.setShowEdges(viewOptions.edgesVisible)
		// `!== false` tolerates persisted pre-P2.5 uiStore payloads.
		vr.setShowSectionPlanes(viewOptions.sectionPlanes !== false)
		vr.setSectionCuts(viewOptions.sectionCuts !== false)
		setPickingSectionCuts(viewOptions.sectionCuts !== false)
		// Hidden Geometry (P2.11): dashed soft/hidden edges + pickability.
		// `=== true` tolerates persisted pre-P2.11 payloads (default OFF).
		vr.setHiddenGeometry(viewOptions.hiddenGeometry === true)
		setHiddenGeometryPickable(viewOptions.hiddenGeometry === true)
	}, [viewOptions])

	useEffect(() => {
		rendererRef.current?.setRenderStyle(renderStyle)
	}, [renderStyle])

	// Sync display style settings (P3.8 Styles panel). Runs on mount too, so
	// persisted settings apply right after the renderer initializes.
	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		const defaultColors = getBackgroundColors(backgroundColorMode, systemColorScheme)
		vr.setEdgeColor(styleSettings.edgeColor)
		vr.setSkyColor(backgroundColorOverrides.skyColor ? styleSettings.skyColor : defaultColors.skyColor)
		vr.setGroundColor(backgroundColorOverrides.groundColor ? styleSettings.groundColor : defaultColors.groundColor)
		vr.setFog(styleSettings.fogEnabled, styleSettings.fogDensity)
		vr.setSunPosition(styleSettings.sunAzimuth, styleSettings.sunAltitude)
	}, [styleSettings, backgroundColorOverrides, backgroundColorMode, systemColorScheme])

	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		const currentMode = vr.useOrtho ? 'orthographic' : 'perspective'
		if (currentMode !== cameraMode) vr.setCameraMode(cameraMode)
		// The overlay holds its own camera reference — keep it pointed at the
		// active camera so inference cues project correctly in both modes.
		inferenceRendererRef.current?.setCamera(vr.activeCamera)
	}, [cameraMode])

	// Sync model to Three.js whenever it changes.
	// When only selection changes (model unchanged), use the lightweight path
	// that updates face materials and edge colors without rebuilding geometry.
	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		const { model: currentModel, selection: currentSelection } = useSceneStore.getState()
		const selectedSet = new Set(currentSelection.ids)
		if (modelVersion !== prevModelVersionRef.current) {
			prevModelVersionRef.current = modelVersion
			vr.sceneSync.sync(currentModel, selectedSet)
			// Keep the axes helper glued to the model's drawing axes (P2.10) —
			// covers Set Axes, Reset Axes, undo/redo and file open.
			vr.setAxesTransform(currentModel.axes ?? null)
		} else {
			vr.sceneSync.updateSelection(selectedSet, currentModel)
		}
	}, [modelVersion, selection])

	// Edit-in-place: keep the renderer's context path in sync and force a full
	// re-sync when it changes (dimming affects every material).
	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		vr.sceneSync.setEditingPath(editingPath)
		const { model: currentModel, selection: currentSelection } = useSceneStore.getState()
		vr.sceneSync.sync(currentModel, new Set(currentSelection.ids))
	}, [editingPath])

	// Event handlers (P4.3: pointer events end-to-end — mouse, touch and pen.
	// NOTE for synthetic test harnesses: dispatch PointerEvent('pointerdown')
	// etc.; MouseEvent('mousedown') no longer reaches these handlers.)
	const handlePointerDown = useCallback((e: React.PointerEvent) => {
		// Clicks on the context menu are stopped at the menu itself (stopPropagation).
		// Any pointerdown that reaches here is on the viewport canvas — close menu and forward.
		if (contextMenu) setContextMenu(null)
		// Capture the pointer on the canvas so drags keep receiving move/up
		// events after leaving the canvas bounds. try/catch: synthetic
		// PointerEvents (test dispatch) have no active pointer to capture.
		if (e.target === canvasRef.current) {
			try {
				canvasRef.current?.setPointerCapture(e.pointerId)
			} catch {
				/* inactive pointer (synthetic event) — capture is best-effort */
			}
		}
		toolManagerRef.current?.handlePointerDown(e.nativeEvent)
	}, [contextMenu])

	const handlePointerMove = useCallback((e: React.PointerEvent) => {
		toolManagerRef.current?.handlePointerMove(e.nativeEvent)
	}, [])

	const handlePointerUp = useCallback((e: React.PointerEvent) => {
		toolManagerRef.current?.handlePointerUp(e.nativeEvent)
	}, [])

	const handlePointerCancel = useCallback((e: React.PointerEvent) => {
		toolManagerRef.current?.handlePointerCancel(e.nativeEvent)
	}, [])

	const handleDblClick = useCallback((e: React.MouseEvent) => {
		e.preventDefault()
		toolManagerRef.current?.handleDblClick(e.nativeEvent)
	}, [])

	// Context-sensitive menu (P3.2): hit-test under the cursor, select the hit
	// entity when it isn't in the selection (SketchUp behavior), and open the
	// per-kind menu. Shared by right-click and touch long-press (P4.3).
	const openContextMenuAt = useCallback((clientX: number, clientY: number) => {
		const canvas = canvasRef.current
		const vr = rendererRef.current
		if (!canvas || !vr) return
		const rect = canvas.getBoundingClientRect()
		const hit = resolveContextHit({
			x: clientX - rect.left,
			y: clientY - rect.top,
			camera: vr.activeCamera,
			width: canvas.clientWidth,
			height: canvas.clientHeight,
		})
		setContextMenu({ x: clientX, y: clientY, hit })
	}, [])

	const handleContextMenu = useCallback((e: React.MouseEvent) => {
		e.preventDefault()
		openContextMenuAt(e.clientX, e.clientY)
	}, [openContextMenuAt])

	// Touch long-press (P4.3) → context menu, wired through the ToolManager's
	// touch state machine (which knows whether the finger stayed still).
	useEffect(() => {
		const tm = toolManagerRef.current
		if (!tm) return
		tm.onLongPress = openContextMenuAt
		return () => {
			tm.onLongPress = null
		}
	}, [openContextMenuAt])

	// Global keyboard shortcuts — window-level so they work regardless of focus.
	// Skipped when typing in an input/textarea/select or contentEditable element.
	useEffect(() => {
		const isEditableTarget = (target: EventTarget | null): boolean => {
			if (!(target instanceof HTMLElement)) return false
			const tag = target.tagName
			return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
		}

		const handleKeyDown = (e: KeyboardEvent) => {
			if (isEditableTarget(e.target)) return
			// ContextMenu owns the keyboard while open (its own listener closes on Escape)
			if (contextMenu) return
			// A modal dialog owns the keyboard while open (P3.10) — Escape closes
			// the modal only, and letters/digits never reach tool shortcuts/VCB.
			if (isAnyModalOpen()) return
			toolManagerRef.current?.handleKeyDown(e)
		}

		const handleKeyUp = (e: KeyboardEvent) => {
			if (isEditableTarget(e.target)) return
			if (isAnyModalOpen()) return
			toolManagerRef.current?.handleKeyUp(e)
		}

		window.addEventListener('keydown', handleKeyDown)
		window.addEventListener('keyup', handleKeyUp)
		return () => {
			window.removeEventListener('keydown', handleKeyDown)
			window.removeEventListener('keyup', handleKeyUp)
		}
	}, [contextMenu])

	const closeContextMenu = useCallback(() => setContextMenu(null), [])

	// Expose toolManager and renderer for external use
	useEffect(() => {
		if (toolManagerRef.current) setToolManager(toolManagerRef.current)
		if (rendererRef.current) setViewportRenderer(rendererRef.current)
	}, [])

	return (
		<div
			ref={containerRef}
			className='relative w-full h-full overflow-hidden'
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerUp}
			onPointerCancel={handlePointerCancel}
			onDoubleClick={handleDblClick}
			onContextMenu={handleContextMenu}
			style={{ cursor: 'inherit' }}>
			<canvas ref={canvasRef} className='w-full h-full block' style={{ display: 'block' }} />
			{editingPath.length > 0 && (
				<div
					className='absolute top-3 left-3 flex items-center gap-1 px-3 py-1.5 rounded-md bg-panel-bg/90 border border-panel-border text-xs text-text-main shadow-md select-none'
					onPointerDown={(e) => e.stopPropagation()}
					onDoubleClick={(e) => e.stopPropagation()}>
					<span className='text-text-muted mr-1'>Editing:</span>
					<button
						className='hover:text-accent-main transition-colors cursor-pointer'
						onClick={() => useSceneStore.getState().setEditingPathAction([])}>
						Model
					</button>
					{getPathInstances(model, editingPath).map((inst, i) => (
						<React.Fragment key={`${inst.id}_${i}`}>
							<span className='text-text-muted'>›</span>
							<button
								className={`transition-colors cursor-pointer ${i === editingPath.length - 1 ? 'font-semibold text-accent-main' : 'hover:text-accent-main'}`}
								onClick={() => useSceneStore.getState().setEditingPathAction(editingPath.slice(0, i + 1))}>
								{instanceDisplayName(model, inst)}
							</button>
						</React.Fragment>
					))}
				</div>
			)}
			{contextMenu && (
				<ContextMenu
					x={contextMenu.x}
					y={contextMenu.y}
					items={buildContextMenuItems(contextMenu.hit)}
					onClose={closeContextMenu}
				/>
			)}
		</div>
	)
}
