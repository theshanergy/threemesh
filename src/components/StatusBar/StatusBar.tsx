import React from 'react'
import { useToolStore } from '@/store/toolStore'
import { useSceneStore } from '@/store/sceneStore'

export const StatusBar: React.FC = () => {
	const statusText = useToolStore((s) => s.statusText)
	const measurementText = useToolStore((s) => s.measurementText)
	const measurementEditable = useToolStore((s) => s.measurementEditable)
	const model = useSceneStore((s) => s.model)
	const selection = useSceneStore((s) => s.selection)

	const faceCount = Object.keys(model.faces).length
	const edgeCount = Object.keys(model.edges).length
	const vertexCount = Object.keys(model.vertices).length
	const selectionCount = selection.ids.length

	return (
		<div className='flex items-center gap-3 px-4 shrink-0 bg-panel-bg border-t border-panel-border h-8 z-50'>
			{/* Status text */}
			<span className='text-xs text-text-muted flex-1 truncate font-medium tracking-wide'>{statusText}</span>

			{/* Scene stats */}
			<div className='flex items-center gap-4 text-xs text-text-muted border-r border-panel-border pr-4 font-mono'>
				{selectionCount > 0 && <span className='text-accent-main font-semibold'>{selectionCount} selected</span>}
				<span>{faceCount}F</span>
				<span>{edgeCount}E</span>
				<span>{vertexCount}V</span>
			</div>

			{/* Measurements input (VCB - Value Control Box) */}
			<div className='flex items-center gap-2'>
				<span className='text-xs text-text-muted whitespace-nowrap font-medium tracking-wide uppercase'>Measurements</span>
				<input
					type='text'
					value={measurementText}
					onChange={() => {}}
					readOnly={!measurementEditable}
					className={`
            w-32 text-xs font-mono border rounded-md px-2.5 py-1 text-right transition-all duration-200
            ${
				measurementEditable
					? 'border-accent-main bg-item-active text-text-main focus:outline-none focus:ring-1 focus:ring-accent-main shadow-[0_0_0_1px_var(--color-accent-glass)]'
					: 'border-panel-border bg-item-hover text-text-muted cursor-default'
			}
          `}
					placeholder='—'
					onKeyDown={(e) => {
						if (e.key === 'Enter' && measurementEditable) {
							// TODO: parse and apply measurement value
							e.currentTarget.blur()
						}
					}}
				/>
			</div>
		</div>
	)
}
