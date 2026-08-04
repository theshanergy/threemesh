import React, { useEffect } from 'react'
import { MenuBar } from '@/components/MenuBar/MenuBar'
import { Toolbar } from '@/components/Toolbar/Toolbar'
import { Viewport } from '@/components/Viewport/Viewport'
import { SceneTabs } from '@/components/Viewport/SceneTabs'
import { RightOverlay } from '@/components/RightPanel/RightOverlay'
import { StatusBar } from '@/components/StatusBar/StatusBar'
import { ModelInfoDialog } from '@/components/ModelInfo/ModelInfoDialog'
import { DialogHost } from '@/components/Dialogs/DialogHost'
import { Toasts } from '@/components/Toasts'
import { WelcomeDialog } from '@/components/WelcomeDialog'
import { ShortcutsDialog } from '@/components/ShortcutsDialog'
import { useToolStore } from '@/store/toolStore'

export const App: React.FC = () => {
	const cursorType = useToolStore((s) => s.cursorType)

	useEffect(() => {
		document.body.style.cursor = cursorType === 'default' ? '' : cursorType
		return () => {
			document.body.style.cursor = ''
		}
	}, [cursorType])

	return (
		<div className='w-screen h-screen overflow-hidden flex flex-col select-none bg-app-bg text-text-main'>
			<MenuBar />

			<div className='flex flex-1 min-h-0 overflow-hidden relative'>
				<Toolbar />
				<div className='flex-1 min-w-0 overflow-hidden flex flex-col'>
					<SceneTabs />
					<div className='flex-1 relative min-w-0 min-h-0 overflow-hidden'>
						<Viewport />
						<RightOverlay />
					</div>
				</div>
			</div>

			<StatusBar />
			<ModelInfoDialog />
			<ShortcutsDialog />
			<WelcomeDialog />
			<DialogHost />
			<Toasts />
		</div>
	)
}
