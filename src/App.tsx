import React, { useEffect, useSyncExternalStore } from 'react'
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
import { useSceneStore } from '@/store/sceneStore'
import { continueWithoutAutosave } from '@/store/persistStorage'

export const App: React.FC = () => {
	const cursorType = useToolStore((s) => s.cursorType)
	const ready = useSyncExternalStore(useSceneStore.persist.onFinishHydration, useSceneStore.persist.hasHydrated)

	useEffect(() => {
		document.body.style.cursor = cursorType === 'default' ? '' : cursorType
		return () => {
			document.body.style.cursor = ''
		}
	}, [cursorType])

	// Keep the editor from accepting input that a late restore could replace.
	if (!ready) {
		return (
			<main className='w-screen h-screen flex flex-col items-center justify-center gap-3 bg-app-bg text-text-main text-sm'>
				<p role='status'>Opening your local model…</p>
				<button className='text-accent-main underline cursor-pointer' onClick={continueWithoutAutosave}>
					Start a new model without autosave
				</button>
			</main>
		)
	}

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
