import React, { useCallback, useEffect, useRef, useState } from 'react'
import { MousePointer2, Eraser, Paintbrush, Pencil, Circle, Square, Move, RotateCcw, Maximize2, Route, Ruler, Scissors, Type, Orbit, Hand, ZoomIn, Eye, Footprints, PersonStanding } from 'lucide-react'
import { useToolStore } from '@/store/toolStore'
import type { ToolId } from '@/types'
import { getToolManager } from '@/utils/globals'

interface ToolSpec {
	id: ToolId
	icon: React.ReactNode
	label: string
	shortcut?: string
}

interface ToolButtonProps {
	toolId: ToolId
	icon: React.ReactNode
	label: string
	shortcut?: string
	active: boolean
	onClick: (id: ToolId) => void
}

const ToolButton: React.FC<ToolButtonProps> = ({ toolId, icon, label, shortcut, active, onClick }) => (
	<button
		title={shortcut ? `${label} (${shortcut})` : label}
		onClick={() => onClick(toolId)}
		className={`
      w-9 h-9 flex items-center justify-center rounded-lg
      transition-all duration-200 group relative
      ${active ? 'bg-accent-glass text-accent-main shadow-[inset_0_0_0_1px_var(--color-accent-main)]' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}
    `}>
		<span className='w-5 h-5 flex items-center justify-center'>{icon}</span>
		{/* Tooltip */}
		<span
			className='absolute left-full ml-3 px-2.5 py-1.5 bg-panel-glass backdrop-blur-md border border-panel-border text-text-main text-xs rounded-md whitespace-nowrap
                     opacity-0 pointer-events-none group-hover:opacity-100 transition-opacity z-50 shadow-panel'>
			{label}
			{shortcut && <span className='ml-1.5 text-text-muted font-mono'>({shortcut})</span>}
		</span>
	</button>
)

/**
 * FlyoutSlot — one toolbar slot shared by several tool variants. A quick
 * click activates the slot's face variant; click-hold (or clicking the
 * corner triangle) reveals the variants; the last-used variant becomes the
 * slot's face. The face also follows activations from the menu/shortcuts.
 */
const FlyoutSlot: React.FC<{ variants: ToolSpec[]; activeTool: ToolId; onClick: (id: ToolId) => void }> = ({ variants, activeTool, onClick }) => {
	const [faceId, setFaceId] = useState<ToolId>(variants[0].id)
	const [open, setOpen] = useState(false)
	const holdTimer = useRef<number | null>(null)
	const suppressClick = useRef(false)

	// Any activation of a slot variant (toolbar, menu or shortcut) becomes
	// the slot's face.
	useEffect(() => {
		if (variants.some((v) => v.id === activeTool)) setFaceId(activeTool)
	}, [activeTool, variants])

	const face = variants.find((v) => v.id === faceId) ?? variants[0]
	const active = variants.some((v) => v.id === activeTool)

	const clearHold = () => {
		if (holdTimer.current !== null) {
			window.clearTimeout(holdTimer.current)
			holdTimer.current = null
		}
	}
	useEffect(() => clearHold, [])

	const openFlyout = () => {
		suppressClick.current = true
		setOpen(true)
	}

	const select = (id: ToolId) => {
		setFaceId(id)
		setOpen(false)
		onClick(id)
	}

	return (
		<div className='relative'>
			<button
				title={face.shortcut ? `${face.label} (${face.shortcut})` : face.label}
				// P4.3: pointer events so press-and-hold works with touch too
				// (compat mousedown only fires AFTER a tap ends, so a touch
				// hold would never start the timer with mouse handlers).
				onPointerDown={(e) => {
					// Primary button/touch only — a right-button hold must not
					// arm suppressClick (its flyout path is onContextMenu).
					if (e.button !== 0) return
					clearHold()
					holdTimer.current = window.setTimeout(openFlyout, 350)
				}}
				onPointerUp={clearHold}
				onPointerLeave={clearHold}
				onPointerCancel={clearHold}
				// Right-click opens the variant selector (and suppresses the
				// browser context menu — also covers touch long-press). No
				// suppressClick here: contextmenu fires no click event, so the
				// flag would linger and swallow the NEXT left click.
				onContextMenu={(e) => {
					e.preventDefault()
					clearHold()
					setOpen(true)
				}}
				onClick={() => {
					if (suppressClick.current) {
						suppressClick.current = false
						return
					}
					onClick(face.id)
				}}
				className={`
          w-9 h-9 flex items-center justify-center rounded-lg
          transition-all duration-200 group relative
          ${active ? 'bg-accent-glass text-accent-main shadow-[inset_0_0_0_1px_var(--color-accent-main)]' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}
        `}>
				<span className='w-5 h-5 flex items-center justify-center'>{face.icon}</span>
				{/* Corner triangle — flyout indicator + direct open target */}
				<span
					onPointerDown={(e) => {
						e.stopPropagation()
						if (e.button !== 0) return
						openFlyout()
					}}
					className='absolute bottom-[3px] right-[3px] w-0 h-0 border-l-[5px] border-l-transparent border-b-[5px] border-b-current opacity-50'
				/>
				{/* Tooltip (hidden while the flyout is open) */}
				{!open && (
					<span
						className='absolute left-full ml-3 px-2.5 py-1.5 bg-panel-glass backdrop-blur-md border border-panel-border text-text-main text-xs rounded-md whitespace-nowrap
                       opacity-0 pointer-events-none group-hover:opacity-100 transition-opacity z-50 shadow-panel'>
						{face.label}
						{face.shortcut && <span className='ml-1.5 text-text-muted font-mono'>({face.shortcut})</span>}
					</span>
				)}
			</button>
			{open && (
				<>
					{/* Click-away layer */}
					<div className='fixed inset-0 z-40' onPointerDown={() => setOpen(false)} />
					<div className='absolute left-full top-0 ml-1.5 z-50 flex items-center gap-0.5 p-1 bg-panel-bg border border-panel-border rounded-lg shadow-panel'>
						{variants.map((v) => (
							<button
								key={v.id}
								title={v.shortcut ? `${v.label} (${v.shortcut})` : v.label}
								onClick={() => select(v.id)}
								className={`
                  h-8 px-2 flex items-center gap-1.5 rounded-md whitespace-nowrap text-xs
                  transition-colors duration-150
                  ${activeTool === v.id ? 'bg-accent-glass text-accent-main' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}
                `}>
								<span className='w-4.5 h-4.5 flex items-center justify-center'>{v.icon}</span>
								<span>{v.label}</span>
							</button>
						))}
					</div>
				</>
			)}
		</div>
	)
}

