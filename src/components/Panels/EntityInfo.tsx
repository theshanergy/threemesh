import React, { useMemo, useState } from 'react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'
import { formatArea, formatLength, vec3Distance } from '@/utils/math3d'
import { getFaceArea } from '@/core/FaceGeometry'
import { parseMeasurement } from '@/utils/measurement'
import { instanceDisplayName, transformTranslation } from '@/core/GroupOperations'
import { getFocusModel, countDefinitionInstances } from '@/core/EditContext'
import { surfaceFaceIds } from '@/core/Connectivity'
import { assignTagToEntities } from '@/core/Layers'
import { setEntitiesHiddenWithHistory } from '@/core/Visibility'
import type { SceneModel, Vec3 } from '@/types'

/**
 * Soft/Smooth checkbox for one or more selected edges (P2.11). Checked when
 * EVERY edge carries the flag; toggling applies to all of them with a single
 * history entry.
 */
const EdgeFlagCheckbox: React.FC<{
	label: string
	flag: 'soft' | 'smooth'
	edgeIds: string[]
	model: SceneModel
}> = ({ label, flag, edgeIds, model }) => {
	const allSet = edgeIds.every((id) => model.edges[id]?.[flag])
	const toggle = () => {
		const updates: Record<string, { soft?: boolean; smooth?: boolean }> = {}
		for (const id of edgeIds) updates[id] = { [flag]: !allSet }
		const s = useSceneStore.getState()
		s.updateEdgesAction(updates)
		s.pushToHistory(`${!allSet ? 'Set' : 'Clear'} ${label} Edge${edgeIds.length === 1 ? '' : 's'}`)
	}
	return (
		<label className='flex items-center justify-between gap-2 text-xs text-text-main cursor-pointer select-none py-0.5'>
			<span className='text-text-muted'>{label}</span>
			<input type='checkbox' checked={allSet} onChange={toggle} className='accent-accent-main' />
		</label>
	)
}

/**
 * Hidden checkbox for faces/edges/instances (P3.5 — wires the P3.4 flags).
 * All-hidden semantics on multi-select; the selection is kept so the box can
 * be unchecked again.
 */
const HiddenCheckbox: React.FC<{ ids: string[]; model: SceneModel }> = ({ ids, model }) => {
	const hideable = ids.filter((id) => model.faces[id] || model.edges[id] || model.componentInstances[id])
	if (hideable.length === 0) return null
	const allHidden = hideable.every(
		(id) => (model.faces[id] ?? model.edges[id] ?? model.componentInstances[id])?.hidden,
	)
	return (
		<label className='flex items-center justify-between gap-2 text-xs text-text-main cursor-pointer select-none py-0.5'>
			<span className='text-text-muted'>Hidden</span>
			<input
				type='checkbox'
				checked={allHidden}
				onChange={() => setEntitiesHiddenWithHistory(hideable, !allHidden)}
				className='accent-accent-main'
			/>
		</label>
	)
}

/**
 * Tag (layer) assignment dropdown (P3.5). Multi-select shows the shared tag,
 * or a "(mixed)" placeholder when the selection spans tags.
 */
const TagSelect: React.FC<{ ids: string[]; model: SceneModel }> = ({ ids, model }) => {
	const taggable = ids.filter((id) => model.faces[id] || model.edges[id] || model.componentInstances[id])
	if (taggable.length === 0) return null
	const layerIds = taggable.map((id) => (model.faces[id] ?? model.edges[id] ?? model.componentInstances[id]).layerId)
	const shared = layerIds.every((l) => l === layerIds[0]) ? layerIds[0] : null
	const mixed = shared === null
	return (
		<div className='pt-2'>
			<label className='text-xs text-text-muted block mb-1.5'>Tag</label>
			<select
				className='w-full text-xs bg-item-hover border border-panel-border text-text-main rounded-md px-2.5 py-1.5 focus:outline-none focus:border-accent-main transition-colors'
				value={shared && model.layers[shared] ? shared : ''}
				onChange={(e) => {
					if (e.target.value) assignTagToEntities(taggable, e.target.value)
				}}>
				{(mixed || !shared || !model.layers[shared]) && (
					<option value='' disabled>
						{mixed ? '(mixed)' : '(none)'}
					</option>
				)}
				{Object.values(model.layers).map((l) => (
					<option key={l.id} value={l.id}>
						{l.name}
					</option>
				))}
			</select>
		</div>
	)
}

