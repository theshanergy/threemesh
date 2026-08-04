import React, { useRef, useState } from 'react'
import { Plus, Trash2, Edit2, Image as ImageIcon, X } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { AccordionHeaderAction } from '@/components/ui/AccordionHeader'
import { useSceneStore } from '@/store/sceneStore'
import { getToolManager } from '@/utils/globals'
import { imageFileToDataURL, DEFAULT_TEXTURE_SCALE } from '@/utils/textureImage'
import type { Material } from '@/types'
import type { PaintTool } from '@/tools/PaintTool'

export const MaterialsPanel: React.FC = () => {
	const materials = useSceneStore((s) => s.model.materials)
	const [editingId, setEditingId] = useState<string | null>(null)
	// Snapshot of the material when editing began — restored on Cancel.
	const [editOriginal, setEditOriginal] = useState<Material | null>(null)
	const [activeMaterialId, setActiveMaterialId] = useState<string | null>(null)
	const fileInputRef = useRef<HTMLInputElement>(null)

	const editing = editingId ? materials[editingId] : undefined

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
		useSceneStore.getState().pushToHistory('Add Material')
		setActiveMaterialId(id)
		;(getToolManager()?.getTool('paint') as PaintTool | undefined)?.setMaterial(id)
	}

	const handleEdit = (id: string) => {
		// Switching materials while an edit is open discards the open edit.
		if (editingId && editingId !== id && editOriginal) {
			useSceneStore.getState().updateMaterialAction(editingId, editOriginal)
		}
		setEditingId(id)
		setEditOriginal(materials[id])
	}

	// Live-preview edit: writes straight to the model (no history) so the
	// viewport updates as you drag the slider / pick a color. Save pushes ONE
	// history entry; Cancel restores the snapshot.
	const applyEdit = (updates: Partial<Material>) => {
		if (!editingId) return
		useSceneStore.getState().updateMaterialAction(editingId, updates)
	}

	const handleSaveEdit = () => {
		if (!editingId) return
		useSceneStore.getState().pushToHistory('Edit Material')
		setEditingId(null)
		setEditOriginal(null)
	}

	const handleCancelEdit = () => {
		if (editingId && editOriginal) {
			// Full snapshot restore (clears texture fields added during the edit —
			// updateMaterial shallow-merges, so explicitly write undefined).
			useSceneStore.getState().updateMaterialAction(editingId, {
				name: editOriginal.name,
				color: editOriginal.color,
				opacity: editOriginal.opacity,
				textureUrl: editOriginal.textureUrl,
				textureScaleU: editOriginal.textureScaleU,
				textureScaleV: editOriginal.textureScaleV,
			})
		}
		setEditingId(null)
		setEditOriginal(null)
	}

	const handleDelete = (id: string) => {
		if (editingId === id) {
			setEditingId(null)
			setEditOriginal(null)
		}
		useSceneStore.getState().removeMaterialAction(id)
		useSceneStore.getState().pushToHistory('Delete Material')
		if (activeMaterialId === id) setActiveMaterialId(null)
	}

	const handleSelect = (id: string) => {
		setActiveMaterialId(id)
		;(getToolManager()?.getTool('paint') as PaintTool | undefined)?.setMaterial(id)
	}

	const handleTextureFile = async (file: File) => {
		try {
			const dataUrl = await imageFileToDataURL(file)
			// Reset color to white so the texture renders untinted (the renderer
			// multiplies the map by the material color, SketchUp-colorize style).
			applyEdit({
				textureUrl: dataUrl,
				textureScaleU: DEFAULT_TEXTURE_SCALE,
				textureScaleV: DEFAULT_TEXTURE_SCALE,
				color: '#ffffff',
			})
		} catch (e) {
			console.warn('Texture import failed:', e)
		}
	}

	const handleRemoveTexture = () => {
		applyEdit({ textureUrl: undefined, textureScaleU: undefined, textureScaleV: undefined })
	}

	const swatchStyle = (mat: Material): React.CSSProperties =>
		mat.textureUrl
			? {
					backgroundImage: `url(${mat.textureUrl})`,
					backgroundSize: 'cover',
					backgroundPosition: 'center',
					opacity: mat.opacity,
				}
			: { backgroundColor: mat.color, opacity: mat.opacity }

	const matList = Object.values(materials)

	return (
		<PanelContainer
			title='Materials'
			headerAction={
				<AccordionHeaderAction
					onClick={(e) => {
						e.stopPropagation()
						handleAdd()
					}}
					title='Add material'>
					<Plus size={14} />
				</AccordionHeaderAction>
			}>
			{editing && (
				<div className='p-4 bg-item-hover border-b border-panel-border'>
					<div className='flex gap-3 mb-3'>
						<input
							type='color'
							value={editing.color}
							onChange={(e) => applyEdit({ color: e.target.value })}
							className='w-8 h-8 rounded-md border border-panel-border cursor-pointer bg-transparent p-0'
							title={editing.textureUrl ? 'Tint color (multiplies the texture)' : 'Color'}
						/>
						<input
							type='text'
							value={editing.name}
							onChange={(e) => applyEdit({ name: e.target.value })}
							className='flex-1 text-xs bg-panel-bg border border-panel-border text-text-main rounded-md px-2.5 focus:outline-none focus:border-accent-main transition-colors'
							placeholder='Material name'
						/>
					</div>

					{/* Opacity */}
					<div className='flex items-center gap-2 mb-3'>
						<span className='text-[10px] text-text-muted w-12'>Opacity</span>
						<input
							type='range'
							min={0.1}
							max={1}
							step={0.05}
							value={editing.opacity}
							onChange={(e) => applyEdit({ opacity: parseFloat(e.target.value) })}
							className='flex-1 accent-accent-main'
						/>
						<span className='text-[10px] text-text-main w-8 text-right tabular-nums'>{Math.round(editing.opacity * 100)}%</span>
					</div>

					{/* Texture */}
					<input
						ref={fileInputRef}
						type='file'
						accept='image/*'
						className='hidden'
						onChange={(e) => {
							const file = e.target.files?.[0]
							if (file) void handleTextureFile(file)
							e.target.value = ''
						}}
					/>
					<div className='flex items-center gap-2 mb-3'>
						{editing.textureUrl ? (
							<>
								<div
									className='w-8 h-8 rounded-md border border-panel-border shrink-0'
									style={{ backgroundImage: `url(${editing.textureUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }}
								/>
								<button
									onClick={() => fileInputRef.current?.click()}
									className='flex-1 text-xs bg-item-active text-text-main rounded-md px-2 py-1.5 hover:bg-panel-border transition-colors font-medium'>
									Replace…
								</button>
								<button
									onClick={handleRemoveTexture}
									title='Remove texture'
									className='text-xs bg-item-active text-text-main rounded-md px-2 py-1.5 hover:bg-panel-border transition-colors'>
									<X size={12} />
								</button>
							</>
						) : (
							<button
								onClick={() => fileInputRef.current?.click()}
								className='flex-1 flex items-center justify-center gap-1.5 text-xs bg-item-active text-text-main rounded-md px-2 py-1.5 hover:bg-panel-border transition-colors font-medium'>
								<ImageIcon size={12} />
								Texture…
							</button>
						)}
					</div>

					{/* Texture scale (world inches per repeat) */}
					{editing.textureUrl && (
						<div className='flex items-center gap-2 mb-3'>
							<span className='text-[10px] text-text-muted w-12'>Size (in)</span>
							<input
								type='number'
								min={0.1}
								step={1}
								value={editing.textureScaleU ?? DEFAULT_TEXTURE_SCALE}
								onChange={(e) => {
									const v = parseFloat(e.target.value)
									if (Number.isFinite(v) && v > 0) applyEdit({ textureScaleU: v })
								}}
								title='Texture width (inches per repeat)'
								className='w-16 text-xs bg-panel-bg border border-panel-border text-text-main rounded-md px-1.5 py-1 focus:outline-none focus:border-accent-main'
							/>
							<span className='text-[10px] text-text-muted'>×</span>
							<input
								type='number'
								min={0.1}
								step={1}
								value={editing.textureScaleV ?? DEFAULT_TEXTURE_SCALE}
								onChange={(e) => {
									const v = parseFloat(e.target.value)
									if (Number.isFinite(v) && v > 0) applyEdit({ textureScaleV: v })
								}}
								title='Texture height (inches per repeat)'
								className='w-16 text-xs bg-panel-bg border border-panel-border text-text-main rounded-md px-1.5 py-1 focus:outline-none focus:border-accent-main'
							/>
						</div>
					)}

					<div className='flex gap-2'>
						<button
							onClick={handleSaveEdit}
							className='flex-1 text-xs bg-accent-main text-white rounded-md px-2 py-1.5 hover:bg-accent-hover transition-colors font-medium'>
							Save
						</button>
						<button
							onClick={handleCancelEdit}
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
						<div className='w-full h-12' style={swatchStyle(mat)} />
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

			{matList.length === 0 && (
				<div className='mx-3 my-3 rounded-md border border-panel-border/70 bg-item-hover/30 px-3 py-3 text-center text-[11px] leading-relaxed text-text-muted'>
					No materials yet. Use + to create one.
				</div>
			)}
		</PanelContainer>
	)
}
