import React, { useState } from 'react'
import { Plus, Eye, EyeOff, Lock, Unlock, Trash2 } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'

export const TagsPanel: React.FC = () => {
	const layers = useSceneStore((s) => s.model.layers)
	const activeLayerId = useSceneStore((s) => s.model.activeLayerId)
	const [addingNew, setAddingNew] = useState(false)
	const [newName, setNewName] = useState('')

	const handleAdd = () => {
		if (!newName.trim()) return
		useSceneStore.getState().addLayerAction(newName.trim())
		setNewName('')
		setAddingNew(false)
	}

	const layerList = Object.values(layers)

	return (
		<PanelContainer
			title='Tags'
			headerAction={
				<button
					className='text-text-muted hover:text-text-main p-1 rounded-md hover:bg-item-active transition-colors'
					onClick={(e) => {
						e.stopPropagation()
						setAddingNew(true)
					}}
					title='Add tag'>
					<Plus size={14} />
				</button>
			}>
			{/* Column headers */}
			<div className='flex items-center px-4 py-2 bg-item-hover/50 border-b border-panel-border'>
				<div className='w-7' />
				<div className='w-7' />
				<div className='flex-1 text-[10px] text-text-muted font-semibold uppercase tracking-widest'>Name</div>
				<div className='text-[10px] text-text-muted w-8 text-center font-semibold uppercase tracking-widest'>Color</div>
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
				return (
					<div
						key={layer.id}
						className={`flex items-center gap-2 px-3 py-2 border-b border-panel-border/50 last:border-0 transition-colors
              ${isActive ? 'bg-accent-glass' : 'hover:bg-item-hover'}`}>
						{/* Visibility toggle */}
						<button
							className={`w-6 h-6 flex items-center justify-center rounded-md transition-colors shrink-0
                ${layer.visible ? 'text-text-main hover:bg-item-active' : 'text-text-muted hover:bg-item-active'}`}
							onClick={() => useSceneStore.getState().updateLayerAction(layer.id, { visible: !layer.visible })}
							title={layer.visible ? 'Hide layer' : 'Show layer'}>
							{layer.visible ? <Eye size={14} strokeWidth={1.5} /> : <EyeOff size={14} strokeWidth={1.5} />}
						</button>

						{/* Lock toggle */}
						<button
							className={`w-6 h-6 flex items-center justify-center rounded-md transition-colors shrink-0
                ${layer.locked ? 'text-accent-main hover:bg-item-active' : 'text-text-muted hover:bg-item-active'}`}
							onClick={() => useSceneStore.getState().updateLayerAction(layer.id, { locked: !layer.locked })}
							title={layer.locked ? 'Unlock layer' : 'Lock layer'}>
							{layer.locked ? <Lock size={13} strokeWidth={1.5} /> : <Unlock size={13} strokeWidth={1.5} />}
						</button>

						{/* Name */}
						<span
							className={`flex-1 text-xs cursor-pointer truncate px-1 py-0.5 rounded-sm transition-colors
                ${isActive ? 'font-medium text-accent-main' : 'text-text-main hover:text-accent-main'}
                ${!layer.visible ? 'opacity-50' : ''}`}
							onClick={() => useSceneStore.getState().setActiveLayer(layer.id)}>
							{isActive && <span className='mr-1.5 text-[10px]'>●</span>}
							{layer.name}
						</span>

						{/* Color dot */}
						<div
							className='w-4 h-4 rounded-sm border border-panel-border shadow-sm cursor-pointer shrink-0 mx-2'
							style={{ backgroundColor: layer.color }}
							title='Layer color'
						/>

						{/* Delete (only if not the only/active layer) */}
						{!isActive && layerList.length > 1 && (
							<button
								className='w-6 h-6 flex items-center justify-center text-text-muted hover:text-red-400 hover:bg-item-active rounded-md transition-colors shrink-0'
								onClick={() => useSceneStore.getState().removeLayerAction(layer.id)}>
								<Trash2 size={13} strokeWidth={1.5} />
							</button>
						)}
					</div>
				)
			})}
		</PanelContainer>
	)
}
