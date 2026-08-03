import React from 'react'
import { Modal } from '@/components/Modal'
import { useUIStore } from '@/store/uiStore'
import { buildShortcutSections } from '@/tools/shortcuts'

/**
 * Keyboard Shortcuts reference (P3.10, Window → Keyboard Shortcuts).
 * The table is GENERATED from tools/shortcuts.ts — the same maps ToolManager
 * dispatches from — so this dialog cannot drift from the real bindings.
 */
export const ShortcutsDialog: React.FC = () => {
	const open = useUIStore((s) => s.shortcutsOpen)
	if (!open) return null

	const sections = buildShortcutSections()
	const close = () => useUIStore.getState().setShortcutsOpen(false)

	return (
		<Modal title='Keyboard Shortcuts' onClose={close} widthClass='w-[560px]'>
			<div className='p-4 grid grid-cols-2 gap-x-8 gap-y-4'>
				{sections.map((section) => (
					<div key={section.title}>
						<div className='text-[11px] font-semibold uppercase tracking-wider text-text-muted mb-1.5'>{section.title}</div>
						<table className='w-full text-xs'>
							<tbody>
								{section.rows.map((row, i) => (
									<tr key={i} className='border-b border-panel-border/40 last:border-0'>
										<td className='py-1 pr-3 whitespace-nowrap'>
											<kbd className='px-1.5 py-0.5 rounded bg-item-hover border border-panel-border text-[11px] font-mono text-text-main'>
												{row.keyLabel}
											</kbd>
										</td>
										<td className='py-1 text-text-main'>{row.name}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				))}
			</div>
		</Modal>
	)
}
