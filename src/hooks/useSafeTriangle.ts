import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Safe-triangle hover intent for flyout submenus (the classic "menu aim"
 * pattern).
 *
 * Problem: with a flyout submenu open, moving the pointer diagonally toward
 * the panel crosses sibling items, and a naive hover handler switches the
 * submenu away instantly. Fix: when a sibling requests a switch while the
 * pointer sits inside the triangle formed by its recent position (apex) and
 * the open panel's two near-edge corners (spanning the panel's full facing
 * edge), the switch is DELAYED by a grace period. The grace period renews
 * while the pointer keeps progressing toward the panel; leaving the triangle
 * (or stalling past the grace period) applies the pending switch immediately.
 * Reaching the panel abandons the pending switch.
 *
 * The hook owns which submenu is open (`active`, keyed by any value type —
 * typically the item index). One instance manages one level of flyouts;
 * nested levels each get their own instance.
 */

interface Point {
	x: number
	y: number
}

interface PendingSwitch<T> {
	value: T | null
	/** Triangle apex — pointer position when the switch was requested. */
	anchor: Point
	/** Horizontal distance to the panel edge at the last progress check. */
	lastDist: number
}

/** 2D cross product of (b - a) × (p - a). */
const cross = (a: Point, b: Point, p: Point): number => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)

const pointInTriangle = (p: Point, a: Point, b: Point, c: Point): boolean => {
	const d1 = cross(a, b, p)
	const d2 = cross(b, c, p)
	const d3 = cross(c, a, p)
	const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
	const hasPos = d1 > 0 || d2 > 0 || d3 > 0
	return !(hasNeg && hasPos)
}

/** Minimal pointer-event shape — accepts React or native pointer events. */
export interface PointerLike {
	clientX: number
	clientY: number
}

export interface SafeTriangle<T> {
	/** Currently open submenu key, or null when none is open. */
	active: T | null
	/**
	 * Hover-intent switch request (attach via onPointerEnter on every item;
	 * pass the item's key for submenu parents, null for plain items).
	 */
	requestChange: (value: T | null, e?: PointerLike) => void
	/** Immediate switch, bypassing the triangle (clicks / touch taps). */
	openNow: (value: T | null) => void
	/** Pointer reached the open panel — abandon any pending switch. */
	cancelPending: () => void
	/** Attach to the menu panel root so pointer motion is tracked. */
	onPointerMove: (e: PointerLike) => void
	/** Callback ref for the currently open submenu panel element. */
	submenuRef: (el: HTMLElement | null) => void
}

export function useSafeTriangle<T>(graceMs = 300): SafeTriangle<T> {
	const [active, setActive] = useState<T | null>(null)
	const activeRef = useRef<T | null>(null)
	const submenuElRef = useRef<HTMLElement | null>(null)
	/** Last few pointer positions (newest last) — [0] is the triangle apex. */
	const historyRef = useRef<Point[]>([])
	const pendingRef = useRef<PendingSwitch<T> | null>(null)
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current)
			timerRef.current = null
		}
	}, [])

	// Clean up the grace timer on unmount (menu closed).
	useEffect(() => clearTimer, [clearTimer])

	const commit = useCallback(
		(value: T | null) => {
			clearTimer()
			pendingRef.current = null
			activeRef.current = value
			setActive(value)
		},
		[clearTimer],
	)

	const cancelPending = useCallback(() => {
		clearTimer()
		pendingRef.current = null
	}, [clearTimer])

	const startGrace = useCallback(() => {
		clearTimer()
		timerRef.current = setTimeout(() => {
			timerRef.current = null
			// Stalled inside the triangle past the grace period — switch now.
			if (pendingRef.current) commit(pendingRef.current.value)
		}, graceMs)
	}, [clearTimer, commit, graceMs])

	/** Horizontal distance from p to the panel's facing edge (negative = past it). */
	const distToPanel = (p: Point, r: DOMRect, apex: Point): number => (r.left >= apex.x ? r.left - p.x : p.x - r.right)

	const inSafeTriangle = useCallback((p: Point, apex: Point): boolean => {
		const el = submenuElRef.current
		if (!el) return false
		const r = el.getBoundingClientRect()
		if (r.width === 0 || r.height === 0) return false
		// Near edge: the full vertical edge of the panel facing the apex.
		const edgeX = r.left >= apex.x ? r.left : r.right
		return pointInTriangle(p, apex, { x: edgeX, y: r.top }, { x: edgeX, y: r.bottom })
	}, [])

	const requestChange = useCallback(
		(value: T | null, e?: PointerLike) => {
			if (value === activeRef.current) {
				// Back on the open submenu's own parent item — nothing to switch.
				cancelPending()
				return
			}
			const hist = historyRef.current
			const p: Point | undefined = e ? { x: e.clientX, y: e.clientY } : hist[hist.length - 1]
			const apex = hist[0] ?? p
			const el = submenuElRef.current
			// Nothing open (or no motion data) — switch immediately.
			if (activeRef.current === null || !el || !p || !apex) {
				commit(value)
				return
			}
			if (inSafeTriangle(p, apex)) {
				// Heading toward the open panel — delay the switch.
				pendingRef.current = { value, anchor: apex, lastDist: distToPanel(p, el.getBoundingClientRect(), apex) }
				startGrace()
			} else {
				commit(value)
			}
		},
		[cancelPending, commit, inSafeTriangle, startGrace],
	)

	const onPointerMove = useCallback(
		(e: PointerLike) => {
			const p = { x: e.clientX, y: e.clientY }
			const hist = historyRef.current
			const prev = hist[hist.length - 1]
			if (prev && prev.x === p.x && prev.y === p.y) return
			hist.push(p)
			if (hist.length > 3) hist.shift()

			const pending = pendingRef.current
			const el = submenuElRef.current
			if (!pending || !el) return
			const r = el.getBoundingClientRect()
			if (p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom) {
				// Arrived at the panel — the pending switch is moot.
				cancelPending()
				return
			}
			if (!inSafeTriangle(p, pending.anchor)) {
				// Clearly outside the intent triangle — apply the switch now.
				commit(pending.value)
				return
			}
			const dist = distToPanel(p, r, pending.anchor)
			if (dist < pending.lastDist) {
				// Still progressing toward the panel — renew the grace period.
				pending.lastDist = dist
				startGrace()
			}
			// Inside the triangle but not progressing: let the running grace
			// timer decide (stall → switch).
		},
		[cancelPending, commit, inSafeTriangle, startGrace],
	)

	const submenuRef = useCallback((el: HTMLElement | null) => {
		submenuElRef.current = el
	}, [])

	return { active, requestChange, openNow: commit, cancelPending, onPointerMove, submenuRef }
}
