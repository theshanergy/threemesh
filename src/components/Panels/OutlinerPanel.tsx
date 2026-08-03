import React, { useState, useRef } from 'react'
import { Square, Box, Package, ChevronRight, ChevronDown, Pencil, Eye, EyeOff, Lock, Unlock, Search, Home } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { useSceneStore } from '@/store/sceneStore'
import { instanceDisplayName } from '@/core/GroupOperations'
import { setInstanceHiddenWithHistory, setInstanceLockedWithHistory, reparentInstance } from '@/core/OutlinerOps'
import { showToast } from '@/store/dialogStore'
import type { SceneModel, ComponentInstance } from '@/types'

/**
 * Outliner (P3.11 completion): hierarchy tree with expand/collapse, rename,
 * double-click-to-open (P1.2), plus per-row visibility (eye) and per-object
 * lock toggles, drag-to-reparent (drop a row onto another row to nest into
 * that instance's definition, or onto the "Model" root header to un-nest —
 * world transforms are preserved and cycles refused), and a name filter box
 * (ancestors of matches stay visible, matches highlighted).
 */

const pathsEqual = (a: string[], b: string[]): boolean =>
	a.length === b.length && a.every((id, i) => id === b[i])

/** Case-insensitive substring match on the row's display name. */
const nameMatches = (model: SceneModel, instance: ComponentInstance, query: string): boolean =>
	instanceDisplayName(model, instance).toLowerCase().includes(query)

/** True when this instance or any descendant matches the filter. */
const subtreeMatches = (model: SceneModel, instance: ComponentInstance, query: string, depth = 0): boolean => {
	if (depth > 32) return false
	if (nameMatches(model, instance, query)) return true
	const def = model.componentDefinitions[instance.definitionId]
	return Object.values(def?.geometry.instances ?? {}).some((child) => subtreeMatches(model, child, query, depth + 1))
}

/** Render a name with the matched substring highlighted. */
const Highlighted: React.FC<{ text: string; query: string }> = ({ text, query }) => {
	if (!query) return <>{text}</>
	const idx = text.toLowerCase().indexOf(query)
	if (idx < 0) return <>{text}</>
	return (
		<>
			{text.slice(0, idx)}
			<span className='text-accent-main bg-accent-glass rounded-[2px]'>{text.slice(idx, idx + query.length)}</span>
			{text.slice(idx + query.length)}
		</>
	)
}

/** Shared drag payload (module-level — dataTransfer data is unreadable in dragover). */
const dragState: { path: string[] | null } = { path: null }

function handleDrop(sourcePath: string[] | null, targetPath: string[] | null): void {
	if (!sourcePath) return
	const s = useSceneStore.getState()
	const result = reparentInstance(s.model, sourcePath, targetPath)
	if (result.error) {
		showToast(result.error, 'error')
		return
	}
	if (result.model === s.model) return // silent no-op (same container)
	s.applyModel(result.model)
	s.clearSelection()
	s.pushToHistory('Reparent')
}

interface InstanceNodeProps {
	model: SceneModel
	instance: ComponentInstance
	/** Instance-id path from the root down to (and including) this instance. */
	path: string[]
	depth: number
	expanded: Set<string>
	toggleExpanded: (key: string) => void
	editingPath: string[]
	selectedIds: string[]
	renaming: string | null
	setRenaming: (key: string | null) => void
	/** Lowercased filter query ('' = no filter). */
	query: string
}

