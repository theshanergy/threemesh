import React, { useCallback } from 'react'
import { MousePointer2, Eraser, Paintbrush, Pencil, Circle, Square, Move, RotateCcw, Maximize2, Ruler } from 'lucide-react'
import { useToolStore } from '@/store/toolStore'
import type { ToolId } from '@/types'
import { getToolManager } from '@/utils/globals'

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

const Divider: React.FC = () => <div className='w-6 h-px bg-panel-border mx-auto my-2' />

export const Toolbar: React.FC = () => {
	const activeTool = useToolStore((s) => s.activeTool)

	const handleToolClick = useCallback((toolId: ToolId) => {
		getToolManager()?.setActiveTool(toolId)
	}, [])

	const tools: Array<{ id: ToolId; icon: React.ReactNode; label: string; shortcut?: string } | 'divider'> = [
		// Selection & editing
		{ id: 'select', icon: <MousePointer2 size={18} strokeWidth={1.5} />, label: 'Select', shortcut: 'Space' },
		{ id: 'eraser', icon: <Eraser size={18} strokeWidth={1.5} />, label: 'Eraser', shortcut: 'E' },
		{ id: 'paint', icon: <Paintbrush size={18} strokeWidth={1.5} />, label: 'Paint Bucket', shortcut: 'B' },
		'divider',
		// Drawing
		{ id: 'line', icon: <Pencil size={18} strokeWidth={1.5} />, label: 'Line', shortcut: 'L' },
		{
			id: 'arc',
			icon: (
				<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
					<path d='M2 14 Q8 2 14 14' />
				</svg>
			),
			label: 'Arc',
			shortcut: 'A',
		},
		{ id: 'rectangle', icon: <Square size={18} strokeWidth={1.5} />, label: 'Rectangle', shortcut: 'R' },
		{ id: 'circle', icon: <Circle size={18} strokeWidth={1.5} />, label: 'Circle', shortcut: 'C' },
		{
			id: 'polygon',
			icon: (
				<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
					<polygon points='8,2 14,6 12,13 4,13 2,6' />
				</svg>
			),
			label: 'Polygon',
		},
		'divider',
		// Modification
		{
			id: 'pushpull',
			icon: (
				<svg viewBox='0 0 16 16' fill='none' stroke='currentColor' strokeWidth='1.5' className='w-4.5 h-4.5'>
					<rect x='3' y='6' width='10' height='4' />
					<line x1='8' y1='2' x2='8' y2='6' />
					<line x1='5' y1='3' x2='8' y2='2' />
					<line x1='11' y1='3' x2='8' y2='2' />
				</svg>
			),
			label: 'Push/Pull',
			shortcut: 'P',
		},
		{ id: 'move', icon: <Move size={18} strokeWidth={1.5} />, label: 'Move', shortcut: 'M' },
		{ id: 'rotate', icon: <RotateCcw size={18} strokeWidth={1.5} />, label: 'Rotate', shortcut: 'Q' },
		{ id: 'scale', icon: <Maximize2 size={18} strokeWidth={1.5} />, label: 'Scale', shortcut: 'S' },
		'divider',
		// Measurement
		{ id: 'tapemeasure', icon: <Ruler size={18} strokeWidth={1.5} />, label: 'Tape Measure', shortcut: 'T' },
	]

	return (
		<div className='flex flex-col items-center gap-1 py-3 px-1.5 bg-panel-bg border-r border-panel-border z-40 shadow-glass'>
			{tools.map((tool, i) => {
				if (tool === 'divider') return <Divider key={i} />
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
