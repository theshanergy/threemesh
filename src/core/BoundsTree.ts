import { Box3 } from 'three'
import type { Vec3 } from '@/types'
import { FULL_SCAN_LIMIT, isSpatialIndexingEnabled } from './SpatialIndex'

interface Node {
  box: Box3
  begin: number
  end: number
  left?: Node
  right?: Node
}

/**
 * Broad phase for point, segment and polygon queries. Partition primitive
 * centers along the longest axis. Bounds stay in definition coordinates,
 * so neither camera movement nor copying a component rebuilds the tree.
 * Store only node boxes and the index permutation after construction.
 */
export class BoundsTree<T> {
  private root?: Node
  private order?: Uint32Array

  constructor(
    readonly items: T[],
    private readonly positions: (item: T) => Vec3[],
  ) {}

  /** Return a conservative superset in source order for stable snap ties. */
  query(intersects: (box: Box3) => boolean): T[] {
    if (this.items.length <= FULL_SCAN_LIMIT || !isSpatialIndexingEnabled()) return this.items
    if (!this.root) this.build()
    const order = this.order!
    const matches: number[] = []
    const visit = (node: Node): void => {
      if (!intersects(node.box)) return
      if (node.left && node.right) {
        visit(node.left)
        visit(node.right)
      } else {
        for (let i = node.begin; i < node.end; i++) matches.push(order[i])
      }
    }
    visit(this.root!)
    return matches.sort((a, b) => a - b).map(i => this.items[i])
  }

  private build(): void {
    const count = this.items.length
    const order = this.order = new Uint32Array(count)
    const bounds = new Float64Array(6 * count)
    for (let i = 0; i < count; i++) {
      order[i] = i
      const offset = 6 * i
      const points = this.positions(this.items[i])
      for (let axis = 0; axis < 3; axis++) {
        let min = points[0][axis], max = min
        for (let j = 1; j < points.length; j++) {
          min = Math.min(min, points[j][axis])
          max = Math.max(max, points[j][axis])
        }
        bounds[offset + axis] = min
        bounds[offset + 3 + axis] = max
      }
    }

    const partition = (begin: number, end: number, depth: number): Node => {
      const box = new Box3()
      const { min, max } = box
      for (let k = begin; k < end; k++) {
        const i = order[k] * 6
        min.x = Math.min(min.x, bounds[i])
        min.y = Math.min(min.y, bounds[i + 1])
        min.z = Math.min(min.z, bounds[i + 2])
        max.x = Math.max(max.x, bounds[i + 3])
        max.y = Math.max(max.y, bounds[i + 4])
        max.z = Math.max(max.z, bounds[i + 5])
      }
      const node: Node = { box, begin, end }
      if (end - begin > 8 && depth < 32) {
        const x = max.x - min.x, y = max.y - min.y, z = max.z - min.z
        const axis = x >= y && x >= z ? 0 : y >= z ? 1 : 2
        const split = min.getComponent(axis) + max.getComponent(axis)
        let middle = begin
        for (let k = begin; k < end; k++) {
          const i = order[k] * 6 + axis
          if (bounds[i] + bounds[i + 3] < split) {
            const temp = order[middle]
            order[middle++] = order[k]
            order[k] = temp
          }
        }
        // Very long or coincident primitives can all fall on one side.
        // An unsplit leaf costs extra exact tests but can never miss a hit.
        if (middle !== begin && middle !== end) {
          node.left = partition(begin, middle, depth + 1)
          node.right = partition(middle, end, depth + 1)
        }
      }
      box.expandByScalar(1e-7)
      return node
    }
    this.root = partition(0, count, 0)
  }
}
