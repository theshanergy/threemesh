import React, { useEffect, useState } from 'react'
import { FolderOpen, FilePlus2 } from 'lucide-react'
import { Modal } from '@/components/Modal'
import { useSceneStore } from '@/store/sceneStore'
import { hasStoredScene } from '@/store/persistStorage'
import { openModelFile } from '@/core/fileIO'
import { normalizeUnits } from '@/utils/units'
import { TOOL_SHORTCUTS } from '@/tools/shortcuts'

/**
 * Welcome screen (P3.10) — shows on first load only: no stored model in
 * IndexedDB yet AND no dismissal flag in localStorage. Offers New/Open, an
 * imperial/metric quick pick (writes the MODEL units), a mini shortcut cheat
 * sheet and a "don't show again" checkbox.
 */

const DISMISS_KEY = 'threemesh-welcome-dismissed'

// A terse subset for the cheat sheet — full list in Window → Keyboard Shortcuts.
const CHEAT_TOOL_KEYS = ['l', 'r', 'c', 'p', 'm', 'q', 'e', 't']

export const WelcomeDialog: React.FC = () => {
	const [open, setOpen] = useState(false)
	const [units, setUnits] = useState<'imperial' | 'metric'>('imperial')
	const [dontShowAgain, setDontShowAgain] = useState(false)

	useEffect(() => {
		let flag: string | null = null
		try {
			flag = localStorage.getItem(DISMISS_KEY)
		} catch {
			/* storage unavailable — never show */
			return
		}
		if (flag) return
		// Wait for scene hydration so hasStoredScene() reflects reality.
		const check = () => {
			if (!hasStoredScene()) setOpen(true)
		}
		if (useSceneStore.persist.hasHydrated()) {
			check()
			return
		}
		const unsub = useSceneStore.persist.onFinishHydration(check)
		return unsub
	}, [])

	if (!open) return null

	const applyUnits = (system: 'imperial' | 'metric') => {
		setUnits(system)
		// Write MODEL units (SketchUp-template style). Metric default: mm.
		const s = useSceneStore.getState()
		s.setModelUnitsAction(normalizeUnits({ system, lengthUnit: system === 'metric' ? 'mm' : 'ftin', precision: system === 'metric' ? 1 : 2 }))
	}

	const close = () => {
		if (dontShowAgain) {
			try {
				localStorage.setItem(DISMISS_KEY, '1')
			} catch {
				/* ignore */
			}
		}
		setOpen(false)
	}

	const cheatRows = TOOL_SHORTCUTS.filter((s) => CHEAT_TOOL_KEYS.includes(s.key))

	return (
		<Modal title='Welcome to ThreeMesh' onClose={close} widthClass='w-[460px]'>
			<div className='p-5 flex flex-col gap-5'>
				<div className='flex items-center gap-3'>
					<img src='/logo.svg' alt='' className='w-10 h-10' />
					<div>
						<div className='text-base font-semibold text-text-main'>ThreeMesh</div>
						<div className='text-xs text-text-muted'>A SketchUp-style 3D modeler in your browser.</div>
					</div>
				</div>

				{/* Units quick pick — writes the model's units setting. */}
				<div>
					<div className='text-[11px] font-semibold uppercase tracking-wider text-text-muted mb-1.5'>Units</div>
					<div className='flex gap-2'>
						{(
							[
								['imperial', 'Imperial (feet & inches)'],
								['metric', 'Metric (millimeters)'],
							] as const
						).map(([system, label]) => (
							<button
								key={system}
								className={`flex-1 px-3 py-2 text-xs rounded-md border transition-colors cursor-pointer
									${units === system ? 'border-accent-main text-accent-main bg-accent-glass' : 'border-panel-border text-text-main bg-item-hover hover:bg-item-active'}`}
								onClick={() => applyUnits(system)}>
								{label}
							</button>
						))}
					</div>
				</div>

				{/* Cheat sheet */}
				<div>
					<div className='text-[11px] font-semibold uppercase tracking-wider text-text-muted mb-1.5'>Basic shortcuts</div>
					<div className='grid grid-cols-2 gap-x-6 gap-y-1 text-xs'>
						{cheatRows.map((row) => (
							<div key={row.key} className='flex items-center gap-2'>
								<kbd className='w-6 text-center px-1 py-0.5 rounded bg-item-hover border border-panel-border text-[11px] font-mono text-text-main'>
									{row.keyLabel}
								</kbd>
								<span className='text-text-main'>{row.name}</span>
							</div>
						))}
					</div>
					<div className='text-[11px] text-text-muted mt-1.5'>Full list: Window → Keyboard Shortcuts.</div>
				</div>

				<div className='flex items-center justify-between gap-3 pt-1 border-t border-panel-border'>
					<label className='flex items-center gap-1.5 text-xs text-text-muted cursor-pointer pt-3'>
						<input type='checkbox' checked={dontShowAgain} onChange={(e) => setDontShowAgain(e.target.checked)} />
						Don't show again
					</label>
					<div className='flex gap-2 pt-3'>
						<button
							className='flex items-center gap-1.5 px-3.5 py-1.5 text-sm rounded-md bg-item-hover text-text-main border border-panel-border hover:bg-item-active transition-colors cursor-pointer'
							onClick={() => {
								close()
								void openModelFile()
							}}>
							<FolderOpen size={14} /> Open…
						</button>
						<button
							className='flex items-center gap-1.5 px-3.5 py-1.5 text-sm rounded-md bg-accent-main text-white hover:opacity-90 transition-colors cursor-pointer'
							onClick={close}
							autoFocus>
							<FilePlus2 size={14} /> New Model
						</button>
					</div>
				</div>
			</div>
		</Modal>
	)
}
