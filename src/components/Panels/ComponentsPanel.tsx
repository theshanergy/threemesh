import React, { useMemo, useState } from 'react'
import { Upload, Plus, MousePointer2, Trash2, Box } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { AccordionHeaderAction } from '@/components/ui/AccordionHeader'
import { Modal } from '@/components/Modal'
import { useSceneStore } from '@/store/sceneStore'
import { definitionCounts } from '@/core/entityCounts'
import { placeDefinitionInstance, deleteDefinitionWithInstances, selectDefinitionInstances } from '@/core/Components'
import { getDefinitionThumbnail } from '@/core/componentThumbnails'
import { purgeUnused } from '@/core/ModelInfo'
import { importForeignFile } from '@/core/fileIO'
import type { ComponentDefinition, SceneModel } from '@/types'

/**
 * Components panel (P3.9 — in-model component browser, "COMPONENTS" tab):
 * - Lists every ComponentDefinition with a solo-rendered thumbnail
 *   (core/componentThumbnails — offscreen render fitted to the definition
 *   bounds, cached per geometry object), name and instance count.
 *   Components (isGroup = false) list first; Group definitions sit in a
 *   collapsed "Groups" section below.
 * - Place: creates an instance at the origin, selects it and activates the
 *   Move tool (P3.3 paste pattern — cursor-ghost placement deferred).
 * - Import: File → Import machinery (STL/OBJ/FBX/glTF/SVG → definition + instance).
 * - Rename inline (double-click), delete (confirm modal when instances
 *   exist — deletes ALL instances), Select Instances, Purge Unused (same
 *   action as Model Info).
 */

const DefinitionRow: React.FC<{
	def: ComponentDefinition
	model: SceneModel
	count: number
	onDelete: (def: ComponentDefinition) => void
}> = ({ def, model, count, onDelete }) => {
	const [renaming, setRenaming] = useState(false)
	const [draft, setDraft] = useState(def.name)
	const thumbnail = getDefinitionThumbnail(model, def)

	const commitRename = () => {
		setRenaming(false)
		const name = draft.trim()
		if (!name || name === def.name) return
		const s = useSceneStore.getState()
		s.renameDefinitionAction(def.id, name)
		s.pushToHistory('Rename Component')
	}

	return (
		<div className='flex items-center gap-2 px-3 py-2 border-b border-panel-border/50 last:border-0 hover:bg-item-hover transition-colors'>
			{/* Thumbnail (solo definition render) */}
			<div className='w-10 h-10 shrink-0 rounded-md border border-panel-border bg-item-hover overflow-hidden flex items-center justify-center'>
				{thumbnail ? (
					<img src={thumbnail} alt={def.name} className='w-full h-full object-contain' draggable={false} />
				) : (
					<Box size={16} className='text-text-muted' strokeWidth={1.5} />
				)}
			</div>

			{/* Name (double-click renames) + instance count */}
			<div className='flex-1 min-w-0'>
				{renaming ? (
					<input
						autoFocus
						type='text'
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
						onBlur={commitRename}
						onKeyDown={(e) => {
							if (e.key === 'Enter') commitRename()
							if (e.key === 'Escape') setRenaming(false)
						}}
						className='w-full text-xs bg-panel-bg border border-accent-main text-text-main rounded px-1.5 py-0.5 focus:outline-none'
					/>
				) : (
					<div
						className='text-xs text-text-main truncate cursor-default'
						onDoubleClick={() => {
							setDraft(def.name)
							setRenaming(true)
						}}
						title={`${def.name} — double-click to rename`}>
						{def.name}
					</div>
				)}
				<div className='text-[10px] text-text-muted'>
					{count} instance{count === 1 ? '' : 's'}
				</div>
			</div>

			{/* Actions */}
			<button
				className='w-6 h-6 flex items-center justify-center text-text-muted hover:text-accent-main hover:bg-item-active rounded-md transition-colors shrink-0'
				onClick={() => placeDefinitionInstance(def.id)}
				title='Place instance (selects it and activates Move)'>
				<Plus size={14} strokeWidth={1.5} />
			</button>
			<button
				className='w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-main hover:bg-item-active rounded-md transition-colors shrink-0'
				onClick={() => selectDefinitionInstances(def.id)}
				title='Select instances'>
				<MousePointer2 size={13} strokeWidth={1.5} />
			</button>
			<button
				className='w-6 h-6 flex items-center justify-center text-text-muted hover:text-red-400 hover:bg-item-active rounded-md transition-colors shrink-0'
				onClick={() => onDelete(def)}
				title='Delete definition'>
				<Trash2 size={13} strokeWidth={1.5} />
			</button>
		</div>
	)
}

