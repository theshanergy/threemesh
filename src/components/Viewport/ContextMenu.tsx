import React, { useEffect, useRef } from 'react'

export interface ContextMenuItem {
	label: string
	shortcut?: string
	action: () => void
	disabled?: boolean
	separator?: boolean
	/** Checkmark state (toggle items like Soften/Smooth). */
	checked?: boolean
	/** Nested items — rendered as a hover submenu (Select >, Flip Along >…). */
	submenu?: ContextMenuItem[]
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
		<div ref={ref} className='fixed z-100 min-w-48 bg-panel-glass backdrop-blur-md border border-panel-border rounded-lg shadow-xl py-1.5' style={{ left: x, top: y }} onMouseDown={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
			{items.map((item, i) => {
				if (item.separator) {
					return <div key={i} className='h-px bg-panel-border my-1 mx-2' />
				}
				if (item.submenu) {
					return (
						<div key={i} className='relative group'>
							<button
								className={`
                w-full text-left px-4 py-1.5 text-sm flex items-center justify-between gap-4 transition-colors
                ${item.disabled ? 'text-text-muted cursor-default' : 'text-text-main hover:bg-item-hover cursor-pointer'}
              `}>
								<span>{item.label}</span>
								<span className='text-text-muted text-xs'>▸</span>
							</button>
							{!item.disabled && (
								<div className='absolute left-full top-0 -mt-1.5 min-w-44 hidden group-hover:block bg-panel-glass backdrop-blur-md border border-panel-border rounded-lg shadow-xl py-1.5'>
									{item.submenu.map((sub, j) => (
										<button
											key={j}
											className={`
                      w-full text-left px-4 py-1.5 text-sm flex items-center justify-between gap-4 transition-colors
                      ${sub.disabled ? 'text-text-muted cursor-default' : 'text-text-main hover:bg-item-hover cursor-pointer'}
                    `}
											onClick={() => {
												if (sub.disabled) return
												sub.action()
												onClose()
											}}>
											<span className='flex items-center gap-2'>
												{sub.checked !== undefined && <span className='w-3 inline-flex justify-center'>{sub.checked ? '✓' : ''}</span>}
												{sub.label}
											</span>
											{sub.shortcut && <span className='text-text-muted text-xs tracking-wider'>{sub.shortcut}</span>}
										</button>
									))}
								</div>
							)}
						</div>
					)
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
						<span className='flex items-center gap-2'>
							{item.checked !== undefined && <span className='w-3 inline-flex justify-center'>{item.checked ? '✓' : ''}</span>}
							{item.label}
						</span>
						{item.shortcut && <span className='text-text-muted text-xs tracking-wider'>{item.shortcut}</span>}
					</button>
				)
			})}
		</div>
	)
}
