import React, { useEffect, useRef } from 'react'

export interface ContextMenuItem {
	label: string
	shortcut?: string
	action: () => void
	disabled?: boolean
	separator?: boolean
}

interface ContextMenuProps {
	x: number
	y: number
	items: ContextMenuItem[]
	onClose: () => void
}

export const ContextMenu: React.FC<ContextMenuProps> = ({ x, y, items, onClose }) => {
	const ref = useRef<HTMLDivElement>(null)

	useEffect(() => {
		const handleClickOutside = (e: MouseEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) {
				onClose()
			}
		}
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose()
		}
		// Delay listener attachment to avoid the triggering right-click from closing immediately
		requestAnimationFrame(() => {
			document.addEventListener('mousedown', handleClickOutside)
			document.addEventListener('keydown', handleKeyDown)
		})
		return () => {
			document.removeEventListener('mousedown', handleClickOutside)
			document.removeEventListener('keydown', handleKeyDown)
		}
	}, [onClose])

	// Adjust position so menu doesn't overflow viewport
	useEffect(() => {
		if (!ref.current) return
		const rect = ref.current.getBoundingClientRect()
		const vw = window.innerWidth
		const vh = window.innerHeight
		if (rect.right > vw) {
			ref.current.style.left = `${x - rect.width}px`
		}
		if (rect.bottom > vh) {
			ref.current.style.top = `${y - rect.height}px`
		}
	}, [x, y])

	return (
		<div ref={ref} className='fixed z-100 min-w-48 bg-panel-glass backdrop-blur-md border border-panel-border rounded-lg shadow-xl py-1.5' style={{ left: x, top: y }} onMouseDown={(e) => e.stopPropagation()}>
			{items.map((item, i) => {
				if (item.separator) {
					return <div key={i} className='h-px bg-panel-border my-1 mx-2' />
				}
				return (
					<button
						key={i}
						className={`
              w-full text-left px-4 py-1.5 text-sm flex items-center justify-between gap-4 transition-colors
              ${item.disabled ? 'text-text-muted cursor-default' : 'text-text-main hover:bg-item-hover cursor-pointer'}
            `}
						onClick={() => {
							if (item.disabled) return
							item.action()
							onClose()
						}}>
						<span>{item.label}</span>
						{item.shortcut && <span className='text-text-muted text-xs tracking-wider'>{item.shortcut}</span>}
					</button>
				)
			})}
		</div>
	)
}