export const ComponentsPanel: React.FC = () => {
	const model = useSceneStore((s) => s.model)
	const [deleteTarget, setDeleteTarget] = useState<ComponentDefinition | null>(null)

	const { componentDefinitions, componentInstances } = model
	const counts = useMemo(() => definitionCounts({ componentDefinitions, componentInstances }), [componentDefinitions, componentInstances])
	const defs = Object.values(componentDefinitions)
	const components = defs.filter((d) => !d.isGroup)
	const groups = defs.filter((d) => d.isGroup)

	const requestDelete = (def: ComponentDefinition) => {
		if ((counts.get(def.id) ?? 0) === 0) {
			// No instances — delete straight away, no dialog.
			deleteDefinitionWithInstances(def.id)
			return
		}
		setDeleteTarget(def)
	}

	const handlePurge = () => {
		const s = useSceneStore.getState()
		const result = purgeUnused(s.model)
		if (result.model === s.model) return
		s.applyModel(result.model)
		s.pushToHistory('Purge Unused')
	}

	const emptyHint = (
		<div className='mx-3 my-3 rounded-md border border-panel-border/70 bg-item-hover/30 px-3 py-3 text-[11px] text-text-muted leading-relaxed'>
			No components yet. Select geometry and use Edit → Make Component…, or import a mesh file below.
		</div>
	)

	return (
		<div>
			<PanelContainer
				title='Components'
				headerAction={
					<AccordionHeaderAction
						onClick={(e) => {
							e.stopPropagation()
							void importForeignFile()
						}}
						title='Import as component (STL, OBJ, FBX, glTF, SVG)'>
						<Upload size={14} />
					</AccordionHeaderAction>
				}>
				{components.length === 0
					? emptyHint
					: components.map((def) => (
							<DefinitionRow key={def.id} def={def} model={model} count={counts.get(def.id) ?? 0} onDelete={requestDelete} />
						))}
				<div className='px-3 py-2 border-t border-panel-border/50'>
					<button
						className='text-xs bg-item-hover border border-panel-border text-text-main rounded-md px-3 py-1.5 hover:bg-item-active hover:border-accent-main transition-colors'
						onClick={handlePurge}
						title='Remove unused component definitions, materials and tags (same as Model Info)'>
						Purge Unused
					</button>
				</div>
			</PanelContainer>

			{/* Group definitions — collapsed by default */}
			<PanelContainer title={`Groups (${groups.length})`} defaultOpen={false}>
				{groups.length === 0 ? (
					<div className='px-4 py-3 text-xs text-text-muted'>No groups.</div>
				) : (
					groups.map((def) => (
						<DefinitionRow key={def.id} def={def} model={model} count={counts.get(def.id) ?? 0} onDelete={requestDelete} />
					))
				)}
			</PanelContainer>

			{/* Delete-with-instances confirm (P3.9) */}
			{deleteTarget && (
				<Modal title={`Delete "${deleteTarget.name}"`} onClose={() => setDeleteTarget(null)} widthClass='w-80'>
					<div className='px-4 py-4 space-y-3'>
						<p className='text-xs text-text-main leading-relaxed'>
							{counts.get(deleteTarget.id) ?? 0} instance{(counts.get(deleteTarget.id) ?? 0) === 1 ? '' : 's'} of this{' '}
							{deleteTarget.isGroup ? 'group' : 'component'} exist in the model. Deleting the definition removes them all.
						</p>
						<div className='flex flex-col gap-2'>
							<button
								className='text-xs bg-item-hover border border-panel-border text-red-400 rounded-md px-3 py-2 hover:bg-item-active transition-colors font-medium text-left'
								onClick={() => {
									deleteDefinitionWithInstances(deleteTarget.id)
									setDeleteTarget(null)
								}}>
								Delete definition and all instances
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
		</div>
	)
}
