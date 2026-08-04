import React from 'react'
import { Instructor } from '@/components/Instructor'
import { RightPanel } from './RightPanel'
import { RIGHT_OVERLAY_WIDTH } from './layout'

/**
 * Shared right-side overlay stack. The inspector receives the flexible upper
 * region while Instructor reserves its own space below, so the two cards can
 * never overlap.
 */
export const RightOverlay: React.FC = () => (
	<div
		className='pointer-events-none absolute inset-y-3 right-3 z-40 flex flex-col items-end gap-3'
		style={{ width: RIGHT_OVERLAY_WIDTH }}>
		<div className='relative min-h-0 w-full flex-1'>
			<RightPanel />
		</div>
		<Instructor />
	</div>
)