const InstanceNode: React.FC<InstanceNodeProps> = ({
	model, instance, path, depth, expanded, toggleExpanded,
	editingPath, selectedIds, renaming, setRenaming, query,
}) => {
	const def = model.componentDefinitions[instance.definitionId]
	const children = Object.values(def?.geometry.instances ?? {})
	const pathKey = path.join('/')
	// While filtering, force-expand so descendant matches stay reachable.
	const isExpanded = query ? true : expanded.has(pathKey)
	const isOpenContext = pathsEqual(path, editingPath)
	// Selectable only when the parent container is the open edit context.
	const isSelectable = pathsEqual(path.slice(0, -1), editingPath)
	const isSelected = isSelectable && selectedIds.includes(instance.id)
	const isRenaming = renaming === pathKey
	const Icon = def?.isGroup ? Box : Package
	const [draft, setDraft] = useState('')
	const [dropHover, setDropHover] = useState(false)

	// Filter: hide rows whose subtree contains no match; ancestors of a match
	// stay visible (this check IS the ancestor rule).
	const visibleChildren = query ? children.filter((c) => subtreeMatches(model, c, query, depth + 1)) : children
	if (query && !nameMatches(model, instance, query) && visibleChildren.length === 0) return null

	const commitRename = () => {
		const name = draft.trim()
		setRenaming(null)
		if (!name || name === instanceDisplayName(model, instance)) return
		const store = useSceneStore.getState()
		if (def && !def.isGroup) {
			// Components: rename the shared definition.
			store.renameDefinitionAction(def.id, name)
		} else {
			store.renameInstanceAction(instance.id, name)
		}
		store.pushToHistory('Rename')
	}

	return (
		<>
			<div
				className={`group flex items-center gap-1.5 pr-2 py-1.5 cursor-pointer text-xs transition-colors border-b border-panel-border/50
          ${isSelected ? 'bg-accent-glass text-accent-main' : 'text-text-main hover:bg-item-hover'}
          ${dropHover ? 'outline outline-1 outline-accent-main -outline-offset-1' : ''}
          ${instance.hidden ? 'opacity-50' : ''}`}
				style={{ paddingLeft: `${10 + depth * 14}px` }}
				draggable={!isRenaming}
				onDragStart={(e) => {
					dragState.path = path
					e.dataTransfer.effectAllowed = 'move'
					e.dataTransfer.setData('text/plain', pathKey)
				}}
				onDragEnd={() => {
					dragState.path = null
				}}
				onDragOver={(e) => {
					if (!dragState.path || dragState.path.join('/') === pathKey) return
					e.preventDefault()
					e.dataTransfer.dropEffect = 'move'
					setDropHover(true)
				}}
				onDragLeave={() => setDropHover(false)}
				onDrop={(e) => {
					e.preventDefault()
					setDropHover(false)
					handleDrop(dragState.path, path)
					dragState.path = null
				}}
				onClick={() => {
					if (isSelectable && !instance.locked) useSceneStore.getState().setSelection([instance.id])
				}}
				onDoubleClick={() => {
					// Locked instances can't be opened for editing (SketchUp behavior).
					if (!instance.locked) useSceneStore.getState().setEditingPathAction(path)
				}}>
				{children.length > 0 ? (
					<button
						className='shrink-0 text-text-muted hover:text-text-main cursor-pointer'
						onClick={(e) => {
							e.stopPropagation()
							toggleExpanded(pathKey)
						}}>
						{isExpanded ? <ChevronDown size={11} strokeWidth={1.5} /> : <ChevronRight size={11} strokeWidth={1.5} />}
					</button>
				) : (
					<span className='w-[11px] shrink-0' />
				)}
				<Icon size={12} className={`shrink-0 ${isSelected || isOpenContext ? 'text-accent-main' : 'text-text-muted'}`} strokeWidth={1.5} />
				{isRenaming ? (
					<input
						autoFocus
						className='flex-1 min-w-0 text-xs bg-item-hover border border-accent-main rounded px-1 py-0.5 text-text-main focus:outline-none'
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
						onBlur={commitRename}
						onKeyDown={(e) => {
							if (e.key === 'Enter') commitRename()
							if (e.key === 'Escape') setRenaming(null)
						}}
						onClick={(e) => e.stopPropagation()}
						onDoubleClick={(e) => e.stopPropagation()}
					/>
				) : (
					<span className={`flex-1 truncate ${isOpenContext ? 'font-bold text-accent-main' : 'font-medium'}`}>
						<Highlighted text={instanceDisplayName(model, instance)} query={query} />
					</span>
				)}
				{!isRenaming && (
					<button
						className='shrink-0 opacity-0 group-hover:opacity-100 text-text-muted hover:text-accent-main transition-opacity cursor-pointer'
						title='Rename'
						onClick={(e) => {
							e.stopPropagation()
							setDraft(instanceDisplayName(model, instance))
							setRenaming(pathKey)
						}}>
						<Pencil size={11} strokeWidth={1.5} />
					</button>
				)}
				{/* Lock toggle (per-object lock — P3.11). Visible always when locked. */}
				<button
					className={`shrink-0 transition-opacity cursor-pointer ${instance.locked ? 'text-accent-main opacity-100' : 'text-text-muted hover:text-text-main opacity-0 group-hover:opacity-100'}`}
					title={instance.locked ? 'Unlock' : 'Lock (blocks selection and editing)'}
					onClick={(e) => {
						e.stopPropagation()
						setInstanceLockedWithHistory(instance.id, !instance.locked)
					}}>
					{instance.locked ? <Lock size={11} strokeWidth={1.5} /> : <Unlock size={11} strokeWidth={1.5} />}
				</button>
				{/* Visibility (eye) toggle. Visible always when hidden. */}
				<button
					className={`shrink-0 transition-opacity cursor-pointer ${instance.hidden ? 'text-text-muted opacity-100' : 'text-text-muted hover:text-text-main opacity-0 group-hover:opacity-100'}`}
					title={instance.hidden ? 'Unhide' : 'Hide'}
					onClick={(e) => {
						e.stopPropagation()
						setInstanceHiddenWithHistory(instance.id, !instance.hidden)
					}}>
					{instance.hidden ? <EyeOff size={11} strokeWidth={1.5} /> : <Eye size={11} strokeWidth={1.5} />}
				</button>
			</div>
			{isExpanded && depth < 32 &&
				visibleChildren.map((child) => (
					<InstanceNode
						key={child.id}
						model={model}
						instance={child}
						path={[...path, child.id]}
						depth={depth + 1}
						expanded={expanded}
						toggleExpanded={toggleExpanded}
						editingPath={editingPath}
						selectedIds={selectedIds}
						renaming={renaming}
						setRenaming={setRenaming}
						query={query}
					/>
				))}
		</>
	)
}

