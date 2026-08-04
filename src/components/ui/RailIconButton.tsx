import React from 'react'

interface RailIconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
	active?: boolean
	tooltip?: React.ReactNode
	tooltipSide?: 'left' | 'right'
}

/** Shared square button used by both vertical editor icon rails. */
export const RailIconButton: React.FC<RailIconButtonProps> = ({
	active = false,
	tooltip,
	tooltipSide = 'right',
	className = '',
	children,
	...props
}) => (
	<button
		className={`group relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors duration-150
			${active ? 'bg-accent-glass text-accent-main shadow-[inset_0_0_0_1px_var(--color-accent-main)]' : 'text-text-muted hover:bg-item-hover hover:text-text-main'}
			${className}`}
		{...props}>
		<span className='flex h-5 w-5 items-center justify-center'>{children}</span>
		{tooltip && (
			<span
				className={`pointer-events-none absolute z-50 whitespace-nowrap rounded-md border border-panel-border bg-panel-glass px-2.5 py-1.5 text-xs text-text-main opacity-0 shadow-panel backdrop-blur-md transition-opacity group-hover:opacity-100
					${tooltipSide === 'right' ? 'left-full ml-3' : 'right-full mr-3'}`}>
				{tooltip}
			</span>
		)}
	</button>
)

export const RailDivider: React.FC = () => <div className='mx-auto my-1 h-px w-6 shrink-0 bg-panel-border' />
