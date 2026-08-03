/**
 * SectionPlanes — pure model operations + shared geometry for SketchUp-style
 * section planes.
 *
 * Scope decisions (P2.5, annotated in TODO.md):
 * - ROOT-LEVEL ONLY: SketchUp attaches section planes to the open editing
 *   context; here they always live in the root model in world coordinates.
 * - SINGLE ACTIVE PLANE: SketchUp allows one active plane per context; with
 *   root-only planes that collapses to one global active plane, so activating
 *   (or placing) a plane deactivates all others.
 * - No section fill / no exploded cut faces (SketchUp Web draws a fill).
 */

import type { SceneModel, SectionPlane, Vec3 } from '@/types'
import { genId } from '@/utils/id'
import {
	buildPlaneAxes,
	vec3Add,
	vec3Dot,
	vec3Normalize,
	vec3Scale,
	vec3Sub,
	vec3Length,
} from '@/utils/math3d'
import { getInstanceWorldVertexPositions } from '@/core/GroupOperations'

// ─── Model access (tolerant of pre-P2.5 models without the dict) ─────────────

export function getSectionPlanes(model: SceneModel): Record<string, SectionPlane> {
	return model.sectionPlanes ?? {}
}

/** The single active (cutting) plane, or null. */
export function getActiveSectionPlane(model: SceneModel): SectionPlane | null {
	for (const sp of Object.values(getSectionPlanes(model))) {
		if (sp.active) return sp
	}
	return null
}

// ─── Mutations (pure — return a new model) ───────────────────────────────────

function nextSectionPlaneName(model: SceneModel): string {
	const names = new Set(Object.values(getSectionPlanes(model)).map((s) => s.name))
	let n = Object.keys(getSectionPlanes(model)).length + 1
	while (names.has(`Section Plane ${n}`)) n++
	return `Section Plane ${n}`
}

/**
 * Add a section plane at the given pose. The new plane is active immediately;
 * all other planes are deactivated (single-active invariant).
 */
export function addSectionPlane(model: SceneModel, origin: Vec3, normal: Vec3): [SceneModel, string] {
	const n = vec3Length(normal) > 1e-9 ? vec3Normalize(normal) : ([0, 1, 0] as Vec3)
	const id = genId()
	const sectionPlanes: Record<string, SectionPlane> = {}
	for (const [sid, sp] of Object.entries(getSectionPlanes(model))) {
		sectionPlanes[sid] = sp.active ? { ...sp, active: false } : sp
	}
	sectionPlanes[id] = {
		id,
		name: nextSectionPlaneName(model),
		origin: [origin[0], origin[1], origin[2]],
		normal: [n[0], n[1], n[2]],
		active: true,
		hidden: false,
	}
	return [{ ...model, sectionPlanes }, id]
}

/** Activate/deactivate a plane's cut. Activating deactivates every other plane. */
export function setSectionPlaneActive(model: SceneModel, id: string, active: boolean): SceneModel {
	const planes = getSectionPlanes(model)
	const target = planes[id]
	if (!target || target.active === active) return model
	const sectionPlanes: Record<string, SectionPlane> = {}
	for (const [sid, sp] of Object.entries(planes)) {
		if (sid === id) sectionPlanes[sid] = { ...sp, active }
		else sectionPlanes[sid] = active && sp.active ? { ...sp, active: false } : sp
	}
	return { ...model, sectionPlanes }
}

export function toggleSectionPlaneActive(model: SceneModel, id: string): SceneModel {
	const sp = getSectionPlanes(model)[id]
	if (!sp) return model
	return setSectionPlaneActive(model, id, !sp.active)
}

/** Flip the plane's normal (Reverse — the cut keeps the other side). */
export function reverseSectionPlane(model: SceneModel, id: string): SceneModel {
	const sp = getSectionPlanes(model)[id]
	if (!sp) return model
	return {
		...model,
		sectionPlanes: {
			...getSectionPlanes(model),
			[id]: { ...sp, normal: [-sp.normal[0], -sp.normal[1], -sp.normal[2]] },
		},
	}
}

/** Show/hide the plane WIDGET (an active hidden plane still cuts). */
export function setSectionPlaneHidden(model: SceneModel, id: string, hidden: boolean): SceneModel {
	const sp = getSectionPlanes(model)[id]
	if (!sp || sp.hidden === hidden) return model
	return {
		...model,
		sectionPlanes: { ...getSectionPlanes(model), [id]: { ...sp, hidden } },
	}
}

/**
 * Make `activePlaneId` the single active plane (null = no cut). Used by scene
 * activation — the caller decides whether it is a history entry (it is not).
 */
