import React from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'

interface AccordionHeaderProps {
	title: React.ReactNode
	expanded: boolean
	onToggle: () => void
	icon?: React.ReactNode
	actions?: React.ReactNode
}

/** Shared fixed-height header for collapsible editor panels and cards. */
export const AccordionHeader: React.FC<AccordionHeaderProps> = ({ title, expanded, onToggle, icon, actions }) => (
	<div
		role='button'
		tabIndex={0}
		aria-expanded={expanded}
		className={`flex h-9 w-full cursor-pointer select-none items-center gap-2 bg-item-hover/60 px-3 text-left transition-colors hover:bg-item-active
			${expanded ? 'border-b border-panel-border' : ''}`}
		onClick={onToggle}
		onKeyDown={(event) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault()
				onToggle()
			}
		}}>
		{icon && <span className='flex h-4 w-4 shrink-0 items-center justify-center text-accent-main'>{icon}</span>}
		<span className='min-w-0 flex-1 truncate text-[10px] font-semibold uppercase tracking-widest text-text-muted'>{title}</span>
		{actions && (
			<span
				className='flex shrink-0 items-center gap-0.5'
				onClick={(event) => event.stopPropagation()}
				onKeyDown={(event) => event.stopPropagation()}>
				{actions}
			</span>
		)}
		{expanded ? <ChevronDown size={14} className='shrink-0 text-text-muted' /> : <ChevronRight size={14} className='shrink-0 text-text-muted' />}
	</div>
)

export const AccordionHeaderAction: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({ className = '', children, ...props }) => (
	<button
		className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-item-hover hover:text-text-main ${className}`}
		{...props}>
		{children}
	</button>
)
