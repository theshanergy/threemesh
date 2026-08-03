import React, { useEffect, useRef, useState } from 'react'
import { Modal } from '@/components/Modal'
import { useDialogStore } from '@/store/dialogStore'
import type { DialogSpec, PromptDialogSpec, ConfirmDialogSpec, ChoiceDialogSpec, ChoiceButton } from '@/store/dialogStore'

/**
 * DialogHost (P3.10) — renders the head of the dialog queue on the shared
 * Modal shell. Keyboard flow: Enter confirms (form submit / primary button),
 * Escape and backdrop cancel (Modal shell behavior → onClose → resolve null).
 */

const buttonClass = (kind: ChoiceButton['kind']): string => {
	switch (kind) {
		case 'primary':
			return 'bg-accent-main text-white hover:opacity-90'
		case 'danger':
			return 'bg-red-500/90 text-white hover:bg-red-500'
		default:
			return 'bg-item-hover text-text-main border border-panel-border hover:bg-item-active'
	}
}

const Btn: React.FC<{
	kind?: ChoiceButton['kind']
	onClick: () => void
	autoFocus?: boolean
	children: React.ReactNode
}> = ({ kind = 'default', onClick, autoFocus, children }) => (
	<button
		className={`px-3.5 py-1.5 text-sm rounded-md transition-colors cursor-pointer ${buttonClass(kind)}`}
		onClick={onClick}
		autoFocus={autoFocus}>
		{children}
	</button>
)

const PromptDialog: React.FC<{ spec: PromptDialogSpec; done: (v: string | null) => void }> = ({ spec, done }) => {
	const [value, setValue] = useState(spec.initial)
	const inputRef = useRef<HTMLInputElement>(null)

	// Autofocus + select the initial text (rename-style UX).
	useEffect(() => {
		inputRef.current?.focus()
		inputRef.current?.select()
	}, [])

	return (
		<Modal title={spec.title} onClose={() => done(null)}>
			<form
				className='p-4 flex flex-col gap-3'
				onSubmit={(e) => {
					e.preventDefault()
					done(value)
				}}>
				{spec.label && <label className='text-xs text-text-muted'>{spec.label}</label>}
				<input
					ref={inputRef}
					className='w-full text-sm bg-item-hover border border-panel-border rounded-md px-2.5 py-1.5 text-text-main focus:outline-none focus:border-accent-main'
					value={value}
					onChange={(e) => setValue(e.target.value)}
				/>
				<div className='flex justify-end gap-2 pt-1'>
					<Btn onClick={() => done(null)}>Cancel</Btn>
					<button type='submit' className={`px-3.5 py-1.5 text-sm rounded-md transition-colors cursor-pointer ${buttonClass('primary')}`}>
						{spec.confirmLabel}
					</button>
				</div>
			</form>
		</Modal>
	)
}

const ConfirmDialog: React.FC<{ spec: ConfirmDialogSpec; done: (v: boolean) => void }> = ({ spec, done }) => (
	<Modal title={spec.title} onClose={() => done(false)}>
		<div className='p-4 flex flex-col gap-4'>
			<p className='text-sm text-text-main whitespace-pre-line'>{spec.message}</p>
			<div className='flex justify-end gap-2'>
				<Btn onClick={() => done(false)}>{spec.cancelLabel}</Btn>
				<Btn kind={spec.danger ? 'danger' : 'primary'} onClick={() => done(true)} autoFocus>
					{spec.confirmLabel}
				</Btn>
			</div>
		</div>
	</Modal>
)

const ChoiceDialog: React.FC<{ spec: ChoiceDialogSpec; done: (v: string | null) => void }> = ({ spec, done }) => (
	<Modal title={spec.title} onClose={() => done(null)}>
		<div className='p-4 flex flex-col gap-4'>
			<p className='text-sm text-text-main whitespace-pre-line'>{spec.message}</p>
			<div className='flex justify-end gap-2 flex-wrap'>
				{spec.buttons.map((b, i) => (
					<Btn key={b.value} kind={b.kind} onClick={() => done(b.value)} autoFocus={i === 0 && b.kind === 'primary'}>
						{b.label}
					</Btn>
				))}
			</div>
		</div>
	</Modal>
)

export const DialogHost: React.FC = () => {
	const dialog = useDialogStore((s) => s.dialogs[0] as DialogSpec | undefined)
	if (!dialog) return null

	// Resolve exactly once, then pop — Escape/backdrop route through the same
	// `done` via Modal onClose, so double-resolution can't happen (pop removes
	// the spec before the next render).
	const finish = <T,>(resolve: (v: T) => void, value: T): void => {
		useDialogStore.getState().popDialog()
		resolve(value)
	}

	switch (dialog.type) {
		case 'prompt':
			return <PromptDialog key={`p${dialog.title}`} spec={dialog} done={(v) => finish(dialog.resolve, v)} />
		case 'confirm':
			return <ConfirmDialog key={`c${dialog.title}`} spec={dialog} done={(v) => finish(dialog.resolve, v)} />
		case 'choice':
			return <ChoiceDialog key={`x${dialog.title}`} spec={dialog} done={(v) => finish(dialog.resolve, v)} />
	}
}
