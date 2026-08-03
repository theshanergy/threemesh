import React, { useEffect, useRef, useCallback, useState } from 'react'
import { ViewportRenderer } from '@/renderer/ViewportRenderer'
import { ToolManager } from '@/tools/ToolManager'
import { InferenceRenderer } from '@/renderer/InferenceRenderer'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import type { ToolContext } from '@/tools/BaseTool'
import { setToolManager, setViewportRenderer, getViewportRenderer } from '@/utils/globals'
import { ContextMenu } from './ContextMenu'
import type { ContextMenuItem } from './ContextMenu'
import { getSelectionBounds } from '@/core/Operations'

export const Viewport: React.FC = () => {
	const canvasRef = useRef<HTMLCanvasElement>(null)
	const containerRef = useRef<HTMLDivElement>(null)
	const rendererRef = useRef<ViewportRenderer | null>(null)
	const toolManagerRef = useRef<ToolManager | null>(null)
	const inferenceRendererRef = useRef<InferenceRenderer | null>(null)

	const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
	const prevModelVersionRef = useRef(-1)

	const modelVersion = useSceneStore((s) => s.modelVersion)
	const selection = useSceneStore((s) => s.selection)
	const viewOptions = useUIStore((s) => s.viewOptions)
	const renderStyle = useUIStore((s) => s.renderStyle)
	const cameraMode = useUIStore((s) => s.cameraMode)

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

		const toolManager = new ToolManager()
		toolManagerRef.current = toolManager

		const ctx: ToolContext = {
			get camera() { return vr.activeCamera },
			sceneSync: vr.sceneSync,
			cameraController: vr.cameraController,
			inferenceRenderer,
			canvas,
			getCanvasSize: () => ({ width: canvas.clientWidth, height: canvas.clientHeight }),
		}
		toolManager.setContext(ctx)

		// Initial resize
		const { offsetWidth: w, offsetHeight: h } = container
		vr.resize(w, h)
		inferenceRenderer.resize(w, h)

		// Sync persisted model state on mount (handles page refresh case where
		// the model is already loaded before the renderer is initialized)
		const { model: initialModel, selection: initialSelection } = useSceneStore.getState()
		const initialSelectedSet = new Set(initialSelection.ids)
		vr.sceneSync.sync(initialModel, initialSelectedSet)
		prevModelVersionRef.current = useSceneStore.getState().modelVersion

		// ResizeObserver
		const ro = new ResizeObserver((entries) => {
			for (const entry of entries) {
				const { width, height } = entry.contentRect
				vr.resize(width, height)
				inferenceRenderer.resize(width, height)
			}
		})
		ro.observe(container)

		return () => {
			ro.disconnect()
			toolManager.dispose()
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
	}, [viewOptions])

	useEffect(() => {
		rendererRef.current?.setRenderStyle(renderStyle)
	}, [renderStyle])

	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		const currentMode = vr.useOrtho ? 'orthographic' : 'perspective'
		if (currentMode !== cameraMode) vr.setCameraMode(cameraMode)
	}, [cameraMode])

	// Sync model to Three.js whenever it changes.
	// When only selection changes (model unchanged), use the lightweight path
	// that updates face materials and edge colors without rebuilding geometry.
	useEffect(() => {
		const vr = rendererRef.current
		if (!vr) return
		const { model, selection: currentSelection } = useSceneStore.getState()
		const selectedSet = new Set(currentSelection.ids)
		if (modelVersion !== prevModelVersionRef.current) {
			prevModelVersionRef.current = modelVersion
			vr.sceneSync.sync(model, selectedSet)
		} else {
			vr.sceneSync.updateSelection(selectedSet, model)
		}
	}, [modelVersion, selection])

	// Event handlers
	const handleMouseDown = useCallback((e: React.MouseEvent) => {
		// Clicks on the context menu are stopped at the menu itself (stopPropagation).
		// Any mousedown that reaches here is on the viewport canvas — close menu and forward.
		if (contextMenu) setContextMenu(null)
		toolManagerRef.current?.handleMouseDown(e.nativeEvent)
	}, [contextMenu])

	const handleMouseMove = useCallback((e: React.MouseEvent) => {
		toolManagerRef.current?.handleMouseMove(e.nativeEvent)
	}, [])

	const handleMouseUp = useCallback((e: React.MouseEvent) => {
		toolManagerRef.current?.handleMouseUp(e.nativeEvent)
	}, [])

	const handleDblClick = useCallback((e: React.MouseEvent) => {
		e.preventDefault()
		toolManagerRef.current?.handleDblClick(e.nativeEvent)
	}, [])

	const handleContextMenu = useCallback((e: React.MouseEvent) => {
		e.preventDefault()
		setContextMenu({ x: e.clientX, y: e.clientY })
	}, [])

	const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
		if (contextMenu) {
			if (e.key === 'Escape') setContextMenu(null)
			return
		}
		toolManagerRef.current?.handleKeyDown(e.nativeEvent)
	}, [contextMenu])

	const handleKeyUp = useCallback((e: React.KeyboardEvent) => {
		toolManagerRef.current?.handleKeyUp(e.nativeEvent)
	}, [])

	const closeContextMenu = useCallback(() => setContextMenu(null), [])

	const getContextMenuItems = (): ContextMenuItem[] => {
		const store = useSceneStore.getState()
		const hasSelection = store.selection.ids.length > 0
		const items: ContextMenuItem[] = []

		// Selection actions
		items.push({
			label: 'Select All',
			shortcut: 'Ctrl+A',
			action: () => {
				const { model } = useSceneStore.getState()
				useSceneStore.getState().setSelection([...Object.keys(model.faces), ...Object.keys(model.edges)])
			},
		})
		items.push({
			label: 'Deselect All',
			action: () => useSceneStore.getState().clearSelection(),
			disabled: !hasSelection,
		})

		items.push({ label: '', action: () => {}, separator: true })

		// Edit actions
		items.push({
			label: 'Delete',
			shortcut: 'Del',
			disabled: !hasSelection,
			action: () => {
				const s = useSceneStore.getState()
				if (s.selection.ids.length > 0) {
					s.pushToHistory('Delete')
					s.removeEntitiesAction(s.selection.ids)
					s.clearSelection()
				}
			},
		})

		const selectedFaceIds = store.selection.ids.filter(id => !!store.model.faces[id])
		items.push({
			label: 'Reverse Faces',
			disabled: selectedFaceIds.length === 0,
			action: () => {
				const s = useSceneStore.getState()
				const faceIds = s.selection.ids.filter(id => !!s.model.faces[id])
				if (faceIds.length > 0) {
					s.pushToHistory('Reverse Faces')
					s.reverseFacesAction(faceIds)
				}
			},
		})

		items.push({ label: '', action: () => {}, separator: true })

		// Camera / zoom actions
		items.push({
			label: 'Zoom Selection',
			disabled: !hasSelection,
			action: () => {
				const s = useSceneStore.getState()
				const bounds = getSelectionBounds(s.model, s.selection.ids)
				if (bounds) {
					getViewportRenderer()?.cameraController.zoomSelection(bounds.min, bounds.max)
				}
			},
		})
		items.push({
			label: 'Zoom Extents',
			shortcut: 'Shift+Z',
			action: () => {
				getViewportRenderer()?.cameraController.zoomExtents(null)
			},
		})

		return items
	}

	// Expose toolManager and renderer for external use
	useEffect(() => {
		if (toolManagerRef.current) setToolManager(toolManagerRef.current)
		if (rendererRef.current) setViewportRenderer(rendererRef.current)
	}, [])

	return (
		<div
			ref={containerRef}
			className='relative w-full h-full overflow-hidden outline-none'
			tabIndex={0}
			onMouseDown={handleMouseDown}
			onMouseMove={handleMouseMove}
			onMouseUp={handleMouseUp}
			onDoubleClick={handleDblClick}
			onContextMenu={handleContextMenu}
			onKeyDown={handleKeyDown}
			onKeyUp={handleKeyUp}
			style={{ cursor: 'inherit' }}>
			<canvas ref={canvasRef} className='w-full h-full block' style={{ display: 'block' }} />
			{contextMenu && (
				<ContextMenu
					x={contextMenu.x}
					y={contextMenu.y}
					items={getContextMenuItems()}
					onClose={closeContextMenu}
				/>
			)}
		</div>
	)
}
