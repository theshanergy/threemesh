/**
 * Units registry (P3.7).
 *
 * The units setting lives in the MODEL (SceneModel.units) so files carry
 * their units, but ~40 call sites format lengths (formatLength/formatArea in
 * math3d, every tool's VCB readout) and threading a units parameter through
 * all of them would be pure noise. Instead this module holds a module-level
 * CURRENT-UNITS registry: sceneStore subscribes to `model.units` and pushes
 * every change here (covers set/undo/redo/open/rehydrate — any store write
 * that swaps the units object), and formatLength/formatArea/parseMeasurement
 * read it as their default. World units remain INCHES everywhere; only
 * display formatting and plain-number VCB parsing change.
 *
 * Dependency-free on purpose (no store imports) — math3d and measurement
 * import from here without cycles.
 */

import type { LengthUnit, ModelUnits } from '@/types'

export const DEFAULT_UNITS: ModelUnits = { system: 'imperial', lengthUnit: 'ftin', precision: 2 }

/** Inches per unit — model world units are inches. */
export const UNIT_TO_INCHES: Record<Exclude<LengthUnit, 'ftin'>, number> = {
	in: 1,
	ft: 12,
	mm: 1 / 25.4,
	cm: 1 / 2.54,
	m: 1 / 0.0254,
}

export const IMPERIAL_UNITS: LengthUnit[] = ['ftin', 'in', 'ft']
export const METRIC_UNITS: LengthUnit[] = ['mm', 'cm', 'm']

export function defaultUnitForSystem(system: ModelUnits['system']): LengthUnit {
	return system === 'metric' ? 'm' : 'ftin'
}

/** Clamp/repair an arbitrary units object into a valid ModelUnits. */
export function normalizeUnits(units: Partial<ModelUnits> | undefined): ModelUnits {
	const system = units?.system === 'metric' ? 'metric' : 'imperial'
	const allowed = system === 'metric' ? METRIC_UNITS : IMPERIAL_UNITS
	const lengthUnit =
		units?.lengthUnit && allowed.includes(units.lengthUnit) ? units.lengthUnit : defaultUnitForSystem(system)
	const precision =
		typeof units?.precision === 'number' && Number.isFinite(units.precision)
			? Math.min(4, Math.max(0, Math.round(units.precision)))
			: DEFAULT_UNITS.precision
	return { system, lengthUnit, precision }
}

/**
 * The unit a plain (unit-less) typed number is interpreted in. SketchUp
 * convention: in the feet-inches composite format plain numbers are inches.
 */
export function plainNumberUnit(units: ModelUnits): Exclude<LengthUnit, 'ftin'> {
	return units.lengthUnit === 'ftin' ? 'in' : units.lengthUnit
}

/** Short display label for the VCB ("ft-in", "mm", …). */
export function unitLabel(units: ModelUnits): string {
	return units.lengthUnit === 'ftin' ? 'ft-in' : units.lengthUnit
}

// ─── Registry ────────────────────────────────────────────────────────────────

let currentUnits: ModelUnits = DEFAULT_UNITS

/** Active model units (the store keeps this in sync with model.units). */
export function getCurrentUnits(): ModelUnits {
	return currentUnits
}

/** Install the active model's units (undefined = default imperial ft-in). */
export function setCurrentUnits(units: ModelUnits | undefined): void {
	currentUnits = units ? normalizeUnits(units) : DEFAULT_UNITS
}