const Divider: React.FC = () => <div className='w-6 h-px bg-panel-border mx-auto my-2' />

// ─── Icons for tools without a lucide equivalent ─────────────────────────────

const ArcIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<path d='M2 14 Q8 2 14 14' />
	</svg>
)

const CenterArcIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<path d='M13 3 A 10 10 0 0 1 3 13' />
		<circle cx='3' cy='3' r='0.9' fill='currentColor' stroke='none' />
		<path d='M3 3 L12.2 3.8 M3 3 L3.8 12.2' strokeDasharray='1.6 1.6' strokeWidth='1' />
	</svg>
)

const PieIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<path d='M3 13 L3 4 A 9 9 0 0 1 12 13 Z' />
	</svg>
)

const RotatedRectIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<rect x='4.2' y='4.2' width='7.6' height='7.6' transform='rotate(30 8 8)' />
	</svg>
)

const FreehandIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<path d='M2 12 C4 6, 6 4, 8 7 S11 13, 14 5' />
	</svg>
)

const PolygonIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<polygon points='8,2 14,6 12,13 4,13 2,6' />
	</svg>
)

const DimensionIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<line x1='2.5' y1='3' x2='2.5' y2='13' />
		<line x1='13.5' y1='3' x2='13.5' y2='13' />
		<line x1='2.5' y1='8' x2='13.5' y2='8' />
		<path d='M5 6 L2.5 8 L5 10 M11 6 L13.5 8 L11 10' strokeWidth='1' />
	</svg>
)

const ThreeDTextIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<path d='M2 5.5 L2 3.5 L9 3.5 L9 5.5 M5.5 3.5 L5.5 12.5 M4 12.5 L7 12.5' />
		<path d='M10.5 6.5 Q13.5 6.5 13.5 9.5 Q13.5 12.5 10.5 12.5' strokeWidth='1.2' />
	</svg>
)

const ProtractorIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<path d='M14 12 A 6.5 6.5 0 1 0 2 12 Z' />
		<line x1='8' y1='12' x2='11.5' y2='6' strokeWidth='1' />
		<circle cx='8' cy='12' r='0.9' fill='currentColor' stroke='none' />
	</svg>
)

const PushPullIcon = (
	<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
		<rect x='3' y='6' width='10' height='4' />
		<line x1='8' y1='2' x2='8' y2='6' />
		<line x1='5' y1='3' x2='8' y2='2' />
		<line x1='11' y1='3' x2='8' y2='2' />
	</svg>
)