export const OutlinerPanel: React.FC = () => {
	const model = useSceneStore((s) => s.model)
	const selection = useSceneStore((s) => s.selection)
	const editingPath = useSceneStore((s) => s.editingPath)

	const [expanded, setExpanded] = useState<Set<string>>(new Set())
	const [renaming, setRenaming] = useState<string | null>(null)
	const [filter, setFilter] = useState('')
	const [rootDropHover, setRootDropHover] = useState(false)
	const searchRef = useRef<HTMLInputElement>(null)

	const query = filter.trim().toLowerCase()

	const toggleExpanded = (key: string) => {
		setExpanded((prev) => {
			const next = new Set(prev)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			return next
		})
	}

	const faces = Object.values(model.faces)
	const edges = Object.values(model.edges)
	const instances = Object.values(model.componentInstances)
	const visibleRoots = query ? instances.filter((i) => subtreeMatches(model, i, query)) : instances

	const totalVerts = Object.keys(model.vertices).length

	return (
		<PanelContainer title='Outliner'>
			{/* Search / filter box (P3.11) */}
			<div className='px-3 py-2 border-b border-panel-border flex items-center gap-2'>
				<Search size={12} className='text-text-muted shrink-0' strokeWidth={1.5} />
				<input
					ref={searchRef}
					className='flex-1 min-w-0 text-xs bg-item-hover border border-panel-border rounded px-2 py-1 text-text-main placeholder:text-text-muted focus:outline-none focus:border-accent-main'
					placeholder='Filter by name…'
					value={filter}
					onChange={(e) => setFilter(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === 'Escape') {
							setFilter('')
							searchRef.current?.blur()
						}
					}}
				/>
			</div>

			{/* Instance hierarchy */}
			{instances.length > 0 && (
				<div className='max-h-64 overflow-y-auto border-b border-panel-border'>
					{/* Root header — drop target to un-nest to the model root. */}
					<div
						className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold border-b border-panel-border/50 select-none
							${editingPath.length === 0 ? 'text-accent-main' : 'text-text-main'}
							${rootDropHover ? 'outline outline-1 outline-accent-main -outline-offset-1 bg-accent-glass' : 'bg-item-hover/40'}`}
						onDragOver={(e) => {
							if (!dragState.path) return
							e.preventDefault()
							e.dataTransfer.dropEffect = 'move'
							setRootDropHover(true)
						}}
						onDragLeave={() => setRootDropHover(false)}
						onDrop={(e) => {
							e.preventDefault()
							setRootDropHover(false)
							handleDrop(dragState.path, null)
							dragState.path = null
						}}
						onDoubleClick={() => useSceneStore.getState().setEditingPathAction([])}
						title='Drop a group/component here to move it to the model root'>
						<Home size={11} strokeWidth={1.5} className='shrink-0' />
						Model
					</div>
					{visibleRoots.map((instance) => (
						<InstanceNode
							key={instance.id}
							model={model}
							instance={instance}
							path={[instance.id]}
							depth={0}
							expanded={expanded}
							toggleExpanded={toggleExpanded}
							editingPath={editingPath}
							selectedIds={selection.ids}
							renaming={renaming}
							setRenaming={setRenaming}
							query={query}
						/>
					))}
					{query && visibleRoots.length === 0 && (
						<div className='px-4 py-3 text-xs text-text-muted italic text-center'>No matches for “{filter.trim()}”.</div>
					)}
				</div>
			)}

			{/* Loose geometry summary */}
			<div className='px-4 py-3 text-xs text-text-muted border-b border-panel-border bg-item-hover/50'>
				<div className='flex justify-between py-0.5'>
					<span>Vertices:</span>
					<span className='font-mono text-text-main'>{totalVerts}</span>
				</div>
				<div className='flex justify-between py-0.5'>
					<span>Edges:</span>
					<span className='font-mono text-text-main'>{edges.length}</span>
				</div>
				<div className='flex justify-between py-0.5'>
					<span>Faces:</span>
					<span className='font-mono text-text-main'>{faces.length}</span>
				</div>
				{instances.length > 0 && (
					<div className='flex justify-between py-0.5'>
						<span>Groups/Components:</span>
						<span className='font-mono text-text-main'>{instances.length}</span>
					</div>
				)}
			</div>

			<div className='max-h-48 overflow-y-auto'>
				{faces.slice(0, 50).map((face) => {
					const isSelected = editingPath.length === 0 && selection.ids.includes(face.id)
					const mat = face.materialId ? model.materials[face.materialId] : null
					return (
						<div
							key={face.id}
							className={`flex items-center gap-3 px-4 py-2 cursor-pointer text-xs transition-colors border-b border-panel-border/50 last:border-0
                ${isSelected ? 'bg-accent-glass text-accent-main' : 'text-text-main hover:bg-item-hover'}`}
							onClick={() => {
								const s = useSceneStore.getState()
								// Loose faces live in the root context.
								if (s.editingPath.length > 0) s.setEditingPathAction([])
								s.setSelection([face.id])
							}}>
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
