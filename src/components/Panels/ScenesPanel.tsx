import React, { useState } from 'react'
import { Plus, Camera } from 'lucide-react'
import { PanelContainer } from './PanelContainer'
import { getViewportRenderer } from '@/utils/globals'

interface SavedScene {
	id: string
	name: string
	camera: {
		position: [number, number, number]
		target: [number, number, number]
		up: [number, number, number]
	}
}

export const ScenesPanel: React.FC = () => {
	const [scenes, setScenes] = useState<SavedScene[]>([])
	const [activeScene, setActiveScene] = useState<string | null>(null)

	const addScene = () => {
		const vr = getViewportRenderer()
		if (!vr) return

		const { camera, cameraController } = vr
		const id = `scene-${Date.now()}`
		const savedScene: SavedScene = {
			id,
			name: `Scene ${scenes.length + 1}`,
			camera: {
				position: [camera.position.x, camera.position.y, camera.position.z],
				target: [cameraController.target.x, cameraController.target.y, cameraController.target.z],
				up: [camera.up.x, camera.up.y, camera.up.z],
			},
		}
		setScenes((prev) => [...prev, savedScene])
	}

	const restoreScene = (scene: SavedScene) => {
		const vr = getViewportRenderer()
		if (!vr) return

		setActiveScene(scene.id)
		vr.camera.position.set(...scene.camera.position)
		vr.camera.up.set(...scene.camera.up)
		vr.cameraController.target.set(...scene.camera.target)
		vr.camera.lookAt(vr.cameraController.target)
	}

	return (
		<PanelContainer
			title='Scenes'
			headerAction={
				<button
					className='text-text-muted hover:text-text-main p-1 rounded-md hover:bg-item-active transition-colors'
					onClick={(e) => {
						e.stopPropagation()
						addScene()
					}}
					title='Add scene'>
					<Plus size={14} />
				</button>
			}>
			{scenes.length === 0 ? (
				<div className='px-4 py-6 text-xs text-text-muted text-center italic'>No scenes. Click + to save a camera scene.</div>
			) : (
				<div className='py-1'>
					{scenes.map((scene) => (
						<div
							key={scene.id}
							className={`flex items-center gap-3 px-4 py-2.5 cursor-pointer transition-colors text-xs border-b border-panel-border/50 last:border-0
                ${activeScene === scene.id ? 'bg-accent-glass text-accent-main font-medium' : 'text-text-main hover:bg-item-hover'}`}
							onClick={() => restoreScene(scene)}>
							<Camera size={14} className={`shrink-0 ${activeScene === scene.id ? 'text-accent-main' : 'text-text-muted'}`} strokeWidth={1.5} />
							<span>{scene.name}</span>
						</div>
					))}
				</div>
			)}
		</PanelContainer>
	)
}
