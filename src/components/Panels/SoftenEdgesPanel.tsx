import React, { useMemo, useRef, useState } from 'react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'
import { getFocusModel } from '@/core/EditContext'
import { softenStats, edgeKey } from '@/core/SoftenEdges'
import type { SceneModel } from '@/types'

/**
 * Soften Edges panel (P2.11, SketchUp's "Soften Edges" dialog):
 * - Angle threshold slider (0–180°): every edge in scope with exactly two
 *   adjacent faces becomes soft+smooth when its dihedral angle is at or below
 *   the threshold, and unsoftened when above it.
 * - "Soften coplanar": include edges whose adjacent faces are coplanar.
 * - Scope: the current selection's edges (selected edges + boundary edges of
 *   selected faces); with no edges in the selection the whole model (or the
 *   open edit context) is affected.
 *
 * Live preview: slider drags write to the model WITHOUT history; ONE history
 * entry is pushed on release (pointer up / key up), matching the
 * MaterialsPanel preview-then-commit pattern.
 */

/** Edge ids affected by the current selection; null = whole model scope. */
function computeScope(model: SceneModel, selectedIds: string[]): string[] | null {
	const edgeIds = new Set<string>()
	// Vertex-pair → edge id lookup, built once (faces reference edges implicitly).
	let pairMap: Map<string, string> | null = null
	for (const id of selectedIds) {
		if (model.edges[id]) {
			edgeIds.add(id)
			continue
		}
		const face = model.faces[id]
		if (!face) continue
		if (!pairMap) {
			pairMap = new Map()
			for (const e of Object.values(model.edges)) pairMap.set(edgeKey(e.v1, e.v2), e.id)
		}
		// Boundary edges of selected faces join the scope (SketchUp behavior).
		const verts = face.vertices
		for (let i = 0; i < verts.length; i++) {
			const eid = pairMap.get(edgeKey(verts[i], verts[(i + 1) % verts.length]))
			if (eid) edgeIds.add(eid)
		}
	}
	return edgeIds.size > 0 ? [...edgeIds] : null
}

export const SoftenEdgesPanel: React.FC = () => {
	const selection = useSceneStore((s) => s.selection)
	const fullModel = useSceneStore((s) => s.model)
	const editingPath = useSceneStore((s) => s.editingPath)
	const model = useMemo(() => getFocusModel(fullModel, editingPath), [fullModel, editingPath])

	const [angle, setAngle] = useState(20)
	const [coplanar, setCoplanar] = useState(false)
	// True while an uncommitted preview is in the model (slider mid-drag).
	const dirtyRef = useRef(false)

	const scope = useMemo(() => computeScope(model, selection.ids), [model, selection])
	const stats = useMemo(() => softenStats(model, scope), [model, scope])

	const preview = (deg: number, cop: boolean) => {
		const changed = useSceneStore
			.getState()
			.softenEdgesByAngleAction(scope, (deg * Math.PI) / 180, cop)
		if (changed) dirtyRef.current = true
	}

	const commit = () => {
		if (!dirtyRef.current) return
		dirtyRef.current = false
		useSceneStore.getState().pushToHistory('Soften Edges')
	}

	return (
		<PanelContainer title='Soften Edges'>
			<div className='px-4 py-3 space-y-3'>
				<div className='text-xs text-text-muted'>
					{scope
						? `Applying to ${scope.length} selected edge${scope.length === 1 ? '' : 's'}`
						: 'No edges selected — applying to the whole model'}
				</div>

				<div>
					<div className='flex justify-between items-center mb-1'>
						<span className='text-xs text-text-muted'>Angle between normals</span>
						<span className='text-xs text-text-main font-mono tabular-nums'>{angle}°</span>
					</div>
					<input
						type='range'
						min={0}
						max={180}
						step={1}
						value={angle}
						className='w-full accent-accent-main'
						onChange={(e) => {
							const v = parseInt(e.target.value, 10)
							setAngle(v)
							preview(v, coplanar)
						}}
						onPointerUp={commit}
						onKeyUp={commit}
						onBlur={commit}
					/>
					<div className='flex justify-between text-[10px] text-text-muted mt-0.5'>
						<span>0°</span>
						<span>180°</span>
					</div>
				</div>

				<label className='flex items-center gap-2 text-xs text-text-main cursor-pointer select-none'>
					<input
						type='checkbox'
						checked={coplanar}
						className='accent-accent-main'
						onChange={(e) => {
							const v = e.target.checked
							setCoplanar(v)
							preview(angle, v)
							commit()
						}}
					/>
					Soften coplanar
				</label>

				<div className='text-[10px] text-text-muted border-t border-panel-border/50 pt-2'>
					{stats.softened} of {stats.eligible} eligible edge{stats.eligible === 1 ? '' : 's'} softened
					<span className='block mt-0.5'>Only edges bordered by exactly two faces are affected.</span>
				</div>
			</div>
		</PanelContainer>
	)
}
