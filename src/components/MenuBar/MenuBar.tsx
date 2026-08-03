import React, { useState, useEffect, useRef, useCallback } from 'react'
import { Undo2, Redo2, HelpCircle } from 'lucide-react'
import { useSceneStore, selectCanUndo, selectCanRedo } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { getToolManager, getViewportRenderer } from '@/utils/globals'

interface MenuItem {
	label?: string
	shortcut?: string
	action?: () => void
	submenu?: MenuItem[]
	separator?: boolean
	disabled?: boolean
	checked?: boolean
}

interface MenuItemProps {
	item: MenuItem
	onClose: () => void
}

const MenuItemComp: React.FC<MenuItemProps> = ({ item, onClose }) => {
	if (item.separator) return <div className='h-px bg-panel-border my-1 mx-2' />

	const handleClick = () => {
		if (item.disabled) return
		item.action?.()
		onClose()
	}

	return (
		<button
			className={`
        w-full text-left px-4 py-1.5 text-sm flex items-center justify-between gap-4 transition-colors
        ${item.disabled ? 'text-text-muted cursor-default' : 'text-text-main hover:bg-item-hover cursor-pointer'}
        ${item.checked ? 'font-medium text-accent-main' : ''}
      `}
			onClick={handleClick}>
			<span className='flex items-center gap-2'>
				<span className='w-4 inline-flex justify-center'>{item.checked ? '✓' : ''}</span>
				{item.label}
			</span>
			{item.shortcut && <span className='text-text-muted text-xs tracking-wider'>{item.shortcut}</span>}
		</button>
	)
}

interface DropdownMenuProps {
	label: string
	items: MenuItem[]
	isOpen: boolean
	onOpen: () => void
	onClose: () => void
}

