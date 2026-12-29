import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Undo2, Redo2, HelpCircle } from 'lucide-react'
import { useSceneStore, selectCanUndo, selectCanRedo } from '@/store/sceneStore'
import { getFocusModel } from '@/core/EditContext'
import { clearGuides } from '@/core/GeometryModel'
import { clearModelAxes } from '@/core/Axes'
import { AUTOSAVE_MESSAGES, useUIStore } from '@/store/uiStore'
import { getToolManager, getViewportRenderer } from '@/utils/globals'
import {
	newModel,
	openModelFile,
	saveModel,
	saveModelAs,
	importForeignFile,
	exportSTL,
	exportOBJ,
	exportGLB,
	exportPNG,
	exportSVG,
} from '@/core/fileIO'
import { runSolidTool, getSolidToolPair } from '@/core/SolidTools'
import { copySelectionToClipboard, cutSelection, pasteClipboard, hasClipboardContent } from '@/core/Clipboard'
import { hideSelection, unhideAll, unhideLast, hasLastHidden, hasHiddenEntities } from '@/core/Visibility'
import { collectSelectableIds } from '@/core/InferenceEngine'
import { showPromptDialog } from '@/store/dialogStore'
import { useSafeTriangle } from '@/hooks/useSafeTriangle'

interface MenuItem {
	label?: string
	shortcut?: string
	action?: () => void
	submenu?: MenuItem[]
	separator?: boolean
	disabled?: boolean
	checked?: boolean
}

interface MenuListProps {
	items: MenuItem[]
	onClose: () => void
}

/**
 * One level of menu items. Flyout submenus are controlled (not CSS hover)
 * through useSafeTriangle, so diagonal pointer travel toward an open submenu
 * doesn't get hijacked by the sibling items it crosses. Nested levels recurse
 * with their own hook instance.
 */
const MenuList: React.FC<MenuListProps> = ({ items, onClose }) => {
	const { active, requestChange, openNow, cancelPending, onPointerMove, submenuRef } = useSafeTriangle<number>()

	return (
		<div onPointerMove={onPointerMove}>
			{items.map((item, i) => {
				if (item.separator) return <div key={i} className='h-px bg-panel-border my-1 mx-2' />

				// Submenu item — opens a nested dropdown to the right on hover
				if (item.submenu) {
					const isSubOpen = active === i && !item.disabled
					return (
						<div key={i} className='relative'>
							<button
								className={`
			        w-full text-left px-4 py-1.5 text-sm flex items-center justify-between gap-4 transition-colors
			        ${item.disabled ? 'text-text-muted cursor-default' : 'text-text-main hover:bg-item-hover cursor-pointer'}
			        ${isSubOpen ? 'bg-item-hover' : ''}
			      `}
								onPointerEnter={(e) => requestChange(item.disabled ? null : i, e)}
								onClick={() => {
									if (!item.disabled) openNow(i)
								}}>
								<span className='flex items-center gap-2'>
									<span className='w-4 inline-flex justify-center' />
									{item.label}
								</span>
								<span className='text-text-muted text-xs'>▸</span>
							</button>
							{isSubOpen && (
								<div
									ref={submenuRef}
									onPointerEnter={cancelPending}
									className='absolute left-full top-0 -mt-1.5 min-w-48 bg-panel-glass backdrop-blur-md border border-panel-border rounded-lg shadow-xl py-1.5'>
									<MenuList items={item.submenu} onClose={onClose} />
								</div>
							)}
						</div>
					)
				}

				const handleClick = () => {
					if (item.disabled) return
					item.action?.()
					onClose()
				}

				return (
					<button
						key={i}
						className={`
	        w-full text-left px-4 py-1.5 text-sm flex items-center justify-between gap-4 transition-colors
	        ${item.disabled ? 'text-text-muted cursor-default' : 'text-text-main hover:bg-item-hover cursor-pointer'}
	        ${item.checked ? 'font-medium text-accent-main' : ''}
	      `}
						onPointerEnter={(e) => requestChange(null, e)}
						onClick={handleClick}>
						<span className='flex items-center gap-2'>
							<span className='w-4 inline-flex justify-center'>{item.checked ? '✓' : ''}</span>
							{item.label}
						</span>
						{item.shortcut && <span className='text-text-muted text-xs tracking-wider'>{item.shortcut}</span>}
					</button>
				)
			})}
		</div>
	)
}

