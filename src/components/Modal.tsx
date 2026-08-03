import React, { useEffect } from 'react'
import { X } from 'lucide-react'
import { registerModalOpen, registerModalClosed } from '@/store/dialogStore'

/**
 * Reusable modal shell (P3.7 — first real modal; P3.10 dialogs build on it).
 * Fixed full-screen overlay + centered panel. Escape and backdrop click
 * close; clicks inside the panel don't propagate to the viewport handlers.
 * Every open Modal registers with the dialogStore modal-depth counter so the
 * window-level tool key handler stays silent while a modal is up (P3.10 —
 * Escape closes the modal WITHOUT also firing the active tool's Escape).
 */
export const Modal: React.FC<{
	title: string
	onClose: () => void
	/** Panel width, tailwind class (default w-96). */
	widthClass?: string
	children: React.ReactNode
}> = ({ title, onClose, widthClass = 'w-96', children }) => {
	useEffect(() => {
		registerModalOpen()
		return () => registerModalClosed()
	}, [])

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.stopPropagation()
				onClose()
			}
		}
		// Capture phase so the modal wins over the window-level tool shortcuts.
		window.addEventListener('keydown', onKey, true)
		return () => window.removeEventListener('keydown', onKey, true)
	}, [onClose])

	return (
		<div
			className='fixed inset-0 z-[100] flex items-center justify-center bg-black/40'
			onMouseDown={onClose}
			onContextMenu={(e) => e.preventDefault()}>
			<div
				className={`${widthClass} max-h-[85vh] flex flex-col bg-panel-bg border border-panel-border rounded-lg shadow-2xl overflow-hidden`}
				onMouseDown={(e) => e.stopPropagation()}>
				<div className='flex items-center justify-between px-4 py-2.5 border-b border-panel-border bg-item-hover/50 shrink-0'>
					<span className='text-sm font-semibold text-text-main'>{title}</span>
					<button
						className='text-text-muted hover:text-text-main p-1 rounded-md hover:bg-item-active transition-colors'
						onClick={onClose}
						title='Close'>
						<X size={15} />
					</button>
				</div>
				<div className='overflow-y-auto'>{children}</div>
			</div>
		</div>
	)
}
