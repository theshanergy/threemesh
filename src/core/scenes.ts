/**
 * scenes — SketchUp-style saved scenes: capture, update, and animated activation.
 *
 * Scenes are MODEL data (SceneModel.scenes, ordered — the tab order), so they
 * persist through the existing model-only IndexedDB autosave and ride through
 * undo/redo. Scene ACTIVATION, however, is a view change: non-camera
 * properties (render style, view options, layer visibility) apply immediately
 * at tween start with no history entry, while the camera flies to the saved
 * position over SCENE_TWEEN_MS (driven by CameraController.update()).
 */

import type { SceneModel, SceneRecord } from '@/types'
import { genId } from '@/utils/id'
import { getActiveSectionPlane } from '@/core/SectionPlanes'
import { getViewportRenderer } from '@/utils/globals'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { getBackgroundColors } from '@/utils/systemColorScheme'

export const SCENE_TWEEN_MS = 800
const THUMBNAIL_WIDTH = 160

// ─── Capture ─────────────────────────────────────────────────────────────────

/**
 * Small PNG data URL of the current viewport (~160px wide). WebGL buffers are
 * cleared after present, so render a fresh frame and read it back in the same
 * task, downscaled through an offscreen 2D canvas to keep the payload small.
 */
export function captureSceneThumbnail(): string | undefined {
	const vr = getViewportRenderer()
	if (!vr) return undefined
	try {
		vr.renderer.render(vr.scene, vr.activeCamera)
		const src = vr.renderer.domElement
		if (src.width === 0 || src.height === 0) return undefined
		const w = THUMBNAIL_WIDTH
		const h = Math.max(1, Math.round((src.height / src.width) * w))
		const canvas = document.createElement('canvas')
		canvas.width = w
		canvas.height = h
		const ctx = canvas.getContext('2d')
		if (!ctx) return undefined
		ctx.drawImage(src, 0, 0, w, h)
		return canvas.toDataURL('image/png')
	} catch {
		return undefined
	}
}

type CapturedSceneState = Pick<SceneRecord, 'camera' | 'renderStyle' | 'viewOptions' | 'layerVisibility' | 'sectionState' | 'styleState'> & {
	thumbnail?: string
}

/** Snapshot camera/style/layer state from the live viewport and stores. */
function captureSceneState(): CapturedSceneState | null {
	const vr = getViewportRenderer()
	if (!vr) return null
	const ui = useUIStore.getState()
	const model = useSceneStore.getState().model
	const defaultColors = getBackgroundColors(ui.backgroundColorMode)

	// The perspective camera is the source of truth in both modes — the ortho
	// camera mirrors it every frame (ViewportRenderer._syncOrthoFromPerspective).
	const cam = vr.camera
	const target = vr.cameraController.target
	const layerVisibility: Record<string, boolean> = {}
	for (const layer of Object.values(model.layers)) layerVisibility[layer.id] = layer.visible

	return {
		camera: {
			position: [cam.position.x, cam.position.y, cam.position.z],
			target: [target.x, target.y, target.z],
			up: [cam.up.x, cam.up.y, cam.up.z],
			mode: ui.cameraMode,
		},
		renderStyle: ui.renderStyle,
		// Explicit pick — SceneViewOptions deliberately excludes the P2.5
		// section display toggles (per-scene section DISPLAY state is deferred;
		// the active cut itself is captured via sectionState below).
		viewOptions: {
			shadows: ui.viewOptions.shadows,
			axes: ui.viewOptions.axes,
			groundPlane: ui.viewOptions.groundPlane,
			skyBackground: ui.viewOptions.skyBackground,
			edgesVisible: ui.viewOptions.edgesVisible,
		},
		layerVisibility,
		// Which section plane is cutting (SketchUp stores section state per
		// scene; minimal support — active plane id only).
		sectionState: { activePlaneId: getActiveSectionPlane(model)?.id ?? null },
		// Display style settings (P3.8): edge/background colors, fog, sun.
		// Rides the include-style flag like renderStyle/viewOptions.
		styleState: {
			...ui.styleSettings,
			skyColor: ui.backgroundColorOverrides.skyColor ? ui.styleSettings.skyColor : defaultColors.skyColor,
			groundColor: ui.backgroundColorOverrides.groundColor ? ui.styleSettings.groundColor : defaultColors.groundColor,
		},
		thumbnail: captureSceneThumbnail(),
	}
}

