/**
 * ScenesPanel — manages saved scenes stored in the model (model.scenes).
 *
 * Click a row to activate (animated camera transition), double-click the name
 * to rename, up/down to reorder, refresh to re-capture ("Update Scene"), and
 * per-scene include-toggles for which properties activation applies
 * (camera / style / layers — SketchUp's "properties to save").
 */

import React, { useEffect, useRef, useState } from 'react'
import { Plus, Camera, RefreshCw, Trash2, ChevronUp, ChevronDown } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { AccordionHeaderAction } from '@/components/ui/AccordionHeader'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { addSceneFromCurrentView, updateSceneFromCurrentView, activateScene } from '@/core/scenes'
import type { SceneRecord } from '@/types'

const INCLUDE_TOGGLES: { key: 'includeCamera' | 'includeStyle' | 'includeLayers'; label: string }[] = [
	{ key: 'includeCamera', label: 'Camera' },
	{ key: 'includeStyle', label: 'Style' },
	{ key: 'includeLayers', label: 'Layers' },
]

export const ScenesPanel: React.FC = () => {
	const scenes = useSceneStore((s) => s.model.scenes)
	const activeSceneId = useUIStore((s) => s.activeSceneId)

	const [renamingId, setRenamingId] = useState<string | null>(null)
	const [renameValue, setRenameValue] = useState('')
	const renameInputRef = useRef<HTMLInputElement>(null)

	useEffect(() => {
		if (renamingId) renameInputRef.current?.select()
	}, [renamingId])

	const commitRename = () => {
		if (renamingId) useSceneStore.getState().renameSceneAction(renamingId, renameValue)
		setRenamingId(null)
	}

	const renderRow = (scene: SceneRecord, idx: number) => {
		const isActive = scene.id === activeSceneId
		const isRenaming = scene.id === renamingId
		return (
			<div
				key={scene.id}
				className={`border-b border-panel-border/50 last:border-0 transition-colors cursor-pointer
					${isActive ? 'bg-accent-glass' : 'hover:bg-item-hover'}`}
				onClick={() => activateScene(scene.id)}>
				<div className='flex items-center gap-2.5 px-3 py-2'>
					{/* Thumbnail */}
					{scene.thumbnail ? (
						<img
							src={scene.thumbnail}
							alt={scene.name}
							className='w-16 h-10 object-cover rounded-sm border border-panel-border shrink-0'
							draggable={false}
						/>
					) : (
						<div className='w-16 h-10 flex items-center justify-center rounded-sm border border-panel-border bg-item-hover shrink-0'>
							<Camera size={14} className='text-text-muted' strokeWidth={1.5} />
						</div>
					)}

					{/* Name (double-click to rename) */}
					<div className='flex-1 min-w-0'>
						{isRenaming ? (
							<input
								ref={renameInputRef}
								autoFocus
								value={renameValue}
								onChange={(e) => setRenameValue(e.target.value)}
								onBlur={commitRename}
								onKeyDown={(e) => {
									if (e.key === 'Enter') commitRename()
									if (e.key === 'Escape') setRenamingId(null)
								}}
								onClick={(e) => e.stopPropagation()}
								className='w-full text-xs bg-panel-bg border border-accent-main text-text-main rounded-sm px-1.5 py-0.5 focus:outline-none'
							/>
						) : (
							<span
								className={`block text-xs truncate ${isActive ? 'text-accent-main font-medium' : 'text-text-main'}`}
								onDoubleClick={(e) => {
									e.stopPropagation()
									setRenamingId(scene.id)
									setRenameValue(scene.name)
								}}
								title={`${scene.name} — double-click to rename`}>
								{scene.name}
							</span>
						)}

						{/* Include toggles (SketchUp "properties to save") */}
						<div className='flex items-center gap-2.5 mt-1' onClick={(e) => e.stopPropagation()}>
							{INCLUDE_TOGGLES.map(({ key, label }) => (
								<label key={key} className='flex items-center gap-1 text-[10px] text-text-muted cursor-pointer hover:text-text-main transition-colors'>
									<input
										type='checkbox'
										checked={scene[key]}
										onChange={() =>
											useSceneStore.getState().updateSceneAction(scene.id, { [key]: !scene[key] }, 'Scene Properties')
										}
										className='w-3 h-3 accent-current'
									/>
									{label}
								</label>
							))}
						</div>
					</div>

					{/* Row actions */}
					<div className='flex flex-col gap-0.5 shrink-0' onClick={(e) => e.stopPropagation()}>
						<button
							className='w-5 h-4 flex items-center justify-center text-text-muted hover:text-text-main disabled:opacity-30 transition-colors'
							disabled={idx === 0}
							onClick={() => useSceneStore.getState().reorderSceneAction(scene.id, idx - 1)}
							title='Move up'>
							<ChevronUp size={12} />
						</button>
						<button
							className='w-5 h-4 flex items-center justify-center text-text-muted hover:text-text-main disabled:opacity-30 transition-colors'
							disabled={idx === scenes.length - 1}
							onClick={() => useSceneStore.getState().reorderSceneAction(scene.id, idx + 1)}
							title='Move down'>
							<ChevronDown size={12} />
						</button>
					</div>
					<div className='flex flex-col gap-0.5 shrink-0' onClick={(e) => e.stopPropagation()}>
						<button
							className='w-5 h-4 flex items-center justify-center text-text-muted hover:text-accent-main transition-colors'
							onClick={() => updateSceneFromCurrentView(scene.id)}
							title='Update scene from current view'>
							<RefreshCw size={11} />
						</button>
						<button
							className='w-5 h-4 flex items-center justify-center text-text-muted hover:text-red-400 transition-colors'
							onClick={() => {
								useSceneStore.getState().removeSceneAction(scene.id)
								if (useUIStore.getState().activeSceneId === scene.id) useUIStore.getState().setActiveScene(null)
							}}
							title='Delete scene'>
							<Trash2 size={11} />
						</button>
					</div>
				</div>
			</div>
		)
	}

	return (
		<PanelContainer
			title='Scenes'
			headerAction={
				<AccordionHeaderAction
					onClick={(e) => {
						e.stopPropagation()
						addSceneFromCurrentView()
					}}
					title='Add scene from current view'>
					<Plus size={14} />
				</AccordionHeaderAction>
			}>
			{scenes.length === 0 ? (
				<div className='mx-3 my-3 rounded-md border border-panel-border/70 bg-item-hover/30 px-3 py-3 text-center text-[11px] leading-relaxed text-text-muted'>
					No scenes yet. Use + to save the current view.
				</div>
			) : (
				<div className='py-0.5'>{scenes.map(renderRow)}</div>
			)}
		</PanelContainer>
	)
}
