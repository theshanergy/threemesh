/**
 * Axes (P2.10) — custom drawing axes helpers.
 *
 * SceneModel.axes relocates the drawing origin/orientation used by the axes
 * helper display and axis-lock inference (x/y/z keys, arrow keys, Shift-held
 * axis locks, from-point alignment, xy/xz/yz plane locks). Absent = world
 * default. Stored orthonormal + right-handed; helpers here build/validate
 * that invariant.
 *
 * DELIBERATE PARTIAL SCOPE (mirrors the pragmatic SketchUp subset):
 * - The ground-plane drawing/inference fallback stays the WORLD ground
 *   (y = 0) — SketchUp custom axes don't move the ground plane either.
 * - Axis-lock inference colors/labels are unchanged (red/green/blue).
 * - Tools that consume axis-lock directions inherit custom axes for free;
 *   anything hard-coded to world axes (e.g. Rectangle's default in-plane
 *   basis via buildPlaneAxes, camera standard views) still uses world axes.
 */

import type { ModelAxes, SceneModel, Vec3 } from '@/types'
import { AXIS_X, AXIS_Y, AXIS_Z, vec3Cross, vec3Dot, vec3Length, vec3Normalize, vec3Scale, vec3Sub } from '@/utils/math3d'

/** World-default axes (used whenever model.axes is absent). */
export const WORLD_AXES: ModelAxes = {
	origin: [0, 0, 0],
	xDir: AXIS_X,
	yDir: AXIS_Y,
	zDir: AXIS_Z,
}

/** The model's effective drawing axes (world default when not customized). */
export function getModelAxes(model: SceneModel): ModelAxes {
	return model.axes ?? WORLD_AXES
}

/**
 * Build an orthonormal, right-handed axes record from an origin, a red (x)
 * direction and an approximate green (y) direction. y is projected to be
 * perpendicular to x; z = x × y. Returns null when either direction is
 * degenerate (zero length or parallel).
 */
export function orthonormalizeAxes(origin: Vec3, xDir: Vec3, yDirApprox: Vec3): ModelAxes | null {
	if (!origin.every(Number.isFinite) || !xDir.every(Number.isFinite) || !yDirApprox.every(Number.isFinite)) return null
	const x = vec3Normalize(xDir)
	if (vec3Length(x) < 0.5) return null
	const yProjected = vec3Sub(yDirApprox, vec3Scale(x, vec3Dot(yDirApprox, x)))
	if (vec3Length(yProjected) < 1e-6) return null
	const y = vec3Normalize(yProjected)
	const z = vec3Cross(x, y) // unit since x ⊥ y and both unit
	return { origin: [...origin] as Vec3, xDir: x, yDir: y, zDir: z }
}

/** True when the axes are (numerically) the world default. */
export function isDefaultAxes(axes: ModelAxes, eps = 1e-9): boolean {
	const near = (a: Vec3, b: Vec3): boolean =>
		Math.abs(a[0] - b[0]) < eps && Math.abs(a[1] - b[1]) < eps && Math.abs(a[2] - b[2]) < eps
	return (
		near(axes.origin, WORLD_AXES.origin) &&
		near(axes.xDir, WORLD_AXES.xDir) &&
		near(axes.yDir, WORLD_AXES.yDir) &&
		near(axes.zDir, WORLD_AXES.zDir)
	)
}

/** Set custom axes on the model (pure). Default axes clear the field instead. */
export function setModelAxes(model: SceneModel, axes: ModelAxes): SceneModel {
	if (isDefaultAxes(axes)) return clearModelAxes(model)
	return { ...model, axes }
}

/** Reset the drawing axes to the world default (pure). */
export function clearModelAxes(model: SceneModel): SceneModel {
	if (!model.axes) return model
	const { axes: _axes, ...rest } = model
	return rest
}
