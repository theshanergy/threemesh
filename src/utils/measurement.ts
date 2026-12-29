/**
 * Measurement (VCB) input parser.
 *
 * Model world units are inches (see formatLength in math3d.ts: a raw value of
 * 12 formats as 1'). All lengths returned by the parser are converted to
 * inches. Plain (unit-less) numbers are interpreted in the ACTIVE MODEL's
 * unit (P3.7 units registry — see utils/units.ts); explicit units always win.
 *
 * Supported syntax:
 *   Plain number        3, -2.5, .75          → length in the default unit
 *   Metric              3m, 2.5cm, 40mm       → converted to inches
 *   Imperial            5', 6", 5'6", 5' 6"   → feet/inches
 *   Fractional inches   1/2", 3 1/2", 5' 3 1/2"
 *   Negative            -5, -3m, -2'          → direction reversal
 *   Pair                3,4  or  3';2'        → {kind:'pair'} (rectangle w,d)
 *   Triple              1,2,3                 → {kind:'triple'} (scale x,y,z)
 *   Segments            24s                   → {kind:'segments'}
 *   Repeat              5x or 5*              → {kind:'repeat'} (arrays, P1.5)
 *   Divide              5/                    → {kind:'divide'} (arrays, P1.5)
 *
 * Plain numbers keep explicitUnit=false so tools that want a unitless number
 * (Rotate: degrees, Scale: factor) can tell them apart from typed lengths.
 */

import { getCurrentUnits, plainNumberUnit, UNIT_TO_INCHES } from '@/utils/units'

export type ParsedMeasurement =
	| { kind: 'length'; value: number; explicitUnit: boolean }
	| { kind: 'pair'; a: number; b: number; explicitUnit: boolean }
	| { kind: 'triple'; a: number; b: number; c: number; explicitUnit: boolean }
	| { kind: 'segments'; n: number }
	| { kind: 'repeat'; n: number }
	| { kind: 'divide'; n: number }

/** Parsed scalar: value in inches. */
interface ScalarResult {
	value: number
	explicitUnit: boolean
}

/** Recover a plain, unitless input for angles and scale factors. The length
 * parser uses the active length unit even when the text contains no suffix. */
export function unitlessValue(inches: number): number {
	return inches / UNIT_TO_INCHES[plainNumberUnit(getCurrentUnits())]
}

/** Parse a plain (unsigned) decimal number. Returns NaN on failure. */
function parseDecimal(s: string): number {
	if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return NaN
	return parseFloat(s)
}

/**
 * Parse an inches expression (no feet part): `6`, `6.5`, `1/2`, `3 1/2`,
 * each with an optional trailing `"`. Returns inches or NaN.
 */
function parseInchesPart(s: string): { value: number; hadMark: boolean } | null {
	let str = s.trim()
	let hadMark = false
	if (str.endsWith('"')) {
		hadMark = true
		str = str.slice(0, -1).trim()
	}
	if (str.length === 0) return null

	// Mixed fraction: `3 1/2`
	const mixed = str.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/)
	if (mixed) {
		const den = parseInt(mixed[3], 10)
		if (den === 0) return null
		return { value: parseInt(mixed[1], 10) + parseInt(mixed[2], 10) / den, hadMark }
	}

	// Simple fraction: `1/2`
	const frac = str.match(/^(\d+)\s*\/\s*(\d+)$/)
	if (frac) {
		const den = parseInt(frac[2], 10)
		if (den === 0) return null
		return { value: parseInt(frac[1], 10) / den, hadMark }
	}

	const dec = parseDecimal(str)
	if (isNaN(dec)) return null
	return { value: dec, hadMark }
}

/**
 * Parse a single scalar length. Result value is in inches.
 * Returns null if the string is not a valid scalar length.
 */