const DropdownMenu: React.FC<DropdownMenuProps> = ({ label, items, isOpen, onOpen, onClose }) => {
	const ref = useRef<HTMLDivElement>(null)

	useEffect(() => {
		const handleOutsideClick = (e: MouseEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) onClose()
		}
		if (isOpen) document.addEventListener('mousedown', handleOutsideClick)
		return () => document.removeEventListener('mousedown', handleOutsideClick)
	}, [isOpen, onClose])

	return (
		<div ref={ref} className='relative'>
			<button
				className={`px-3 py-1.5 text-sm rounded-md transition-all duration-200
          ${isOpen ? 'bg-item-active text-text-main shadow-sm' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}`}
				onClick={isOpen ? onClose : onOpen}>
				{label}
			</button>
			{isOpen && (
				<div className='absolute top-full left-0 mt-1 min-w-56 bg-panel-glass backdrop-blur-md border border-panel-border rounded-lg shadow-xl z-50 py-1.5'>
					{items.map((item, i) => (
						<MenuItemComp key={i} item={item} onClose={onClose} />
					))}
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
	const { renderStyle, viewOptions, toggleViewOption, setRenderStyle } = useUIStore()
	const currentView = useUIStore((s) => s.currentView)
	const isOrbitLocked = useUIStore((s) => s.isOrbitLocked)
	const cameraMode = useUIStore((s) => s.cameraMode)
	const fileName = useUIStore((s) => s.fileName)
	const hasUnsaved = useUIStore((s) => s.hasUnsavedChanges)

	const toggleCameraMode = useCallback(() => {
		const next = cameraMode === 'perspective' ? 'orthographic' : 'perspective'
		useUIStore.getState().setCameraMode(next)
		// Switching to perspective while a named view is active clears it
		if (next === 'perspective' && currentView !== 'Isometric') useUIStore.getState().setView('Isometric', 'perspective', false)
	}, [cameraMode, currentView])

	const handleUndo = () => useSceneStore.getState().undo()
	const handleRedo = () => useSceneStore.getState().redo()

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

	const exportFile = useCallback((format: string) => {
		const model = useSceneStore.getState().model
		const json = JSON.stringify(model, null, 2)
		const blob = new Blob([json], { type: 'application/json' })
		const url = URL.createObjectURL(blob)
		const a = document.createElement('a')
		a.href = url
		a.download = `model.${format}`
		a.click()
		URL.revokeObjectURL(url)
	}, [])

	const importFile = useCallback(() => {
		const input = document.createElement('input')
		input.type = 'file'
		input.accept = '.json'
		input.onchange = async (e: Event) => {
			const file = (e.target as HTMLInputElement).files?.[0]
			if (!file) return
			const text = await file.text()
			try {
				const model = JSON.parse(text)
				useSceneStore.getState().loadModel(model)
				useUIStore.getState().setFileName(file.name.replace(/\.[^.]+$/, ''))
				useUIStore.getState().markSaved()
			} catch {
				alert('Failed to import file. Invalid format.')
			}
		}
		input.click()
	}, [])

	const menus: Array<{ id: string; label: string; items: MenuItem[] }> = [
		{
			id: 'file',
			label: 'File',
			items: [
				{
					label: 'New',
					shortcut: 'Ctrl+N',
					action: () => {
						useSceneStore.getState().resetModel()
						useUIStore.getState().setFileName('Untitled')
					},
				},
				{ separator: true },
				{ label: 'Import...', action: importFile },
				{ separator: true },
				{ label: 'Export as JSON', action: () => exportFile('json') },
				{ label: 'Export as OBJ', action: () => exportFile('obj'), disabled: true },
				{ label: 'Export as GLTF', action: () => exportFile('gltf'), disabled: true },
				{ label: 'Export as STL', action: () => exportFile('stl'), disabled: true },
			],
		},
		{
			id: 'edit',
			label: 'Edit',
			items: [
				{ label: 'Undo', shortcut: 'Ctrl+Z', action: handleUndo, disabled: !canUndo },
				{ label: 'Redo', shortcut: 'Ctrl+Shift+Z', action: handleRedo, disabled: !canRedo },
				{ separator: true },
				{
					label: 'Select All',
					shortcut: 'Ctrl+A',
					action: () => {
						const { model } = useSceneStore.getState()
						useSceneStore.getState().setSelection([...Object.keys(model.faces), ...Object.keys(model.edges)])
					},
				},
				{ label: 'Select None', shortcut: 'Escape', action: () => useSceneStore.getState().clearSelection() },
				{ separator: true },
				{
					label: 'Delete',
					shortcut: 'Delete',
					action: () => {
						const store = useSceneStore.getState()
						if (store.selection.ids.length > 0) {
							store.pushToHistory('Delete')
							store.removeEntitiesAction(store.selection.ids)
							store.clearSelection()
						}
					},
				},
			],
		},
		{
			id: 'view',
			label: 'View',
			items: [
				{ label: 'Axes', checked: viewOptions.axes, action: () => toggleViewOption('axes') },
				{ label: 'Ground Plane / Grid', checked: viewOptions.groundPlane, action: () => toggleViewOption('groundPlane') },
				{ label: 'Edges', checked: viewOptions.edgesVisible, action: () => toggleViewOption('edgesVisible') },
				{ label: 'Shadows', checked: viewOptions.shadows, action: () => toggleViewOption('shadows') },
				{ label: 'Sky Background', checked: viewOptions.skyBackground, action: () => toggleViewOption('skyBackground') },
				{ separator: true },
				{ label: 'Face Style: Shaded', checked: renderStyle === 'shaded', action: () => setRenderStyle('shaded') },
				{ label: 'Face Style: Wireframe', checked: renderStyle === 'wireframe', action: () => setRenderStyle('wireframe') },
				{ label: 'Face Style: X-Ray', checked: renderStyle === 'xray', action: () => setRenderStyle('xray') },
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
					action: toggleCameraMode,
				},
				{
					label: 'Orthographic',
					shortcut: 'K',
					checked: cameraMode === 'orthographic',
					action: toggleCameraMode,
				},
				{ separator: true },
				...STANDARD_VIEWS.map((v) => ({
					label: v.label,
					shortcut: `Num ${v.key}`,
					checked: currentView === v.label,
					action: () => setView(v.label),
				})),
			],
		},
		{
			id: 'draw',
			label: 'Draw',
			items: [
				{ label: 'Line', shortcut: 'L', action: () => getToolManager()?.setActiveTool('line') },
				{ label: 'Arc', shortcut: 'A', action: () => getToolManager()?.setActiveTool('arc') },
				{ label: 'Rectangle', shortcut: 'R', action: () => getToolManager()?.setActiveTool('rectangle') },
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
				{ label: 'Move', shortcut: 'M', action: () => getToolManager()?.setActiveTool('move') },
				{ label: 'Rotate', shortcut: 'Q', action: () => getToolManager()?.setActiveTool('rotate') },
				{ label: 'Scale', shortcut: 'S', action: () => getToolManager()?.setActiveTool('scale') },
				{ label: 'Offset', shortcut: 'F', action: () => getToolManager()?.setActiveTool('offset') },
				{ separator: true },
				{ label: 'Tape Measure', shortcut: 'T', action: () => getToolManager()?.setActiveTool('tapemeasure') },
				{ label: 'Orbit', shortcut: 'O', action: () => getToolManager()?.setActiveTool('orbit') },
			],
		},
		{
			id: 'window',
			label: 'Window',
			items: [
				{ label: 'Entity Info', action: () => useUIStore.getState().togglePanel('entityInfo') },
				{ label: 'Materials', action: () => useUIStore.getState().togglePanel('materials') },
				{ label: 'Tags', action: () => useUIStore.getState().togglePanel('tags') },
				{ label: 'Scenes', action: () => useUIStore.getState().togglePanel('scenes') },
				{ label: 'Outliner', action: () => useUIStore.getState().togglePanel('outliner') },
				{ label: 'Styles', action: () => useUIStore.getState().togglePanel('styles') },
			],
		},
	]

	return (
		<div className='flex items-center h-10 px-3 gap-1 shrink-0 select-none bg-panel-bg border-b border-panel-border z-50'>
			{/* Logo */}
			<div className='flex items-center gap-2.5 mr-4'>
				<img src='/logo.svg' alt='ThreeMesh logo' className='w-6 h-6' />
				<span className='text-text-main font-semibold text-sm tracking-wide'>ThreeMesh</span>
				{hasUnsaved && <span className='text-accent-main text-xs ml-1'>●</span>}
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
