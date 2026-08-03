/**
 * SceneTabs — SketchUp Web-style scene tab strip above the viewport.
 *
 * One tab per saved scene (model.scenes order). Click activates (animated
 * camera transition), double-click renames inline, right-click opens a
 * context menu (Update / Rename / Delete / Move Left / Move Right). The strip
 * is hidden while no scenes exist; the "+" button saves the current view.
 * The active tab highlight clears when the camera is moved manually.
 */

import React, { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { addSceneFromCurrentView, updateSceneFromCurrentView, activateScene } from '@/core/scenes'
import { ContextMenu } from './ContextMenu'
import type { ContextMenuItem } from './ContextMenu'

export const SceneTabs: React.FC = () => {
	const scenes = useSceneStore((s) => s.model.scenes)
	const activeSceneId = useUIStore((s) => s.activeSceneId)

	const [renamingId, setRenamingId] = useState<string | null>(null)
	const [renameValue, setRenameValue] = useState('')
	const [menu, setMenu] = useState<{ x: number; y: number; sceneId: string } | null>(null)
	const renameInputRef = useRef<HTMLInputElement>(null)

	useEffect(() => {
		if (renamingId) renameInputRef.current?.select()
	}, [renamingId])

	if (scenes.length === 0) return null

	const startRename = (id: string, currentName: string) => {
		setRenamingId(id)
		setRenameValue(currentName)
	}

	const commitRename = () => {
		if (renamingId) useSceneStore.getState().renameSceneAction(renamingId, renameValue)
		setRenamingId(null)
	}

	const getMenuItems = (sceneId: string): ContextMenuItem[] => {
		const idx = scenes.findIndex((s) => s.id === sceneId)
		const scene = scenes[idx]
		if (!scene) return []
		return [
			{ label: 'Update Scene', action: () => updateSceneFromCurrentView(sceneId) },
			{ label: 'Rename', action: () => startRename(sceneId, scene.name) },
			{ label: '', action: () => {}, separator: true },
			{
				label: 'Move Left',
				disabled: idx === 0,
				action: () => useSceneStore.getState().reorderSceneAction(sceneId, idx - 1),
			},
			{
				label: 'Move Right',
				disabled: idx === scenes.length - 1,
				action: () => useSceneStore.getState().reorderSceneAction(sceneId, idx + 1),
			},
			{ label: '', action: () => {}, separator: true },
			{
				label: 'Delete',
				action: () => {
					useSceneStore.getState().removeSceneAction(sceneId)
					if (useUIStore.getState().activeSceneId === sceneId) useUIStore.getState().setActiveScene(null)
				},
			},
		]
	}

	return (
		<div className='flex items-center gap-1 px-2 h-8 shrink-0 bg-panel-bg border-b border-panel-border overflow-x-auto overflow-y-hidden select-none'>
			{scenes.map((scene) => {
				const isActive = scene.id === activeSceneId
				const isRenaming = scene.id === renamingId
				return (
					<div
						key={scene.id}
						className={`flex items-center h-6 px-3 rounded-md text-xs whitespace-nowrap cursor-pointer transition-colors border
							${isActive ? 'bg-accent-glass text-accent-main border-accent-main/40 font-medium' : 'text-text-main border-transparent hover:bg-item-hover'}`}
						onClick={() => {
							if (!isRenaming) activateScene(scene.id)
						}}
						onDoubleClick={(e) => {
							e.stopPropagation()
							startRename(scene.id, scene.name)
						}}
						onContextMenu={(e) => {
							e.preventDefault()
							e.stopPropagation()
							setMenu({ x: e.clientX, y: e.clientY, sceneId: scene.id })
						}}
						title={scene.name}>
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
								className='w-24 bg-panel-bg border border-accent-main text-text-main text-xs rounded-sm px-1 py-0 focus:outline-none'
							/>
						) : (
							scene.name
						)}
					</div>
				)
			})}
			<button
				className='flex items-center justify-center w-6 h-6 shrink-0 rounded-md text-text-muted hover:text-text-main hover:bg-item-hover transition-colors'
				onClick={() => addSceneFromCurrentView()}
				title='Add scene from current view'>
				<Plus size={14} />
			</button>
			{menu && <ContextMenu x={menu.x} y={menu.y} items={getMenuItems(menu.sceneId)} onClose={() => setMenu(null)} />}
		</div>
	)
}