/** Small controlled text field that commits on Enter/blur. */
const RenameField: React.FC<{
	label: string
	value: string
	onCommit: (value: string) => void
}> = ({ label, value, onCommit }) => {
	const [draft, setDraft] = useState<string | null>(null)
	const commit = () => {
		if (draft !== null && draft.trim() && draft.trim() !== value) {
			onCommit(draft.trim())
		}
		setDraft(null)
	}
	return (
		<div className='flex justify-between items-center gap-2 py-1.5 border-b border-panel-border/50 last:border-0'>
			<span className='text-text-muted text-xs shrink-0'>{label}</span>
			<input
				className='flex-1 min-w-0 text-xs text-right bg-item-hover border border-panel-border rounded px-1.5 py-0.5 text-text-main focus:outline-none focus:border-accent-main transition-colors'
				value={draft ?? value}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={commit}
				onKeyDown={(e) => {
					if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
					if (e.key === 'Escape') setDraft(null)
				}}
			/>
		</div>
	)
}

/**
 * Editable vertex coordinate (P3.5). Displays in model units; a typed value
 * parses through the VCB grammar (plain numbers = model unit, explicit units
 * win) and moves the vertex in world inches. One history entry per commit.
 */
const CoordField: React.FC<{
	label: string
	vertexId: string
	axis: 0 | 1 | 2
	model: SceneModel
}> = ({ label, vertexId, axis, model }) => {
	const [draft, setDraft] = useState<string | null>(null)
	const v = model.vertices[vertexId]
	const value = v ? [v.x, v.y, v.z][axis] : 0
	const commit = () => {
		const raw = draft
		setDraft(null)
		if (raw === null || !v) return
		const parsed = parseMeasurement(raw)
		if (!parsed || parsed.kind !== 'length') return
		const pos: Vec3 = [v.x, v.y, v.z]
		if (Math.abs(parsed.value - pos[axis]) < 1e-9) return
		pos[axis] = parsed.value
		const s = useSceneStore.getState()
		s.moveVerticesAction(new Map([[vertexId, pos]]))
		s.pushToHistory('Move Vertex')
	}
	return (
		<div className='flex justify-between items-center gap-2 py-1.5 border-b border-panel-border/50 last:border-0'>
			<span className='text-text-muted text-xs shrink-0'>{label}</span>
			<input
				className='flex-1 min-w-0 text-xs font-mono text-right bg-item-hover border border-panel-border rounded px-1.5 py-0.5 text-text-main focus:outline-none focus:border-accent-main transition-colors'
				value={draft ?? formatLength(value)}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={commit}
				onKeyDown={(e) => {
					if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
					if (e.key === 'Escape') setDraft(null)
				}}
			/>
		</div>
	)
}