function parseScalarLength(raw: string): ScalarResult | null {
	let s = raw.trim()
	if (s.length === 0) return null

	let sign = 1
	if (s.startsWith('-')) {
		sign = -1
		s = s.slice(1).trim()
	} else if (s.startsWith('+')) {
		s = s.slice(1).trim()
	}
	if (s.length === 0) return null

	// Metric: 3m / 2.5cm / 40mm (also accept `in` and `ft` word units)
	const metric = s.match(/^(\d+\.?\d*|\.\d+)\s*(mm|cm|m|in|ft)$/i)
	if (metric) {
		const factor = UNIT_TO_INCHES[metric[2].toLowerCase() as keyof typeof UNIT_TO_INCHES]
		return { value: sign * parseFloat(metric[1]) * factor, explicitUnit: true }
	}

	// Imperial with a feet mark: 5' | 5'6" | 5' 6" | 5' 3 1/2"
	const feetIdx = s.indexOf("'")
	if (feetIdx >= 0) {
		const feetStr = s.slice(0, feetIdx).trim()
		const rest = s.slice(feetIdx + 1).trim()
		const feet = parseDecimal(feetStr)
		if (isNaN(feet)) return null
		let inches = 0
		if (rest.length > 0) {
			const part = parseInchesPart(rest)
			if (!part) return null
			inches = part.value
		}
		return { value: sign * (feet * 12 + inches), explicitUnit: true }
	}

	// Inches (with `"` mark) or fraction: 6" | 1/2" | 3 1/2" | 1/2 | 3 1/2
	if (s.includes('"') || s.includes('/')) {
		const part = parseInchesPart(s)
		if (!part) return null
		return { value: sign * part.value, explicitUnit: true }
	}

	// Plain number → active model unit (P3.7), not explicit
	const dec = parseDecimal(s)
	if (isNaN(dec)) return null
	return { value: sign * dec * UNIT_TO_INCHES[plainNumberUnit(getCurrentUnits())], explicitUnit: false }
}

/**
 * Parse a raw VCB string into a measurement. Returns null on garbage.
 */
export function parseMeasurement(raw: string): ParsedMeasurement | null {
	const s = raw.trim()
	if (s.length === 0) return null

	// Segment count: 24s
	const seg = s.match(/^(\d+)\s*s$/i)
	if (seg) {
		const n = parseInt(seg[1], 10)
		return Number.isSafeInteger(n) && n > 0 ? { kind: 'segments', n } : null
	}

	// Repeat: 5x or 5*
	const rep = s.match(/^(\d+)\s*[x*]$/i)
	if (rep) {
		const n = parseInt(rep[1], 10)
		return Number.isSafeInteger(n) && n > 0 ? { kind: 'repeat', n } : null
	}

	// Divide: 5/ (trailing slash, nothing after — distinct from fractions)
	const div = s.match(/^(\d+)\s*\/$/)
	if (div) {
		const n = parseInt(div[1], 10)
		return Number.isSafeInteger(n) && n > 0 ? { kind: 'divide', n } : null
	}

	// Pair `3,4` / `3';2'` or triple `1,2,3` — separator is comma or semicolon
	if (/[,;]/.test(s)) {
		const parts = s.split(/[,;]/)
		if (parts.length !== 2 && parts.length !== 3) return null
		const scalars = parts.map(parseScalarLength)
		if (scalars.some(p => p === null || !Number.isFinite(p.value))) return null
		const explicitUnit = scalars.some(p => p!.explicitUnit)
		if (parts.length === 2) {
			return { kind: 'pair', a: scalars[0]!.value, b: scalars[1]!.value, explicitUnit }
		}
		return { kind: 'triple', a: scalars[0]!.value, b: scalars[1]!.value, c: scalars[2]!.value, explicitUnit }
	}

	const scalar = parseScalarLength(s)
	if (!scalar || !Number.isFinite(scalar.value)) return null
	return { kind: 'length', value: scalar.value, explicitUnit: scalar.explicitUnit }
}
