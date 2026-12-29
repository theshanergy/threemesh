import React from 'react'
import { Info, CheckCircle2, AlertTriangle, X } from 'lucide-react'
import { useImportStore } from '@/store/importStore'
import { useDialogStore } from '@/store/dialogStore'
import type { ToastKind } from '@/store/dialogStore'

/**
 * Toast stack (P3.10) — bottom-center, auto-dismissing notifications.
 * Replaces every window.alert(): import failures, open/export errors, etc.
 */

const ICONS: Record<ToastKind, React.ReactNode> = {
	info: <Info size={14} className='text-accent-main shrink-0' />,
	success: <CheckCircle2 size={14} className='text-green-400 shrink-0' />,
	error: <AlertTriangle size={14} className='text-red-400 shrink-0' />,
}

const BORDER: Record<ToastKind, string> = {
	info: 'border-panel-border',
	success: 'border-green-500/40',
	error: 'border-red-500/50',
}

export const Toasts: React.FC = () => {
	const toasts = useDialogStore((s) => s.toasts)
	const job = useImportStore(s => s.pending)
	if (!job && toasts.length === 0) return null

	return (
		<div className='fixed bottom-12 left-1/2 -translate-x-1/2 z-[120] flex flex-col items-center gap-2 pointer-events-none'>
			{job && (
				<div className='pointer-events-auto flex items-center gap-4 max-w-[90vw] px-4 py-3 rounded-lg border border-panel-border bg-panel-bg text-sm text-text-main shadow-xl'>
					<div className='min-w-0 w-64'>
						<div role='status' className='truncate'>Importing {job.name}</div>
						<progress aria-label='Model import' className='block w-full h-1.5 mt-1.5' max={1} value={job.fraction ?? undefined} />
					</div>
					<button type='button' className='text-accent-main cursor-pointer' onClick={() => job.controller.abort()}>
						Cancel
					</button>
				</div>
			)}
			{toasts.map((t) => (
				<div
					key={t.id}
					className={`pointer-events-auto flex items-center gap-2.5 max-w-lg px-3.5 py-2.5 rounded-lg shadow-xl border bg-panel-bg/95 backdrop-blur-md text-sm text-text-main ${BORDER[t.kind]}`}>
					{ICONS[t.kind]}
					<span className='flex-1 break-words'>{t.message}</span>
					<button
						className='text-text-muted hover:text-text-main shrink-0 cursor-pointer'
						onClick={() => useDialogStore.getState().dismissToast(t.id)}
						title='Dismiss'>
						<X size={13} />
					</button>
				</div>
			))}
		</div>
	)
}
