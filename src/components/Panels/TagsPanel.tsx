import React, { useMemo, useRef, useState } from 'react'
import { Plus, Eye, EyeOff, Lock, Unlock, Trash2 } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { AccordionHeaderAction } from '@/components/ui/AccordionHeader'
import { Modal } from '@/components/Modal'
import { useSceneStore } from '@/store/sceneStore'
import { deleteTag, getDefaultLayerId } from '@/core/Layers'
import { layerCounts } from '@/core/entityCounts'
import type { Layer } from '@/types'

/**
 * Tags panel (P3.6): active-tag radio (draw target), rename via double-click,
 * real color picker writing layer.color (feeds the color-by-tag style),
 * per-tag entity counts, pinned default ("Untagged") row, and delete with a
 * reassign-vs-delete-entities choice (tiny modal on the Modal shell).
 */
export const TagsPanel: React.FC = () => {
	const model = useSceneStore((s) => s.model)
	const { layers, activeLayerId, faces, edges, componentDefinitions, componentInstances, annotations } = model
	const counts = useMemo(
		() => layerCounts({ faces, edges, componentDefinitions, componentInstances, annotations }),
		[faces, edges, componentDefinitions, componentInstances, annotations],
	)
	const [addingNew, setAddingNew] = useState(false)
	const [newName, setNewName] = useState('')
	const [renamingId, setRenamingId] = useState<string | null>(null)
	const [renameDraft, setRenameDraft] = useState('')
	const [deleteTarget, setDeleteTarget] = useState<Layer | null>(null)
	const deleteCount = deleteTarget ? counts.get(deleteTarget.id) ?? 0 : 0
	// Color at picker-open time, so one history entry lands per pick session.
	const colorSession = useRef<{ id: string; initial: string } | null>(null)

	const defaultLayerId = getDefaultLayerId(model)

	const handleAdd = () => {
		if (!newName.trim()) return
		useSceneStore.getState().addLayerAction(newName.trim())
		useSceneStore.getState().pushToHistory('Add Tag')
		setNewName('')
		setAddingNew(false)
	}

	const commitRename = (layer: Layer) => {
		const name = renameDraft.trim()
		setRenamingId(null)
		if (!name || name === layer.name) return
		useSceneStore.getState().updateLayerAction(layer.id, { name })
		useSceneStore.getState().pushToHistory('Rename Tag')
	}

	// Default ("Untagged") row pinned first, then the rest in insertion order.
	const layerList = [
		...Object.values(layers).filter((l) => l.id === defaultLayerId),
		...Object.values(layers).filter((l) => l.id !== defaultLayerId),
	]

	const requestDelete = (layer: Layer) => {
		if (!counts.has(layer.id)) {
			// Unused tag — delete straight away, no dialog.
			useSceneStore.getState().removeLayerAction(layer.id)
			useSceneStore.getState().pushToHistory('Delete Tag')
			return
		}
		setDeleteTarget(layer)
	}

	return (
		<PanelContainer
			title='Tags'
			headerAction={
				<AccordionHeaderAction
					onClick={(e) => {
						e.stopPropagation()
						setAddingNew(true)
					}}
					title='Add tag'>
					<Plus size={14} />
				</AccordionHeaderAction>
			}>
			{/* Column headers */}
			<div className='flex items-center px-3 py-2 bg-item-hover/50 border-b border-panel-border'>
				<div className='w-5 text-[10px] text-text-muted font-semibold uppercase tracking-widest text-center' title='Active tag (draw target)'>
					●
				</div>
				<div className='w-6' />
				<div className='w-6' />
				<div className='flex-1 pl-2 text-[10px] text-text-muted font-semibold uppercase tracking-widest'>Name</div>
				<div className='text-[10px] text-text-muted w-8 text-center font-semibold uppercase tracking-widest'>Color</div>
				<div className='w-6' />
			</div>

			{addingNew && (
				<div className='flex items-center gap-2 px-3 py-2 border-b border-panel-border bg-item-hover'>
					<input
						autoFocus
						type='text'
						value={newName}
						onChange={(e) => setNewName(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter') handleAdd()
							if (e.key === 'Escape') {
								setAddingNew(false)
								setNewName('')
							}
						}}
						placeholder='Tag name...'
						className='flex-1 text-xs bg-panel-bg border border-panel-border text-text-main rounded-md px-2.5 py-1.5 focus:outline-none focus:border-accent-main transition-colors'
					/>
					<button onClick={handleAdd} className='text-xs bg-accent-main text-white rounded-md px-3 py-1.5 hover:bg-accent-hover transition-colors font-medium'>
						Add
					</button>
					<button
						onClick={() => {
							setAddingNew(false)
							setNewName('')
						}}
						className='text-xs text-text-muted hover:text-text-main p-1.5 rounded-md hover:bg-item-active transition-colors'>
						✕
					</button>
				</div>
			)}

			{layerList.map((layer) => {
				const isActive = layer.id === activeLayerId
				const isDefault = layer.id === defaultLayerId
				const count = counts.get(layer.id) ?? 0
				return (
					<div
						key={layer.id}
						className={`flex items-center gap-1.5 px-3 py-2 border-b border-panel-border/50 last:border-0 transition-colors
              ${isActive ? 'bg-accent-glass' : 'hover:bg-item-hover'}`}>
						{/* Active-tag radio (draw target) */}
						<input
							type='radio'
							name='active-tag'
							checked={isActive}
							onChange={() => useSceneStore.getState().setActiveLayer(layer.id)}
							className='accent-accent-main shrink-0 cursor-pointer'
							title='Set as active tag (new geometry draws on it)'
						/>

						{/* Visibility toggle */}
						<button
							className={`w-6 h-6 flex items-center justify-center rounded-md transition-colors shrink-0
                ${layer.visible ? 'text-text-main hover:bg-item-active' : 'text-text-muted hover:bg-item-active'}`}
							onClick={() => {
								useSceneStore.getState().updateLayerAction(layer.id, { visible: !layer.visible })
								useSceneStore.getState().pushToHistory(layer.visible ? 'Hide Tag' : 'Show Tag')
							}}
							title={layer.visible ? 'Hide layer' : 'Show layer'}>
							{layer.visible ? <Eye size={14} strokeWidth={1.5} /> : <EyeOff size={14} strokeWidth={1.5} />}
						</button>

						{/* Lock toggle */}
						<button
							className={`w-6 h-6 flex items-center justify-center rounded-md transition-colors shrink-0
                ${layer.locked ? 'text-accent-main hover:bg-item-active' : 'text-text-muted hover:bg-item-active'}`}
							onClick={() => {
								useSceneStore.getState().updateLayerAction(layer.id, { locked: !layer.locked })
								useSceneStore.getState().pushToHistory(layer.locked ? 'Unlock Tag' : 'Lock Tag')
							}}
							title={layer.locked ? 'Unlock layer' : 'Lock layer'}>
							{layer.locked ? <Lock size={13} strokeWidth={1.5} /> : <Unlock size={13} strokeWidth={1.5} />}
						</button>

						{/* Name (double-click renames) + entity count */}
						{renamingId === layer.id ? (
							<input
								autoFocus
								type='text'
								value={renameDraft}
								onChange={(e) => setRenameDraft(e.target.value)}
								onBlur={() => commitRename(layer)}
								onKeyDown={(e) => {
									if (e.key === 'Enter') commitRename(layer)
									if (e.key === 'Escape') setRenamingId(null)
								}}
								className='flex-1 min-w-0 text-xs bg-panel-bg border border-accent-main text-text-main rounded px-1.5 py-0.5 focus:outline-none'
							/>
						) : (
							<span
								className={`flex-1 min-w-0 text-xs truncate px-1 py-0.5 rounded-sm transition-colors cursor-default
                  ${isActive ? 'font-medium text-accent-main' : 'text-text-main'}
                  ${!layer.visible ? 'opacity-50' : ''}`}
								onDoubleClick={() => {
									setRenamingId(layer.id)
									setRenameDraft(layer.name)
								}}
								title={`${layer.name} — double-click to rename`}>
								{isDefault ? 'Untagged' : layer.name}
								<span className='ml-1.5 text-[10px] text-text-muted font-mono'>{count}</span>
							</span>
						)}

						{/* Color picker (writes layer.color — drives color-by-tag) */}
						<input
							type='color'
							value={layer.color}
							onChange={(e) => {
								// First change of a pick session records the pre-change color;
								// further drags live-preview WITHOUT history entries.
								if (colorSession.current?.id !== layer.id) {
									colorSession.current = { id: layer.id, initial: layer.color }
								}
								useSceneStore.getState().updateLayerAction(layer.id, { color: e.target.value })
							}}
							onBlur={(e) => {
								// Picker closed — ONE history entry for the whole session.
								const session = colorSession.current
								colorSession.current = null
								if (session?.id === layer.id && session.initial !== e.target.value) {
									useSceneStore.getState().pushToHistory('Change Tag Color')
								}
							}}
							className='w-5 h-5 shrink-0 mx-1.5 rounded-sm border border-panel-border cursor-pointer bg-transparent p-0'
							title='Tag color (used by View → Face Style: Color by Tag)'
						/>

						{/* Delete (default tag is not deletable) */}
						{!isDefault && layerList.length > 1 ? (
							<button
								className='w-6 h-6 flex items-center justify-center text-text-muted hover:text-red-400 hover:bg-item-active rounded-md transition-colors shrink-0'
								onClick={() => requestDelete(layer)}
								title='Delete tag'>
								<Trash2 size={13} strokeWidth={1.5} />
							</button>
						) : (
							<div className='w-6 shrink-0' />
						)}
					</div>
				)
			})}

			{/* Delete-with-entities choice (P3.6) */}
			{deleteTarget && (
				<Modal title={`Delete Tag "${deleteTarget.name}"`} onClose={() => setDeleteTarget(null)} widthClass='w-80'>
					<div className='px-4 py-4 space-y-3'>
						<p className='text-xs text-text-main leading-relaxed'>
							{deleteCount} {deleteCount === 1 ? 'entity uses' : 'entities use'} this tag. Choose what happens when you delete it.
						</p>
						<div className='flex flex-col gap-2'>
							<button
								className='text-xs bg-accent-main text-white rounded-md px-3 py-2 hover:bg-accent-hover transition-colors font-medium text-left'
								onClick={() => {
									deleteTag(deleteTarget.id, 'reassign')
									setDeleteTarget(null)
								}}>
								Reassign to Untagged
							</button>
							<button
								className='text-xs bg-item-hover border border-panel-border text-red-400 rounded-md px-3 py-2 hover:bg-item-active transition-colors font-medium text-left'
								onClick={() => {
									deleteTag(deleteTarget.id, 'delete')
									setDeleteTarget(null)
								}}>
								Delete the entities
							</button>
							<button
								className='text-xs text-text-muted rounded-md px-3 py-2 hover:bg-item-hover hover:text-text-main transition-colors text-left'
								onClick={() => setDeleteTarget(null)}>
								Cancel
							</button>
						</div>
					</div>
				</Modal>
			)}
		</PanelContainer>
	)
}
