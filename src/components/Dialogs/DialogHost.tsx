import React, { useEffect, useRef, useState } from 'react'
import { Modal } from '@/components/Modal'
import { useDialogStore } from '@/store/dialogStore'
import type {
	DialogSpec,
	PromptDialogSpec,
	ConfirmDialogSpec,
	ChoiceDialogSpec,
	ChoiceButton,
	SVGImportDialogSpec,
	SVGImportDialogResult,
} from '@/store/dialogStore'
import { formatLength } from '@/utils/math3d'
import { parseMeasurement } from '@/utils/measurement'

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
		type='button'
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

const lengthValue = (text: string): number | null => {
	const parsed = parseMeasurement(text)
	return parsed?.kind === 'length' && Number.isFinite(parsed.value) && parsed.value > 0 ? parsed.value : null
}

const SVGImportDialog: React.FC<{
	spec: SVGImportDialogSpec
	done: (v: SVGImportDialogResult | null) => void
}> = ({ spec, done }) => {
	const [width, setWidth] = useState(() => formatLength(spec.widthInches))
	const [height, setHeight] = useState(() => formatLength(spec.heightInches))
	const [lastEdited, setLastEdited] = useState<'width' | 'height'>('width')
	const [edited, setEdited] = useState(false)
	const [error, setError] = useState('')

	const syncFrom = (dimension: 'width' | 'height'): number | null => {
		const value = lengthValue(dimension === 'width' ? width : height)
		if (value === null) return null
		const scale = value / (dimension === 'width' ? spec.widthInches : spec.heightInches)
		if (dimension === 'width') setHeight(formatLength(spec.heightInches * scale))
		else setWidth(formatLength(spec.widthInches * scale))
		setError('')
		return scale
	}

	const submit = () => {
		if (!edited) {
			done({ scale: 1 })
			return
		}
		const scale = syncFrom(lastEdited)
		if (scale === null || !Number.isFinite(scale) || scale <= 0) {
			setError(`Enter a positive ${lastEdited}. You can include units, such as 100mm or 4".`)
			return
		}
		done({ scale })
	}

	const inputClass =
		'w-full text-sm bg-item-hover border border-panel-border rounded-md px-2.5 py-1.5 text-text-main focus:outline-none focus:border-accent-main'

	return (
		<Modal title={spec.title} onClose={() => done(null)}>
			<form
				className='p-4 flex flex-col gap-4'
				onSubmit={(e) => {
					e.preventDefault()
					submit()
				}}>
				<div>
					<div className='text-sm text-text-main truncate' title={spec.fileName}>
						{spec.fileName}
					</div>
					<p className='mt-1 text-xs text-text-muted leading-relaxed'>{spec.sizingDescription}</p>
				</div>
				<div className='grid grid-cols-2 gap-3'>
					<label>
						<span className='text-xs text-text-muted block mb-1'>Width</span>
						<input
							className={inputClass}
							value={width}
							onChange={(e) => {
								setWidth(e.target.value)
								setLastEdited('width')
								setEdited(true)
							}}
							onBlur={() => syncFrom('width')}
							autoFocus
						/>
					</label>
					<label>
						<span className='text-xs text-text-muted block mb-1'>Height</span>
						<input
							className={inputClass}
							value={height}
							onChange={(e) => {
								setHeight(e.target.value)
								setLastEdited('height')
								setEdited(true)
							}}
							onBlur={() => syncFrom('height')}
						/>
					</label>
				</div>
				<p className='-mt-2 text-[11px] text-text-muted'>Aspect ratio is locked. SVG faces are placed face-up on the ground plane.</p>
				{error && <p className='text-xs text-red-400'>{error}</p>}
				<div className='flex justify-end gap-2'>
					<Btn onClick={() => done(null)}>Cancel</Btn>
					<button type='submit' className={`px-3.5 py-1.5 text-sm rounded-md transition-colors cursor-pointer ${buttonClass('primary')}`}>
						Import
					</button>
				</div>
			</form>
		</Modal>
	)
}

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
		case 'svg-import':
			return <SVGImportDialog key={`s${dialog.fileName}`} spec={dialog} done={(v) => finish(dialog.resolve, v)} />
	}
}
