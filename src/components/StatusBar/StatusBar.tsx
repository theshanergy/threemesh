import React, { useEffect, useRef, useState } from 'react'
import { useToolStore } from '@/store/toolStore'
import { useSceneStore } from '@/store/sceneStore'
import { getToolManager } from '@/utils/globals'
import { DEFAULT_UNITS, unitLabel } from '@/utils/units'

export const StatusBar: React.FC = () => {
	const statusText = useToolStore((s) => s.statusText)
	const measurementText = useToolStore((s) => s.measurementText)
	const measurementEditable = useToolStore((s) => s.measurementEditable)
	const measurementBuffer = useToolStore((s) => s.measurementBuffer)
	const measurementFlash = useToolStore((s) => s.measurementFlash)
	const model = useSceneStore((s) => s.model)
	const selection = useSceneStore((s) => s.selection)

	// Brief red flash on invalid/inapplicable input
	const [flashing, setFlashing] = useState(false)
	const flashSeen = useRef(measurementFlash)
	useEffect(() => {
		if (measurementFlash === flashSeen.current) return
		flashSeen.current = measurementFlash
		setFlashing(true)
		const t = setTimeout(() => setFlashing(false), 350)
		return () => clearTimeout(t)
	}, [measurementFlash])

	const faceCount = Object.keys(model.faces).length
	const edgeCount = Object.keys(model.edges).length
	const vertexCount = Object.keys(model.vertices).length
	const selectionCount = selection.ids.length

	// While typing, the buffer replaces the passive measurement readout
	const typing = measurementBuffer.length > 0
	const displayValue = typing ? measurementBuffer : measurementText
	const active = typing || measurementEditable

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
				<span className='text-xs text-text-muted whitespace-nowrap font-medium tracking-wide uppercase'>
					Measurements ({unitLabel(model.units ?? DEFAULT_UNITS)})
				</span>
				<input
					type='text'
					value={displayValue}
					onChange={(e) => useToolStore.getState().setMeasurementBuffer(e.target.value)}
					className={`
            w-32 text-xs font-mono border rounded-md px-2.5 py-1 text-right transition-all duration-200
            ${
				flashing
					? 'border-red-500 bg-item-active text-text-main ring-1 ring-red-500'
					: active
						? 'border-accent-main bg-item-active text-text-main focus:outline-none focus:ring-1 focus:ring-accent-main shadow-[0_0_0_1px_var(--color-accent-glass)]'
						: 'border-panel-border bg-item-hover text-text-main focus:outline-none focus:ring-1 focus:ring-accent-main'
			}
          `}
					placeholder='—'
					onKeyDown={(e) => {
						// The window-level listener skips events targeting inputs, so
						// keys typed here reach the buffer only through onChange —
						// Enter/Escape are handled explicitly.
						if (e.key === 'Enter') {
							getToolManager()?.applyMeasurementBuffer()
						} else if (e.key === 'Escape') {
							useToolStore.getState().setMeasurementBuffer('')
							e.currentTarget.blur()
						}
					}}
				/>
			</div>
		</div>
	)
}
