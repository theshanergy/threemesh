import React, { useState } from 'react'
import { Plus, Trash2, Edit2 } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'
import { getToolManager } from '@/utils/globals'
import type { PaintTool } from '@/tools/PaintTool'

export const MaterialsPanel: React.FC = () => {
	const materials = useSceneStore((s) => s.model.materials)
	const [editingId, setEditingId] = useState<string | null>(null)
	const [editColor, setEditColor] = useState('#ffffff')
	const [editName, setEditName] = useState('')
	const [activeMaterialId, setActiveMaterialId] = useState<string | null>(null)

	const handleAdd = () => {
		const id = useSceneStore.getState().addMaterialAction({
			name: `Material ${Object.keys(materials).length + 1}`,
			color:
				'#' +
				Math.floor(Math.random() * 0xffffff)
					.toString(16)
					.padStart(6, '0'),
			opacity: 1,
		})
		setActiveMaterialId(id)
		;(getToolManager()?.getTool('paint') as PaintTool | undefined)?.setMaterial(id)
	}

	const handleEdit = (id: string) => {
		const mat = materials[id]
		setEditingId(id)
		setEditColor(mat.color)
		setEditName(mat.name)
	}

	const handleSaveEdit = () => {
		if (!editingId) return
		useSceneStore.getState().updateMaterialAction(editingId, { name: editName, color: editColor })
		setEditingId(null)
	}

	const handleDelete = (id: string) => {
		useSceneStore.getState().removeMaterialAction(id)
		if (activeMaterialId === id) setActiveMaterialId(null)
	}

	const handleSelect = (id: string) => {
		setActiveMaterialId(id)
		;(getToolManager()?.getTool('paint') as PaintTool | undefined)?.setMaterial(id)
	}

	const matList = Object.values(materials)

	return (
		<PanelContainer
			title='Materials'
			headerAction={
				<button
					className='text-text-muted hover:text-text-main p-1 rounded-md hover:bg-item-active transition-colors'
					onClick={(e) => {
						e.stopPropagation()
						handleAdd()
					}}
					title='Add material'>
					<Plus size={14} />
				</button>
			}>
			{editingId && (
				<div className='p-4 bg-item-hover border-b border-panel-border'>
					<div className='flex gap-3 mb-3'>
						<input
							type='color'
							value={editColor}
							onChange={(e) => setEditColor(e.target.value)}
							className='w-8 h-8 rounded-md border border-panel-border cursor-pointer bg-transparent p-0'
						/>
						<input
							type='text'
							value={editName}
							onChange={(e) => setEditName(e.target.value)}
							className='flex-1 text-xs bg-panel-bg border border-panel-border text-text-main rounded-md px-2.5 focus:outline-none focus:border-accent-main transition-colors'
							placeholder='Material name'
						/>
					</div>
					<div className='flex gap-2'>
						<button
							onClick={handleSaveEdit}
							className='flex-1 text-xs bg-accent-main text-white rounded-md px-2 py-1.5 hover:bg-accent-hover transition-colors font-medium'>
							Save
						</button>
						<button
							onClick={() => setEditingId(null)}
							className='flex-1 text-xs bg-item-active text-text-main rounded-md px-2 py-1.5 hover:bg-panel-border transition-colors font-medium'>
							Cancel
						</button>
					</div>
				</div>
			)}

			<div className='grid grid-cols-4 gap-2 p-3'>
				{matList.map((mat) => (
					<div
						key={mat.id}
						className={`relative group cursor-pointer rounded-md overflow-hidden transition-all duration-200
              ${activeMaterialId === mat.id ? 'ring-2 ring-accent-main ring-offset-1 ring-offset-panel-bg' : 'ring-1 ring-panel-border hover:ring-text-muted'}`}
						onClick={() => handleSelect(mat.id)}
						title={mat.name}>
						<div className='w-full h-12' style={{ backgroundColor: mat.color, opacity: mat.opacity }} />
						<div className='px-1.5 py-1 bg-item-hover border-t border-panel-border'>
							<span className='text-[10px] text-text-main truncate block leading-tight font-medium'>{mat.name}</span>
						</div>
						{/* Edit/delete overlay */}
						<div className='absolute top-1 right-1 gap-1 hidden group-hover:flex'>
							<button
								className='p-1 bg-panel-glass backdrop-blur-md rounded-md shadow-sm text-text-main hover:text-accent-main transition-colors'
								onClick={(e) => {
									e.stopPropagation()
									handleEdit(mat.id)
								}}>
								<Edit2 size={10} />
							</button>
							<button
								className='p-1 bg-panel-glass backdrop-blur-md rounded-md shadow-sm text-text-main hover:text-red-400 transition-colors'
								onClick={(e) => {
									e.stopPropagation()
									handleDelete(mat.id)
								}}>
								<Trash2 size={10} />
							</button>
						</div>
					</div>
				))}
			</div>

			{matList.length === 0 && <div className='px-4 py-6 text-xs text-text-muted text-center italic'>No materials. Click + to add.</div>}
		</PanelContainer>
	)
}
