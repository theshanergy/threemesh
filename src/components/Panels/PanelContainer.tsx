import React, { useState } from 'react'
import { AccordionHeader } from '@/components/ui/AccordionHeader'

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
			<AccordionHeader title={title} expanded={isOpen} onToggle={() => setIsOpen((v) => !v)} actions={headerAction} />
			{isOpen && <div className='overflow-y-auto'>{children}</div>}
		</div>
	)
}