export const Toolbar: React.FC = () => {
	const activeTool = useToolStore((s) => s.activeTool)

	const handleToolClick = useCallback((toolId: ToolId) => {
		getToolManager()?.setActiveTool(toolId)
	}, [])

	type Slot = ToolSpec | { variants: ToolSpec[] } | 'divider'

	const tools: Slot[] = [
		// Selection & editing
		{ id: 'select', icon: <MousePointer2 size={18} strokeWidth={1.5} />, label: 'Select', shortcut: 'Space' },
		{ id: 'eraser', icon: <Eraser size={18} strokeWidth={1.5} />, label: 'Eraser', shortcut: 'E' },
		{ id: 'paint', icon: <Paintbrush size={18} strokeWidth={1.5} />, label: 'Paint Bucket', shortcut: 'B' },
		'divider',
		// Drawing
		{
			variants: [
				{ id: 'line', icon: <Pencil size={18} strokeWidth={1.5} />, label: 'Line', shortcut: 'L' },
				{ id: 'freehand', icon: FreehandIcon, label: 'Freehand' },
			],
		},
		{
			variants: [
				{ id: 'arc', icon: ArcIcon, label: '2 Point Arc', shortcut: 'A' },
				{ id: 'arccenter', icon: CenterArcIcon, label: 'Arc' },
				{ id: 'pie', icon: PieIcon, label: 'Pie' },
			],
		},
		{
			variants: [
				{ id: 'rectangle', icon: <Square size={18} strokeWidth={1.5} />, label: 'Rectangle', shortcut: 'R' },
				{ id: 'rotatedrectangle', icon: RotatedRectIcon, label: 'Rotated Rectangle' },
			],
		},
		{ id: 'circle', icon: <Circle size={18} strokeWidth={1.5} />, label: 'Circle', shortcut: 'C' },
		{ id: 'polygon', icon: PolygonIcon, label: 'Polygon' },
		'divider',
		// Modification
		{ id: 'pushpull', icon: PushPullIcon, label: 'Push/Pull', shortcut: 'P' },
		{ id: 'followme', icon: <Route size={18} strokeWidth={1.5} />, label: 'Follow Me' },
		{ id: 'move', icon: <Move size={18} strokeWidth={1.5} />, label: 'Move', shortcut: 'M' },
		{ id: 'rotate', icon: <RotateCcw size={18} strokeWidth={1.5} />, label: 'Rotate', shortcut: 'Q' },
		{ id: 'scale', icon: <Maximize2 size={18} strokeWidth={1.5} />, label: 'Scale', shortcut: 'S' },
		'divider',
		// Measurement / construction (P2.7: Tape Measure + Protractor flyout)
		{
			variants: [
				{ id: 'tapemeasure', icon: <Ruler size={18} strokeWidth={1.5} />, label: 'Tape Measure', shortcut: 'T' },
				{ id: 'protractor', icon: ProtractorIcon, label: 'Protractor' },
			],
		},
		{
			variants: [
				{ id: 'dimension', icon: DimensionIcon, label: 'Dimension' },
				{ id: 'text', icon: <Type size={18} strokeWidth={1.5} />, label: 'Text' },
				{ id: 'threedtext', icon: ThreeDTextIcon, label: '3D Text' },
			],
		},
		{ id: 'sectionplane', icon: <Scissors size={18} strokeWidth={1.5} />, label: 'Section Plane' },
		'divider',
		// Camera tools (P2.8 / P2.9)
		{
			variants: [
				{ id: 'orbit', icon: <Orbit size={18} strokeWidth={1.5} />, label: 'Orbit', shortcut: 'O' },
				{ id: 'pan', icon: <Hand size={18} strokeWidth={1.5} />, label: 'Pan', shortcut: 'H' },
				{ id: 'zoomwindow', icon: <ZoomIn size={18} strokeWidth={1.5} />, label: 'Zoom Window' },
				{ id: 'positioncamera', icon: <PersonStanding size={18} strokeWidth={1.5} />, label: 'Position Camera' },
				{ id: 'lookaround', icon: <Eye size={18} strokeWidth={1.5} />, label: 'Look Around' },
				{ id: 'walk', icon: <Footprints size={18} strokeWidth={1.5} />, label: 'Walk' },
			],
		},
	]

	return (
		<div
			// No browser context menu anywhere on the toolbar: flyout slots
			// open their variant row on right-click; plain buttons do nothing.
			onContextMenu={(e) => e.preventDefault()}
			className='flex flex-col items-center gap-1 py-3 px-1.5 bg-panel-bg border-r border-panel-border z-40 shadow-glass'>
			{tools.map((tool, i) => {
				if (tool === 'divider') return <Divider key={i} />
				if ('variants' in tool) {
					return <FlyoutSlot key={tool.variants[0].id} variants={tool.variants} activeTool={activeTool} onClick={handleToolClick} />
				}
				return (
					<ToolButton
						key={tool.id}
						toolId={tool.id}
						icon={tool.icon}
						label={tool.label}
						shortcut={tool.shortcut}
						active={activeTool === tool.id}
						onClick={handleToolClick}
					/>
				)
			})}
		</div>
	)
}
