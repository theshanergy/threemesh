import React, { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'

interface PanelContainerProps {
	title: string
	defaultOpen?: boolean
	children: React.ReactNode
	headerAction?: React.ReactNode
}

export const PanelContainer: React.FC<PanelContainerProps> = ({ title, defaultOpen = true, children, headerAction }) => {
	const [isOpen, setIsOpen] = useState(defaultOpen)

	return (
		<div className='border-b border-panel-border shrink-0 bg-panel-bg'>
			<button
				className='w-full flex items-center justify-between px-4 py-2.5 bg-item-hover hover:bg-item-active
                   transition-colors text-left'
				onClick={() => setIsOpen((v) => !v)}>
				<span className='text-[10px] font-semibold text-text-muted uppercase tracking-widest'>{title}</span>
				<div className='flex items-center gap-1'>
					{headerAction}
					{isOpen ? <ChevronDown size={14} className='text-text-muted' /> : <ChevronRight size={14} className='text-text-muted' />}
				</div>
			</button>
			{isOpen && <div className='overflow-y-auto'>{children}</div>}
		</div>
	)
}
