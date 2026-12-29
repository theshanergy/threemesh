import type { Group, Object3D } from 'three'

/**
 * Compact a renderer-owned group in one pass. Object3D.remove splices its
 * array per child, and clear() spreads it onto the JS stack. Both break down
 * when leaving X-ray with tens of thousands of individually sorted faces.
 * Preserve child order, parent pointers and Three's removal notifications.
 */
export function detachChildren(group: Group, selected?: ReadonlySet<Object3D>): void {
	const children = group.children
	if (!children.length || selected?.size === 0) return
	const removed = selected ?? children.slice()
	let kept = 0
	if (selected) {
		for (const child of children) {
			if (!selected.has(child)) children[kept++] = child
		}
	}
	children.length = kept
	for (const child of removed) {
		if (child.parent !== group) continue
		child.parent = null
		child.dispatchEvent({ type: 'removed' })
		group.dispatchEvent({ type: 'childremoved', child })
	}
}
