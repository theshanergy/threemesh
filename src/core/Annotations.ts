/**
 * Annotations — pure model operations + shared geometry/hit-testing for
 * dimensions and leader text (P2.6).
 *
 * Scope decisions (annotated in TODO.md):
 * - ROOT-LEVEL ONLY: like guides and section planes, annotations always live
 *   in the root model in world coordinates (SketchUp nests them per context).
 * - STATIC dimensions: a dimension stores raw world points, not vertex
 *   references, so its measured text never re-associates after geometry edits
 *   (SketchUp parity — dimensions are static once placed).
 *
 * Rendering split: the 3D parts (extension lines, dimension line, arrow
 * ticks) are drawn by SceneSync in a dedicated group EXCLUDED from section
 * clipping; the labels (and text leaders, which end at a screen-space label)
 * are drawn on the 2D overlay by renderer/AnnotationRenderer every frame so
 * they re-project on camera moves.
 */

import type * as THREE from 'three'
import type { Annotation, DimensionAnnotation, SceneModel, TextAnnotation, Vec3 } from '@/types'
import { genId } from '@/utils/id'
import {
	distancePointToSegment,
	formatLength,
	vec3Add,
	vec3Distance,
	vec3Length,
	vec3Normalize,
	vec3Scale,
	vec3Sub,
	worldToScreen,
} from '@/utils/math3d'

// ─── Model access (tolerant of pre-P2.6 models without the dict) ─────────────

export function getAnnotations(model: SceneModel): Record<string, Annotation> {
	return model.annotations ?? {}
}

/** Layer-visibility + hidden check (mirrors edge/face visibility rules). */
export function isAnnotationVisible(model: SceneModel, ann: Annotation): boolean {
	if (ann.hidden) return false
	const layer = model.layers[ann.layerId]
	return layer ? layer.visible : true
}

// ─── Mutations (pure — return a new model) ───────────────────────────────────

export function addDimension(
	model: SceneModel,
	a: Vec3,
	b: Vec3,
	offset: Vec3,
): [SceneModel, string] {
	const id = genId()
	const dim: DimensionAnnotation = {
		kind: 'dimension',
		id,
		a: [a[0], a[1], a[2]],
		b: [b[0], b[1], b[2]],
		offset: [offset[0], offset[1], offset[2]],
		layerId: model.activeLayerId,
		hidden: false,
	}
	return [{ ...model, annotations: { ...getAnnotations(model), [id]: dim } }, id]
}

export function addTextAnnotation(
	model: SceneModel,
	anchor: Vec3,
	screenOffset: [number, number],
	text: string,
	leader = true,
): [SceneModel, string] {
	const id = genId()
	const ann: TextAnnotation = {
		kind: 'text',
		id,
		anchor: [anchor[0], anchor[1], anchor[2]],
		leader,
		screenOffset: [screenOffset[0], screenOffset[1]],
		text,
		layerId: model.activeLayerId,
		hidden: false,
	}
	return [{ ...model, annotations: { ...getAnnotations(model), [id]: ann } }, id]
}

export function updateAnnotation(
	model: SceneModel,
	id: string,
	updates: Partial<Annotation>,
): SceneModel {
	const ann = getAnnotations(model)[id]
	if (!ann) return model
	return {
		...model,
		annotations: { ...getAnnotations(model), [id]: { ...ann, ...updates } as Annotation },
	}
}

/** Set (or clear with undefined) a dimension's text override. */
export function setDimensionText(model: SceneModel, id: string, text: string | undefined): SceneModel {
	const ann = getAnnotations(model)[id]
	if (!ann || ann.kind !== 'dimension') return model
	const next: DimensionAnnotation = { ...ann }
	if (text === undefined) delete next.text
	else next.text = text
	return { ...model, annotations: { ...getAnnotations(model), [id]: next } }
}

// ─── Dimension layout (shared by renderer, tools and hit-testing) ────────────

export interface DimensionLayout {
	/** Extension line from a toward the dimension line (with slight overshoot). */
	extA: [Vec3, Vec3]
	extB: [Vec3, Vec3]
	/** The dimension line endpoints (a+offset → b+offset). */
	lineA: Vec3
	lineB: Vec3
	/** Label anchor = midpoint of the dimension line. */
	mid: Vec3
	/** SketchUp-style 45° slash ticks at both ends of the dimension line. */
	ticks: [Vec3, Vec3][]
}