function nextSceneName(model: SceneModel): string {
	const names = new Set(model.scenes.map((s) => s.name))
	let n = model.scenes.length + 1
	while (names.has(`Scene ${n}`)) n++
	return `Scene ${n}`
}

/** Save the current view as a new scene (appended to the tab order). */
export function addSceneFromCurrentView(): string | null {
	const captured = captureSceneState()
	if (!captured) return null
	const store = useSceneStore.getState()
	const record: SceneRecord = {
		id: genId(),
		name: nextSceneName(store.model),
		...captured,
		// SketchUp default: all "properties to save" enabled.
		includeCamera: true,
		includeStyle: true,
		includeLayers: true,
	}
	store.addSceneAction(record)
	useUIStore.getState().setActiveScene(record.id)
	return record.id
}

/**
 * "Update Scene" — recapture the current state into an existing scene,
 * honoring its include* flags (a scene that doesn't save the camera keeps its
 * stored camera untouched, etc.). The thumbnail always refreshes. Undoable.
 */
export function updateSceneFromCurrentView(id: string): void {
	const store = useSceneStore.getState()
	const scene = store.model.scenes.find((s) => s.id === id)
	if (!scene) return
	const captured = captureSceneState()
	if (!captured) return

	const updates: Partial<SceneRecord> = {}
	if (captured.thumbnail) updates.thumbnail = captured.thumbnail
	if (scene.includeCamera) updates.camera = captured.camera
	if (scene.includeStyle) {
		updates.renderStyle = captured.renderStyle
		updates.viewOptions = captured.viewOptions
		updates.sectionState = captured.sectionState
		updates.styleState = captured.styleState
	}
	if (scene.includeLayers) updates.layerVisibility = captured.layerVisibility

	store.updateSceneAction(id, updates, 'Update Scene')
	useUIStore.getState().setActiveScene(id)
}

// ─── Activation ──────────────────────────────────────────────────────────────

/**
 * Activate a scene: non-camera properties apply immediately (SketchUp
 * behavior), then the camera tweens to the saved view over ~0.8s. NOT a
 * history entry — activation is a view change. Activating another scene
 * mid-tween retargets smoothly.
 */
export function activateScene(id: string): void {
	const store = useSceneStore.getState()
	const scene = store.model.scenes.find((s) => s.id === id)
	const vr = getViewportRenderer()
	if (!scene || !vr) return
	const ui = useUIStore.getState()

	if (scene.includeStyle) {
		ui.setRenderStyle(scene.renderStyle)
		for (const key of Object.keys(scene.viewOptions) as (keyof typeof scene.viewOptions)[]) {
			ui.setViewOption(key, scene.viewOptions[key])
		}
		// Section state rides the include-style flag (P2.5 minimal support).
		// Scenes saved before section planes existed have none — leave the
		// current cut untouched (tolerate absence).
		if (scene.sectionState !== undefined) {
			store.applySceneSectionState(scene.sectionState.activePlaneId)
		}
		// Display style settings (P3.8). Scenes saved before P3.8 have none —
		// leave the current style settings untouched (tolerate absence).
		if (scene.styleState !== undefined) {
			ui.setStyleSettings(scene.styleState)
			// Scene style colors are explicit snapshots, not system-derived defaults.
			ui.setBackgroundColorOverrides({ skyColor: true, groundColor: true })
		}
	}

	if (scene.includeLayers) {
		// One batched model update (single modelVersion bump → one render sync),
		// no history entries.
		store.applySceneLayerVisibility(scene.layerVisibility)
	}

	if (scene.includeCamera) {
		// Projection mode switches at tween start (no fov tween needed). A scene
		// camera is a free view — always release any named-view orbit lock.
		vr.cameraController.unlockOrbit()
		ui.setView('Custom', scene.camera.mode, false)
		vr.cameraController.tweenTo(scene.camera.position, scene.camera.target, scene.camera.up, SCENE_TWEEN_MS)
	}

	// Set LAST — the tween does not fire onUserCameraMove, so the highlight
	// survives until the user moves the camera manually.
	ui.setActiveScene(id)
}