interface DropdownMenuProps {
	label: string
	items: MenuItem[]
	isOpen: boolean
	onOpen: () => void
	onClose: () => void
	/** Hover while another menu is open — standard menubar hover-switching. */
	onHoverSwitch: () => void
}

const DropdownMenu: React.FC<DropdownMenuProps> = ({ label, items, isOpen, onOpen, onClose, onHoverSwitch }) => {
	const ref = useRef<HTMLDivElement>(null)

	useEffect(() => {
		const handleOutsideClick = (e: PointerEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) onClose()
		}
		if (isOpen) document.addEventListener('pointerdown', handleOutsideClick)
		return () => document.removeEventListener('pointerdown', handleOutsideClick)
	}, [isOpen, onClose])

	return (
		<div ref={ref} className='relative'>
			<button
				className={`px-3 py-1.5 text-sm rounded-md transition-all duration-200
          ${isOpen ? 'bg-item-active text-text-main shadow-sm' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}`}
				onClick={isOpen ? onClose : onOpen}
				onPointerEnter={(e) => {
					// Hover only opens while some menu is already open (handled by
					// the parent). Touch taps go through onClick instead, otherwise
					// the enter fired by the tap would open and the click re-close.
					if (!isOpen && e.pointerType !== 'touch') onHoverSwitch()
				}}>
				{label}
			</button>
			{isOpen && (
				<div className='absolute top-full left-0 mt-1 min-w-56 bg-panel-glass backdrop-blur-md border border-panel-border rounded-lg shadow-xl z-50 py-1.5'>
					<MenuList items={items} onClose={onClose} />
				</div>
			)}
		</div>
	)
}

const STANDARD_VIEWS = [
	{ label: 'Isometric', key: '7' },
	{ label: 'Top', key: '1' },
	{ label: 'Front', key: '2' },
	{ label: 'Right', key: '3' },
	{ label: 'Back', key: '4' },
	{ label: 'Left', key: '5' },
	{ label: 'Bottom', key: '6' },
]