export function applySectionActiveState(model: SceneModel, activePlaneId: string | null): SceneModel {
	const planes = getSectionPlanes(model)
	let changed = false
	const sectionPlanes: Record<string, SectionPlane> = {}
	for (const [sid, sp] of Object.entries(planes)) {
		const shouldBeActive = sid === activePlaneId
		if (sp.active !== shouldBeActive) {
			sectionPlanes[sid] = { ...sp, active: shouldBeActive }
			changed = true
		} else {
			sectionPlanes[sid] = sp
		}
	}
	if (!changed) return model
	return { ...model, sectionPlanes }
}

// ─── Widget frame geometry (shared by renderer + picking) ────────────────────

export interface SectionPlaneFrame {
	/** Center of the widget rectangle (on the plane). */
	center: Vec3
	xAxis: Vec3
	yAxis: Vec3
	halfU: number
	halfV: number
}

const FRAME_PADDING = 1.5
const FRAME_MIN_HALF = 5

/**
 * Rectangle framing the model's projection onto the plane (padded), used to
 * size the rendered widget and as the pick surface. Falls back to a fixed
 * generous size for empty models.
 */
export function sectionPlaneFrame(model: SceneModel, sp: SectionPlane): SectionPlaneFrame {
	const { xAxis, yAxis } = buildPlaneAxes(sp.normal)

	let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity
	const consider = (p: Vec3): void => {
		const d = vec3Sub(p, sp.origin)
		const u = vec3Dot(d, xAxis)
		const v = vec3Dot(d, yAxis)
		if (u < uMin) uMin = u
		if (u > uMax) uMax = u
		if (v < vMin) vMin = v
		if (v > vMax) vMax = v
	}
	for (const vert of Object.values(model.vertices)) consider([vert.x, vert.y, vert.z])
	for (const instanceId of Object.keys(model.componentInstances)) {
		for (const p of getInstanceWorldVertexPositions(model, instanceId)) consider(p)
	}

	if (!Number.isFinite(uMin)) {
		return { center: sp.origin, xAxis, yAxis, halfU: FRAME_MIN_HALF * 2, halfV: FRAME_MIN_HALF * 2 }
	}

	const halfU = Math.max(FRAME_MIN_HALF, (uMax - uMin) / 2 + FRAME_PADDING)
	const halfV = Math.max(FRAME_MIN_HALF, (vMax - vMin) / 2 + FRAME_PADDING)
	const center = vec3Add(
		sp.origin,
		vec3Add(vec3Scale(xAxis, (uMin + uMax) / 2), vec3Scale(yAxis, (vMin + vMax) / 2)),
	)
	return { center, xAxis, yAxis, halfU, halfV }
}

/** The widget rectangle's 4 corners (CCW in plane coordinates). */
export function sectionPlaneCorners(frame: SectionPlaneFrame): [Vec3, Vec3, Vec3, Vec3] {
	const { center, xAxis, yAxis, halfU, halfV } = frame
	const corner = (su: number, sv: number): Vec3 =>
		vec3Add(center, vec3Add(vec3Scale(xAxis, su * halfU), vec3Scale(yAxis, sv * halfV)))
	return [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)]
}

// ─── Picking ─────────────────────────────────────────────────────────────────

export interface SectionPlaneHit {
	id: string
	distance: number
	point: Vec3
}

/**
 * Pick the closest section-plane widget under the pick ray (ray ∩ plane, then
 * point-in-widget-rectangle). Kept separate from raycastModelAll — callers
 * (SelectTool / EraseTool) decide how widget hits rank against geometry hits,
 * and skip picking entirely when widgets are hidden or a context is open.
 */
export function raycastSectionPlanes(
	model: SceneModel,
	ray: { origin: Vec3; direction: Vec3 },
): SectionPlaneHit | null {
	let best: SectionPlaneHit | null = null
	for (const sp of Object.values(getSectionPlanes(model))) {
		if (sp.hidden) continue
		const denom = vec3Dot(sp.normal, ray.direction)
		if (Math.abs(denom) < 1e-10) continue
		const t = vec3Dot(sp.normal, vec3Sub(sp.origin, ray.origin)) / denom
		if (t < 0) continue
		const point: Vec3 = vec3Add(ray.origin, vec3Scale(ray.direction, t))
		const frame = sectionPlaneFrame(model, sp)
		const d = vec3Sub(point, frame.center)
		if (Math.abs(vec3Dot(d, frame.xAxis)) > frame.halfU) continue
		if (Math.abs(vec3Dot(d, frame.yAxis)) > frame.halfV) continue
		if (!best || t < best.distance) best = { id: sp.id, distance: t, point }
	}
	return best
}