export function dimensionLayout(dim: Pick<DimensionAnnotation, 'a' | 'b' | 'offset'>): DimensionLayout {
	const { a, b, offset } = dim
	const lineA = vec3Add(a, offset)
	const lineB = vec3Add(b, offset)
	const mid: Vec3 = [(lineA[0] + lineB[0]) / 2, (lineA[1] + lineB[1]) / 2, (lineA[2] + lineB[2]) / 2]

	const len = vec3Distance(a, b)
	const offLen = vec3Length(offset)
	const overshoot = 1.12
	const extA: [Vec3, Vec3] = [a, offLen > 1e-9 ? vec3Add(a, vec3Scale(offset, overshoot)) : lineA]
	const extB: [Vec3, Vec3] = [b, offLen > 1e-9 ? vec3Add(b, vec3Scale(offset, overshoot)) : lineB]

	const ticks: [Vec3, Vec3][] = []
	if (len > 1e-9) {
		const dir = vec3Normalize(vec3Sub(b, a))
		// Tick direction: 45° between the line direction and the offset
		// direction (falls back to the line direction alone at zero offset).
		const tickDir = offLen > 1e-9 ? vec3Normalize(vec3Add(dir, vec3Normalize(offset))) : dir
		const s = Math.min(Math.max(len * 0.04, 0.5), 3)
		const t = vec3Scale(tickDir, s / 2)
		ticks.push([vec3Sub(lineA, t), vec3Add(lineA, t)])
		ticks.push([vec3Sub(lineB, t), vec3Add(lineB, t)])
	}

	return { extA, extB, lineA, lineB, mid, ticks }
}

/** Display text for any annotation (dimension default = formatted length). */
export function annotationLabelText(ann: Annotation): string {
	if (ann.kind === 'text') return ann.text
	return ann.text ?? formatLength(vec3Distance(ann.a, ann.b))
}

/**
 * Approximate on-screen label box (px) centered at `center` — used by
 * hit-testing. Must stay generous enough to cover the renderer's measured
 * pill (the renderer uses real canvas measureText; ~7px/char approximates
 * an 11px sans font with padding).
 */
export function approxLabelRect(center: [number, number], text: string): { x: number; y: number; w: number; h: number } {
	const w = Math.max(24, text.length * 7 + 14)
	const h = 20
	return { x: center[0] - w / 2, y: center[1] - h / 2, w, h }
}

/** The screen position of a text annotation's label center. */
export function textLabelScreenPos(
	ann: TextAnnotation,
	camera: THREE.Camera,
	width: number,
	height: number,
): [number, number] {
	const s = worldToScreen(ann.anchor, camera, width, height)
	return [s[0] + ann.screenOffset[0], s[1] + ann.screenOffset[1]]
}

// ─── Screen-space hit testing (SelectTool / EraseTool) ───────────────────────

export interface AnnotationHit {
	id: string
	/** 'label' hits outrank everything (labels draw on top); 'line' hits lose
	 *  to thin edge/vertex picks like guides do. */
	part: 'label' | 'line'
}

const LINE_PICK_PX = 6

function pointInRect(x: number, y: number, r: { x: number; y: number; w: number; h: number }): boolean {
	return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h
}

function distToScreenSegment(x: number, y: number, a: [number, number], b: [number, number]): number {
	return distancePointToSegment([x, y, 0], [a[0], a[1], 0], [b[0], b[1], 0])
}

/**
 * Hit-test all visible annotations at a canvas pixel position. Everything is
 * screen-space: 3D segments are projected and tested at pixel tolerance;
 * labels use the approximate label rect. Label hits win over line hits.
 */
export function hitTestAnnotations(
	model: SceneModel,
	camera: THREE.Camera,
	width: number,
	height: number,
	x: number,
	y: number,
): AnnotationHit | null {
	let lineHit: AnnotationHit | null = null
	const project = (p: Vec3): [number, number] => worldToScreen(p, camera, width, height)

	for (const ann of Object.values(getAnnotations(model))) {
		if (!isAnnotationVisible(model, ann)) continue

		if (ann.kind === 'dimension') {
			const layout = dimensionLayout(ann)
			const mid = project(layout.mid)
			if (pointInRect(x, y, approxLabelRect(mid, annotationLabelText(ann)))) {
				return { id: ann.id, part: 'label' }
			}
			if (!lineHit) {
				const segs: [Vec3, Vec3][] = [layout.extA, layout.extB, [layout.lineA, layout.lineB]]
				for (const [p1, p2] of segs) {
					if (distToScreenSegment(x, y, project(p1), project(p2)) <= LINE_PICK_PX) {
						lineHit = { id: ann.id, part: 'line' }
						break
					}
				}
			}
		} else {
			const label = textLabelScreenPos(ann, camera, width, height)
			if (pointInRect(x, y, approxLabelRect(label, ann.text))) {
				return { id: ann.id, part: 'label' }
			}
			if (!lineHit && ann.leader) {
				const anchor = project(ann.anchor)
				if (distToScreenSegment(x, y, anchor, label) <= LINE_PICK_PX) {
					lineHit = { id: ann.id, part: 'line' }
				}
			}
		}
	}

	return lineHit
}
