import React from 'react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'
import { formatLength } from '@/utils/math3d'

export const EntityInfo: React.FC = () => {
	const selection = useSceneStore((s) => s.selection)
	const model = useSceneStore((s) => s.model)

	const selectedIds = selection.ids

	if (selectedIds.length === 0) {
		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-6 text-xs text-text-muted text-center italic'>No entity selected</div>
			</PanelContainer>
		)
	}

	if (selectedIds.length > 1) {
		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-4 text-xs text-text-main'>
					<div className='font-medium mb-1.5 text-accent-main'>{selectedIds.length} entities selected</div>
					<div className='text-text-muted'>
						{selectedIds.filter((id) => model.faces[id]).length} faces, {selectedIds.filter((id) => model.edges[id]).length} edges
					</div>
				</div>
			</PanelContainer>
		)
	}

	const id = selectedIds[0]
	const face = model.faces[id]
	const edge = model.edges[id]
	const vertex = model.vertices[id]

	const renderField = (label: string, value: string) => (
		<div className='flex justify-between items-start py-1.5 border-b border-panel-border/50 last:border-0'>
			<span className='text-text-muted text-xs'>{label}</span>
			<span className='text-text-main text-xs font-mono text-right'>{value}</span>
		</div>
	)

	if (face) {
		const verts = face.vertices.map((vid) => model.vertices[vid])
		const positions = verts.map((v) => [v.x, v.y, v.z] as [number, number, number])

		// Calculate area (approximate)
		let area = 0
		const n = positions.length
		for (let i = 0; i < n; i++) {
			const a = positions[i]
			const b = positions[(i + 1) % n]
			area += a[0] * b[2] - b[0] * a[2]
		}
		area = Math.abs(area) / 2

		const mat = face.materialId ? model.materials[face.materialId] : null
		const layer = model.layers[face.layerId]

		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Face</div>
					{renderField('Vertices', `${face.vertices.length}`)}
					{renderField('Area', `${formatLength(area)}²`)}
					{renderField('Normal', face.normal.map((n) => n.toFixed(2)).join(', '))}
					{renderField('Material', mat?.name ?? 'Default')}
					{renderField('Layer', layer?.name ?? '—')}

					{/* Material color swatch */}
					{mat && (
						<div className='flex items-center gap-3 pt-2'>
							<span className='text-xs text-text-muted'>Color</span>
							<div className='w-5 h-5 rounded-md border border-panel-border shadow-sm' style={{ backgroundColor: mat.color }} />
							<span className='text-xs font-mono text-text-main'>{mat.color}</span>
						</div>
					)}

					{/* Change material */}
					<div className='pt-3'>
						<label className='text-xs text-text-muted block mb-1.5'>Assign Material</label>
						<select
							className='w-full text-xs bg-item-hover border border-panel-border text-text-main rounded-md px-2.5 py-1.5 focus:outline-none focus:border-accent-main transition-colors'
							value={face.materialId ?? ''}
							onChange={(e) => {
								const matId = e.target.value || null
								useSceneStore.getState().pushToHistory('Change Material')
								useSceneStore.getState().setFaceMaterialAction(id, matId)
							}}>
							<option value=''>Default</option>
							{Object.values(model.materials).map((m) => (
								<option key={m.id} value={m.id}>
									{m.name}
								</option>
							))}
						</select>
					</div>
				</div>
			</PanelContainer>
		)
	}

	if (edge) {
		const v1 = model.vertices[edge.v1]
		const v2 = model.vertices[edge.v2]
		const dx = v2.x - v1.x,
			dy = v2.y - v1.y,
			dz = v2.z - v1.z
		const length = Math.sqrt(dx * dx + dy * dy + dz * dz)

		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Edge</div>
					{renderField('Length', formatLength(length))}
					{renderField('Start', `${formatLength(v1.x)}, ${formatLength(v1.y)}, ${formatLength(v1.z)}`)}
					{renderField('End', `${formatLength(v2.x)}, ${formatLength(v2.y)}, ${formatLength(v2.z)}`)}
					{renderField('Soft', edge.soft ? 'Yes' : 'No')}
				</div>
			</PanelContainer>
		)
	}

	if (vertex) {
		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Vertex</div>
					{renderField('X', formatLength(vertex.x))}
					{renderField('Y', formatLength(vertex.y))}
					{renderField('Z', formatLength(vertex.z))}
				</div>
			</PanelContainer>
		)
	}

	return null
}