export const MenuBar: React.FC = () => {
	const [openMenu, setOpenMenu] = useState<string | null>(null)
	const canUndo = useSceneStore(selectCanUndo)
	const canRedo = useSceneStore(selectCanRedo)
	const selection = useSceneStore((s) => s.selection)
	const hasGuides = useSceneStore((s) => Object.keys(s.model.guides ?? {}).length > 0)
	// Any hidden face/edge/instance in the OPEN context (Edit → Unhide → All).
	const hasHiddenInContext = useSceneStore((s) => hasHiddenEntities(getFocusModel(s.model, s.editingPath)))
	const hasCustomAxes = useSceneStore((s) => !!s.model.axes)
	const hasSelection = selection.ids.length > 0
	const hasInstanceSelected = selection.ids.some((id) => {
		const st = useSceneStore.getState()
		return !!getFocusModel(st.model, st.editingPath).componentInstances[id]
	})
	// Solid tools need exactly two root-level instances selected (recomputed on
	// every selection change; context open/close clears selection, so the
	// getState() read stays in sync — same pattern as hasInstanceSelected).
	const canRunSolidTools = selection.ids.length === 2 && getSolidToolPair() !== null
	const { renderStyle, viewOptions, toggleViewOption, setRenderStyle } = useUIStore()
	const currentView = useUIStore((s) => s.currentView)
	const isOrbitLocked = useUIStore((s) => s.isOrbitLocked)
	const cameraMode = useUIStore((s) => s.cameraMode)
	const fileName = useUIStore((s) => s.fileName)
	const hasUnsaved = useUIStore((s) => s.hasUnsavedChanges)
	const autosaveIssue = useUIStore((s) => s.autosaveIssue)
	const rightPanel = useUIStore((s) => s.rightPanel)
	const instructorVisible = useUIStore((s) => s.instructorVisible)
	const rightPanelChecked = (tab: typeof rightPanel.activeTab) => rightPanel.activeTab === tab && !rightPanel.collapsed

	const setCameraModeTo = useCallback(
		(mode: 'perspective' | 'orthographic') => {
			if (cameraMode === mode) return
			useUIStore.getState().setCameraMode(mode)
			// Switching to perspective while a named view is active clears it
			if (mode === 'perspective' && currentView !== 'Isometric') useUIStore.getState().setView('Isometric', 'perspective', false)
		},
		[cameraMode, currentView],
	)

	const toggleCameraMode = useCallback(() => {
		setCameraModeTo(cameraMode === 'perspective' ? 'orthographic' : 'perspective')
	}, [cameraMode, setCameraModeTo])

	const handleUndo = () => useSceneStore.getState().undo()
	const handleRedo = () => useSceneStore.getState().redo()

	const handleMakeGroup = useCallback(() => {
		const s = useSceneStore.getState()
		if (s.makeGroupAction()) s.pushToHistory('Make Group')
	}, [])

	const handleMakeComponent = useCallback(() => {
		void showPromptDialog({ title: 'Make Component', label: 'Component name', initial: 'Component', confirmLabel: 'Create' }).then((name) => {
			if (!name || !name.trim()) return
			const s = useSceneStore.getState()
			if (s.makeComponentAction(name.trim())) s.pushToHistory('Make Component')
		})
	}, [])

	const handleExplode = useCallback(() => {
		const s = useSceneStore.getState()
		if (s.explodeSelectedAction()) s.pushToHistory('Explode')
	}, [])

	const handleDeleteGuides = useCallback(() => {
		const s = useSceneStore.getState()
		if (Object.keys(s.model.guides).length === 0) return
		// Guides are root-only (P1.6) — clear directly on the root model.
		s.applyModel(clearGuides(s.model))
		s.pushToHistory('Delete Guides')
	}, [])

	const handleResetAxes = useCallback(() => {
		const s = useSceneStore.getState()
		if (!s.model.axes) return
		s.applyModel(clearModelAxes(s.model))
		s.pushToHistory('Reset Axes')
	}, [])

	const setView = useCallback((viewName: string) => {
		const viewMap: Record<string, Parameters<import('@/renderer/CameraController').CameraController['setView']>[0]> = {
			Isometric: 'isometric',
			Top: 'top',
			Front: 'front',
			Right: 'right',
			Back: 'back',
			Left: 'left',
			Bottom: 'bottom',
		}
		const vr = getViewportRenderer()
		if (!vr) return
		const key = viewMap[viewName] ?? 'isometric'
		const locked = key !== 'isometric'
		vr.setView(key)
		useUIStore.getState().setView(viewName, locked ? 'orthographic' : 'perspective', locked)
	}, [])

	const zoomExtents = useCallback(() => {
		getViewportRenderer()?.cameraController.zoomExtents(null)
	}, [])

	// Escape closes the open menu — capture phase + stopPropagation so the
	// global tool-shortcut handler (Viewport) doesn't also act on the key
	// while the menu owns it (same ownership rule as ContextMenu / modals).
	useEffect(() => {
		if (openMenu === null) return
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return
			e.stopPropagation()
			setOpenMenu(null)
		}
		window.addEventListener('keydown', handleKeyDown, true)
		return () => window.removeEventListener('keydown', handleKeyDown, true)
	}, [openMenu])

	// Warn before leaving the page with unsaved changes
	useEffect(() => {
		if (!hasUnsaved) return
		const handler = (e: BeforeUnloadEvent) => {
			e.preventDefault()
			e.returnValue = ''
		}
		window.addEventListener('beforeunload', handler)
		return () => window.removeEventListener('beforeunload', handler)
	}, [hasUnsaved])

	const menus: Array<{ id: string; label: string; items: MenuItem[] }> = [
		{
			id: 'file',
			label: 'File',
			items: [
				// No Ctrl+N label — browsers reserve that shortcut.
				{ label: 'New', action: newModel },
				{ label: 'Open…', action: () => void openModelFile() },
				{ separator: true },
				{ label: 'Save', shortcut: 'Ctrl+S', action: saveModel },
				{ label: 'Save As…', action: saveModelAs },
				{ separator: true },
				{
					label: 'Import',
					submenu: [
						{ label: 'STL (.stl)', action: () => void importForeignFile(undefined, '.stl') },
						{ label: 'OBJ (.obj)', action: () => void importForeignFile(undefined, '.obj') },
						{ label: 'FBX (.fbx)', action: () => void importForeignFile(undefined, '.fbx') },
						{ label: 'glTF (.glb, .gltf)', action: () => void importForeignFile(undefined, '.glb,.gltf') },
						{ label: 'SVG (.svg)', action: () => void importForeignFile(undefined, '.svg') },
					],
				},
				{
					label: 'Export',
					submenu: [
						{ label: 'STL (.stl)', action: () => void exportSTL() },
						{ label: 'OBJ (.obj)', action: () => void exportOBJ() },
						{ label: 'glTF (.glb)', action: () => void exportGLB() },
						{ label: 'PNG Image (.png)', action: exportPNG },
						{ label: 'SVG Vector (.svg)', action: () => void exportSVG() },
					],
				},
			],
		},
		{
			id: 'edit',
			label: 'Edit',
			items: [
				{ label: 'Undo', shortcut: 'Ctrl+Z', action: handleUndo, disabled: !canUndo },
				{ label: 'Redo', shortcut: 'Ctrl+Shift+Z', action: handleRedo, disabled: !canRedo },
				{ separator: true },
				// Internal clipboard (P3.3) — Paste attaches the copy to the Move
				// tool at a small offset; Paste In Place restores exact coordinates.
				{ label: 'Cut', shortcut: 'Ctrl+X', action: () => cutSelection(), disabled: !hasSelection },
				{ label: 'Copy', shortcut: 'Ctrl+C', action: () => copySelectionToClipboard(), disabled: !hasSelection },
				{ label: 'Paste', shortcut: 'Ctrl+V', action: () => pasteClipboard({ inPlace: false }), disabled: !hasClipboardContent() },
				{ label: 'Paste In Place', shortcut: 'Ctrl+Shift+V', action: () => pasteClipboard({ inPlace: true }), disabled: !hasClipboardContent() },
				{ separator: true },
				{
					label: 'Select All',
					shortcut: 'Ctrl+A',
					action: () => {
						// Skips hidden / invisible-layer / locked-tag entities (P3.4)
						// and applies to the open edit context.
						const s = useSceneStore.getState()
						s.setSelection(collectSelectableIds(getFocusModel(s.model, s.editingPath)))
					},
				},
				{ label: 'Select None', shortcut: 'Escape', action: () => useSceneStore.getState().clearSelection() },
				{ separator: true },
				// Hide / Unhide (P3.4)
				{ label: 'Hide', action: () => hideSelection(), disabled: !hasSelection },
				{
					label: 'Unhide',
					submenu: [
						{ label: 'Last', action: () => unhideLast(), disabled: !hasLastHidden() },
						{ label: 'All', action: () => unhideAll(), disabled: !hasHiddenInContext },
					],
				},
				{ separator: true },
				{ label: 'Make Group', shortcut: 'G', action: handleMakeGroup, disabled: !hasSelection },
				{ label: 'Make Component…', action: handleMakeComponent, disabled: !hasSelection },
				{ label: 'Explode', action: handleExplode, disabled: !hasInstanceSelected },
				{ separator: true },
				{
					label: 'Delete',
					shortcut: 'Delete',
					action: () => {
						const store = useSceneStore.getState()
						if (store.selection.ids.length > 0) {
							store.removeEntitiesAction(store.selection.ids)
							store.clearSelection()
							store.pushToHistory('Delete')
						}
					},
				},
				{ label: 'Delete Guides', action: handleDeleteGuides, disabled: !hasGuides },
				{ separator: true },
				{ label: 'Soften/Smooth Edges', action: () => useUIStore.getState().openRightPanelTab('soften') },
			],
		},
		{
			id: 'view',
			label: 'View',
			items: [
				{ label: 'Axes', checked: viewOptions.axes, action: () => toggleViewOption('axes') },
				{ label: 'Ground Plane / Grid', checked: viewOptions.groundPlane, action: () => toggleViewOption('groundPlane') },
				{ label: 'Edges', checked: viewOptions.edgesVisible, action: () => toggleViewOption('edgesVisible') },
				{ label: 'Hidden Geometry', checked: viewOptions.hiddenGeometry, action: () => toggleViewOption('hiddenGeometry') },
				{ label: 'Shadows', checked: viewOptions.shadows, action: () => toggleViewOption('shadows') },
				{ label: 'Sky Background', checked: viewOptions.skyBackground, action: () => toggleViewOption('skyBackground') },
				{ separator: true },
				{ label: 'Section Planes', checked: viewOptions.sectionPlanes, action: () => toggleViewOption('sectionPlanes') },
				{ label: 'Section Cuts', checked: viewOptions.sectionCuts, action: () => toggleViewOption('sectionCuts') },
				{ separator: true },
				// All six render styles (P3.8) — kept in sync with the Styles panel
				// through the single uiStore.renderStyle source of truth.
				{ label: 'Face Style: Shaded', checked: renderStyle === 'shaded', action: () => setRenderStyle('shaded') },
				{ label: 'Face Style: Wireframe', checked: renderStyle === 'wireframe', action: () => setRenderStyle('wireframe') },
				{ label: 'Face Style: Hidden Line', checked: renderStyle === 'hiddenLine', action: () => setRenderStyle('hiddenLine') },
				{ label: 'Face Style: Monochrome', checked: renderStyle === 'monochrome', action: () => setRenderStyle('monochrome') },
				{ label: 'Face Style: X-Ray', checked: renderStyle === 'xray', action: () => setRenderStyle('xray') },
				{ label: 'Face Style: Color by Tag', checked: renderStyle === 'colorbytag', action: () => setRenderStyle('colorbytag') },
				{ separator: true },
				{ label: 'Zoom Extents', shortcut: 'Shift+Z', action: zoomExtents },
			],
		},
		{
			id: 'camera',
			label: 'Camera',
			items: [
				{
					label: 'Perspective',
					shortcut: 'K',
					checked: cameraMode === 'perspective',
					action: () => setCameraModeTo('perspective'),
				},
				{
					label: 'Orthographic',
					shortcut: 'K',
					checked: cameraMode === 'orthographic',
					action: () => setCameraModeTo('orthographic'),
				},
				{ separator: true },
				...STANDARD_VIEWS.map((v) => ({
					label: v.label,
					shortcut: `Num ${v.key}`,
					checked: currentView === v.label,
					action: () => setView(v.label),
				})),
				{ separator: true },
				{ label: 'Orbit', shortcut: 'O', action: () => getToolManager()?.setActiveTool('orbit') },
				{ label: 'Pan', shortcut: 'H', action: () => getToolManager()?.setActiveTool('pan') },
				{ label: 'Zoom Window', action: () => getToolManager()?.setActiveTool('zoomwindow') },
				{ label: 'Zoom Extents', shortcut: 'Shift+Z', action: zoomExtents },
				{ separator: true },
				{ label: 'Position Camera', action: () => getToolManager()?.setActiveTool('positioncamera') },
				{ label: 'Look Around', action: () => getToolManager()?.setActiveTool('lookaround') },
				{ label: 'Walk', action: () => getToolManager()?.setActiveTool('walk') },
			],
		},
		{
			id: 'draw',
			label: 'Draw',
			items: [
				{ label: 'Line', shortcut: 'L', action: () => getToolManager()?.setActiveTool('line') },
				{ label: 'Freehand', action: () => getToolManager()?.setActiveTool('freehand') },
				{ separator: true },
				{ label: '2 Point Arc', shortcut: 'A', action: () => getToolManager()?.setActiveTool('arc') },
				{ label: 'Arc', action: () => getToolManager()?.setActiveTool('arccenter') },
				{ label: 'Pie', action: () => getToolManager()?.setActiveTool('pie') },
				{ separator: true },
				{ label: 'Rectangle', shortcut: 'R', action: () => getToolManager()?.setActiveTool('rectangle') },
				{ label: 'Rotated Rectangle', action: () => getToolManager()?.setActiveTool('rotatedrectangle') },
				{ label: 'Circle', shortcut: 'C', action: () => getToolManager()?.setActiveTool('circle') },
				{ label: 'Polygon', action: () => getToolManager()?.setActiveTool('polygon') },
			],
		},
		{
			id: 'tools',
			label: 'Tools',
			items: [
				{ label: 'Select', shortcut: 'Space', action: () => getToolManager()?.setActiveTool('select') },
				{ label: 'Eraser', shortcut: 'E', action: () => getToolManager()?.setActiveTool('eraser') },
				{ label: 'Paint Bucket', shortcut: 'B', action: () => getToolManager()?.setActiveTool('paint') },
				{ separator: true },
				{ label: 'Push/Pull', shortcut: 'P', action: () => getToolManager()?.setActiveTool('pushpull') },
				{ label: 'Follow Me', action: () => getToolManager()?.setActiveTool('followme') },
				{ label: 'Move', shortcut: 'M', action: () => getToolManager()?.setActiveTool('move') },
				{ label: 'Rotate', shortcut: 'Q', action: () => getToolManager()?.setActiveTool('rotate') },
				{ label: 'Scale', shortcut: 'S', action: () => getToolManager()?.setActiveTool('scale') },
				{ label: 'Offset', shortcut: 'F', action: () => getToolManager()?.setActiveTool('offset') },
				{ separator: true },
				{ label: 'Tape Measure', shortcut: 'T', action: () => getToolManager()?.setActiveTool('tapemeasure') },
				{ label: 'Protractor', action: () => getToolManager()?.setActiveTool('protractor') },
				{ label: 'Dimension', action: () => getToolManager()?.setActiveTool('dimension') },
				{ label: 'Text', action: () => getToolManager()?.setActiveTool('text') },
				{ label: '3D Text', action: () => getToolManager()?.setActiveTool('threedtext') },
				{ label: 'Section Plane', action: () => getToolManager()?.setActiveTool('sectionplane') },
				{ separator: true },
				{
					label: 'Solid Tools',
					submenu: [
						{ label: 'Union', action: () => void runSolidTool('union'), disabled: !canRunSolidTools },
						{ label: 'Subtract', action: () => void runSolidTool('subtract'), disabled: !canRunSolidTools },
						{ label: 'Trim', action: () => void runSolidTool('trim'), disabled: !canRunSolidTools },
						{ label: 'Intersect', action: () => void runSolidTool('intersect'), disabled: !canRunSolidTools },
					],
				},
				{ separator: true },
				{ label: 'Axes', action: () => getToolManager()?.setActiveTool('axes') },
				{ label: 'Reset Axes', action: handleResetAxes, disabled: !hasCustomAxes },
			],
		},
		{
			id: 'window',
			label: 'Window',
			// P3.1: each item focuses its RightPanel tab (expanding a collapsed
			// panel); the checkmark reflects the active tab. Styles (P3.8) and
			// Components (P3.9) are real tabs now.
			items: [
				{ label: 'Entity Info', checked: rightPanelChecked('info'), action: () => useUIStore.getState().openRightPanelTab('info') },
				{ label: 'Materials', checked: rightPanelChecked('materials'), action: () => useUIStore.getState().openRightPanelTab('materials') },
				{ label: 'Tags', checked: rightPanelChecked('tags'), action: () => useUIStore.getState().openRightPanelTab('tags') },
				{ label: 'Scenes', checked: rightPanelChecked('scenes'), action: () => useUIStore.getState().openRightPanelTab('scenes') },
				{ label: 'Outliner', checked: rightPanelChecked('outliner'), action: () => useUIStore.getState().openRightPanelTab('outliner') },
				{ label: 'Soften Edges', checked: rightPanelChecked('soften'), action: () => useUIStore.getState().openRightPanelTab('soften') },
				{ label: 'Styles', checked: rightPanelChecked('styles'), action: () => useUIStore.getState().openRightPanelTab('styles') },
				{ label: 'Components', checked: rightPanelChecked('components'), action: () => useUIStore.getState().openRightPanelTab('components') },
				{ separator: true },
				{ label: 'Model Info…', action: () => useUIStore.getState().setModelInfoOpen(true) },
				{ separator: true },
				// P3.10: Instructor tool-help card toggle + shortcut reference.
				{ label: 'Instructor', checked: instructorVisible, action: () => useUIStore.getState().toggleInstructor() },
				{ label: 'Keyboard Shortcuts…', action: () => useUIStore.getState().setShortcutsOpen(true) },
			],
		},
	]

	return (
		<div className='flex items-center h-10 px-3 gap-1 shrink-0 select-none bg-panel-bg border-b border-panel-border z-50'>
			{/* Logo */}
			<div className='flex items-center gap-2.5 mr-4'>
				<img src='/logo.svg' alt='ThreeMesh logo' className='w-6 h-6' />
				<span className='text-text-main font-semibold text-sm tracking-wide max-w-48 truncate' title={fileName}>
					{fileName}
				</span>
				{hasUnsaved && (
					<span className='text-accent-main text-xs ml-1' title='Unsaved changes'>
						●
					</span>
				)}
				{autosaveIssue && (
					<span
						role='status'
						className='text-red-400 text-[10px] ml-1 whitespace-nowrap'
						title={AUTOSAVE_MESSAGES[autosaveIssue]}>
						{autosaveIssue === 'write' ? 'Autosave failed' : 'Autosave paused'}
						<span className='sr-only'>{AUTOSAVE_MESSAGES[autosaveIssue]}</span>
					</span>
				)}
			</div>

			{/* Menus */}
			{menus.map((menu) => (
				<DropdownMenu
					key={menu.id}
					label={menu.label}
					items={menu.items}
					isOpen={openMenu === menu.id}
					onOpen={() => setOpenMenu(menu.id)}
					onClose={() => setOpenMenu(null)}
					// First menu opens on click; while any menu is open, hovering a
					// different top-level button switches instantly.
					onHoverSwitch={() => setOpenMenu((cur) => (cur === null ? cur : menu.id))}
				/>
			))}

			<div className='flex-1' />

			{/* Undo/Redo */}
			<div className='flex items-center gap-0.5 bg-item-hover rounded-md border border-panel-border mr-3'>
				<button
					className={`px-2.5 py-1.5 rounded-md transition-colors ${canUndo ? 'text-text-main hover:bg-item-active' : 'text-text-muted opacity-50 cursor-not-allowed'}`}
					onClick={handleUndo}
					disabled={!canUndo}
					title='Undo (Ctrl+Z)'>
					<Undo2 size={15} />
				</button>
				<button
					className={`px-2.5 py-1.5 rounded-md transition-colors ${canRedo ? 'text-text-main hover:bg-item-active' : 'text-text-muted opacity-50 cursor-not-allowed'}`}
					onClick={handleRedo}
					disabled={!canRedo}
					title='Redo (Ctrl+Shift+Z)'>
					<Redo2 size={15} />
				</button>
			</div>

			{/* View selector */}
			<div className='flex items-center gap-1.5 text-text-muted text-xs px-3 border-l border-panel-border'>
				{isOrbitLocked && (
					<span title='Orbit locked — orthographic view' className='text-accent-main'>
						⊕
					</span>
				)}
				<span className='font-medium'>{currentView}</span>
				<button
					onClick={toggleCameraMode}
					title={`Switch to ${cameraMode === 'perspective' ? 'Orthographic' : 'Perspective'} (K)`}
					className='ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium border transition-colors border-panel-border hover:border-accent-main hover:text-accent-main text-text-muted'>
					{cameraMode === 'perspective' ? 'PERSPECTIVE' : 'ORTHOGRAPHIC'}
				</button>
			</div>

			{/* Help */}
			<button className='p-1.5 rounded-md text-text-muted hover:text-text-main hover:bg-item-hover transition-colors ml-1' title='Help'>
				<HelpCircle size={15} />
			</button>
		</div>
	)
}