export const EntityInfo: React.FC = () => {
	const selection = useSceneStore((s) => s.selection)
	const fullModel = useSceneStore((s) => s.model)
	const editingPath = useSceneStore((s) => s.editingPath)

	// Selection ids are context-local — resolve entities against the open
	// edit context's focus model (identical to the root model when no
	// context is open).
	const model = useMemo(() => getFocusModel(fullModel, editingPath), [fullModel, editingPath])

	const selectedIds = selection.ids

	if (selectedIds.length === 0) {
		return (
			<PanelContainer title='Entity Info'>
				<div className='mx-3 my-3 rounded-md border border-panel-border/70 bg-item-hover/30 px-3 py-3 text-center'>
					<div className='text-xs font-medium text-text-main'>Nothing selected</div>
					<div className='mt-1 text-[11px] leading-relaxed text-text-muted'>Select geometry to inspect and edit its properties.</div>
				</div>
			</PanelContainer>
		)
	}

	if (selectedIds.length > 1) {
		const selectedEdgeIds = selectedIds.filter((id) => model.edges[id])

		// SketchUp surface: a selection that is EXACTLY one complete soft-edge-
		// welded face set reads as "Surface" with the summed (hole-aware) area.
		const selectedFaceIds = selectedIds.filter((id) => model.faces[id])
		if (selectedFaceIds.length === selectedIds.length) {
			const surface = surfaceFaceIds(model, selectedFaceIds[0])
			const isOneSurface =
				surface.length === selectedFaceIds.length && selectedFaceIds.every((id) => surface.includes(id))
			if (isOneSurface) {
				const area = selectedFaceIds.reduce((sum, id) => sum + getFaceArea(model, model.faces[id]), 0)
				return (
					<PanelContainer title='Entity Info'>
						<div className='px-4 py-3 space-y-1'>
							<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Surface</div>
							<div className='flex justify-between items-start py-1.5 border-b border-panel-border/50'>
								<span className='text-text-muted text-xs'>Faces</span>
								<span className='text-text-main text-xs font-mono text-right'>{selectedFaceIds.length}</span>
							</div>
							<div className='flex justify-between items-start py-1.5'>
								<span className='text-text-muted text-xs'>Area</span>
								<span className='text-text-main text-xs font-mono text-right'>{formatArea(area)}</span>
							</div>
							<TagSelect ids={selectedIds} model={model} />
							<div className='pt-2'>
								<HiddenCheckbox ids={selectedIds} model={model} />
							</div>
						</div>
					</PanelContainer>
				)
			}
		}

		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-4 text-xs text-text-main'>
					<div className='font-medium mb-1.5 text-accent-main'>{selectedIds.length} entities selected</div>
					<div className='text-text-muted'>
						{selectedIds.filter((id) => model.faces[id]).length} faces, {selectedEdgeIds.length} edges
						{selectedIds.some((id) => model.componentInstances[id]) && `, ${selectedIds.filter((id) => model.componentInstances[id]).length} groups/components`}
					</div>
					<TagSelect ids={selectedIds} model={model} />
					<div className='mt-3 pt-2 border-t border-panel-border/50 space-y-1'>
						<HiddenCheckbox ids={selectedIds} model={model} />
						{selectedEdgeIds.length > 0 && (
							<>
								<EdgeFlagCheckbox label='Soft' flag='soft' edgeIds={selectedEdgeIds} model={model} />
								<EdgeFlagCheckbox label='Smooth' flag='smooth' edgeIds={selectedEdgeIds} model={model} />
							</>
						)}
					</div>
				</div>
			</PanelContainer>
		)
	}

	const id = selectedIds[0]
	const face = model.faces[id]
	const edge = model.edges[id]
	const vertex = model.vertices[id]
	const instance = model.componentInstances[id]

	const renderField = (label: string, value: string) => (
		<div className='flex justify-between items-start py-1.5 border-b border-panel-border/50 last:border-0'>
			<span className='text-text-muted text-xs'>{label}</span>
			<span className='text-text-main text-xs font-mono text-right'>{value}</span>
		</div>
	)

	if (instance) {
		const def = model.componentDefinitions[instance.definitionId]
		const translation = transformTranslation(instance.transform)
		const instanceCount = def ? countDefinitionInstances(fullModel, def.id) : 0
		const childCount = def ? Object.keys(def.geometry.instances ?? {}).length : 0
		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>{def?.isGroup ? 'Group' : 'Component'}</div>
					<RenameField
						label='Name'
						value={instanceDisplayName(model, instance)}
						onCommit={(name) => {
							const s = useSceneStore.getState()
							s.renameInstanceAction(instance.id, name)
							s.pushToHistory('Rename')
						}}
					/>
					{!def?.isGroup && def && (
						<RenameField
							label='Definition'
							value={def.name}
							onCommit={(name) => {
								const s = useSceneStore.getState()
								s.renameDefinitionAction(def.id, name)
								s.pushToHistory('Rename')
							}}
						/>
					)}
					{!def?.isGroup && renderField('Instances', `${instanceCount}`)}
					{renderField('Faces', `${def ? Object.keys(def.geometry.faces).length : 0}`)}
					{renderField('Edges', `${def ? Object.keys(def.geometry.edges).length : 0}`)}
					{childCount > 0 && renderField('Nested', `${childCount} group${childCount === 1 ? '' : 's'}/components`)}
					{renderField('Position', translation.map((n) => formatLength(n)).join(', '))}
					<TagSelect ids={[instance.id]} model={model} />
					<div className='pt-2'>
						<HiddenCheckbox ids={[instance.id]} model={model} />
					</div>
				</div>
			</PanelContainer>
		)
	}

	if (face) {
		const verts = face.vertices.map((vid) => model.vertices[vid])
		const positions = verts.map((v) => [v.x, v.y, v.z] as Vec3)

		// Outer loop minus hole loops (P0.4 island support).
		const area = getFaceArea(model, face)
		// Perimeter = sum of boundary segment lengths (P3.5).
		let perimeter = 0
		for (let i = 0; i < positions.length; i++) {
			perimeter += vec3Distance(positions[i], positions[(i + 1) % positions.length])
		}

		const mat = face.materialId ? model.materials[face.materialId] : null

		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Face</div>
					{renderField('Vertices', `${face.vertices.length}`)}
					{renderField('Area', formatArea(area))}
					{renderField('Perimeter', formatLength(perimeter))}
					{renderField('Normal', face.normal.map((n) => n.toFixed(2)).join(', '))}
					{renderField('Material', mat?.name ?? 'Default')}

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
								useSceneStore.getState().setFaceMaterialAction(id, matId)
								useSceneStore.getState().pushToHistory('Change Material')
							}}>
							<option value=''>Default</option>
							{Object.values(model.materials).map((m) => (
								<option key={m.id} value={m.id}>
									{m.name}
								</option>
							))}
						</select>
					</div>

					<TagSelect ids={[face.id]} model={model} />
					<div className='pt-2'>
						<HiddenCheckbox ids={[face.id]} model={model} />
					</div>
				</div>
			</PanelContainer>
		)
	}

	if (edge) {
		const v1 = model.vertices[edge.v1]
		const v2 = model.vertices[edge.v2]
		const length = vec3Distance([v1.x, v1.y, v1.z], [v2.x, v2.y, v2.z])

		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Edge</div>
					{/* Length display only — editable edge length (stretching to a typed
					    length) is deliberately skipped this pass (P3.5 annotation). */}
					{renderField('Length', formatLength(length))}
					{renderField('Start', `${formatLength(v1.x)}, ${formatLength(v1.y)}, ${formatLength(v1.z)}`)}
					{renderField('End', `${formatLength(v2.x)}, ${formatLength(v2.y)}, ${formatLength(v2.z)}`)}
					<TagSelect ids={[edge.id]} model={model} />
					<div className='pt-2 space-y-1'>
						<HiddenCheckbox ids={[edge.id]} model={model} />
						<EdgeFlagCheckbox label='Soft' flag='soft' edgeIds={[edge.id]} model={model} />
						<EdgeFlagCheckbox label='Smooth' flag='smooth' edgeIds={[edge.id]} model={model} />
					</div>
				</div>
			</PanelContainer>
		)
	}

	if (vertex) {
		return (
			<PanelContainer title='Entity Info'>
				<div className='px-4 py-3 space-y-1'>
					<div className='text-xs font-semibold text-text-main mb-3 uppercase tracking-wider'>Vertex</div>
					{/* Editable coordinates (P3.5): typed values parse in model units. */}
					<CoordField label='X' vertexId={vertex.id} axis={0} model={model} />
					<CoordField label='Y' vertexId={vertex.id} axis={1} model={model} />
					<CoordField label='Z' vertexId={vertex.id} axis={2} model={model} />
				</div>
			</PanelContainer>
		)
	}

	return null
}
