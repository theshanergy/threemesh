import React, { useEffect } from 'react'
import { MenuBar } from '@/components/MenuBar/MenuBar'
import { Toolbar } from '@/components/Toolbar/Toolbar'
import { Viewport } from '@/components/Viewport/Viewport'
import { SceneTabs } from '@/components/Viewport/SceneTabs'
import { RightPanel } from '@/components/RightPanel/RightPanel'
import { StatusBar } from '@/components/StatusBar/StatusBar'
import { ModelInfoDialog } from '@/components/ModelInfo/ModelInfoDialog'
import { DialogHost } from '@/components/Dialogs/DialogHost'
import { Toasts } from '@/components/Toasts'
import { WelcomeDialog } from '@/components/WelcomeDialog'
import { ShortcutsDialog } from '@/components/ShortcutsDialog'
import { useToolStore } from '@/store/toolStore'

export const App: React.FC = () => {
	const cursorType = useToolStore((s) => s.cursorType)

	// Apply cursor to viewport
	useEffect(() => {
		document.body.style.cursor = cursorType === 'default' ? '' : cursorType
	}, [cursorType])

	return (
		<div className='w-screen h-screen overflow-hidden flex flex-col select-none bg-app-bg text-text-main'>
			{/* Menu bar */}
			<MenuBar />

			{/* Main content area */}
			<div className='flex flex-1 min-h-0 overflow-hidden relative'>
				{/* Left toolbar */}
				<Toolbar />

				{/* 3D Viewport (scene tab strip above; hidden when no scenes exist) */}
				<div className='flex-1 min-w-0 overflow-hidden flex flex-col'>
					<SceneTabs />
					<div className='flex-1 relative min-w-0 min-h-0 overflow-hidden'>
						<Viewport />
					</div>
				</div>

				{/* Right panel */}
				<RightPanel />
			</div>

			{/* Status bar */}
			<StatusBar />

			{/* Model Info dialog (Window → Model Info) */}
			<ModelInfoDialog />

			{/* P3.10: keyboard shortcut reference, first-run welcome, queued
			    prompt/confirm/choice dialogs and the toast stack. */}
			<ShortcutsDialog />
			<WelcomeDialog />
			<DialogHost />
			<Toasts />
		</div>
	)
}
