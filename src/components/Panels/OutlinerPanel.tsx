import React from 'react'
import { Square } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'

export const OutlinerPanel: React.FC = () => {
	const model = useSceneStore((s) => s.model)
	const selection = useSceneStore((s) => s.selection)

	const faces = Object.values(model.faces)
	const edges = Object.values(model.edges)

	const totalVerts = Object.keys(model.vertices).length
	const totalEdges = edges.length
	const totalFaces = faces.length

	return (
		<PanelContainer title='Outliner'>
			<div className='px-4 py-3 text-xs text-text-muted border-b border-panel-border bg-item-hover/50'>
				<div className='flex justify-between py-0.5'>
					<span>Vertices:</span>
					<span className='font-mono text-text-main'>{totalVerts}</span>
				</div>
				<div className='flex justify-between py-0.5'>
					<span>Edges:</span>
					<span className='font-mono text-text-main'>{totalEdges}</span>
				</div>
				<div className='flex justify-between py-0.5'>
					<span>Faces:</span>
					<span className='font-mono text-text-main'>{totalFaces}</span>
				</div>
			</div>

			<div className='max-h-64 overflow-y-auto'>
				{faces.slice(0, 50).map((face) => {
					const isSelected = selection.ids.includes(face.id)
					const mat = face.materialId ? model.materials[face.materialId] : null
					return (
						<div
							key={face.id}
							className={`flex items-center gap-3 px-4 py-2 cursor-pointer text-xs transition-colors border-b border-panel-border/50 last:border-0
                ${isSelected ? 'bg-accent-glass text-accent-main' : 'text-text-main hover:bg-item-hover'}`}
							onClick={() => useSceneStore.getState().setSelection([face.id])}>
							<Square size={12} className={`shrink-0 ${isSelected ? 'text-accent-main' : 'text-text-muted'}`} strokeWidth={1.5} />
							<span className='flex-1 truncate font-medium'>Face ({face.vertices.length}v)</span>
							{mat && <div className='w-3.5 h-3.5 rounded-sm shrink-0 border border-panel-border shadow-sm' style={{ backgroundColor: mat.color }} />}
						</div>
					)
				})}
				{faces.length > 50 && <div className='px-4 py-3 text-xs text-text-muted text-center italic bg-item-hover/30'>+{faces.length - 50} more faces</div>}
			</div>
		</PanelContainer>
	)
}
