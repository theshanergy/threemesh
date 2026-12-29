import type { SceneModel } from '@/types'

type Definitions = SceneModel['componentDefinitions']
type Instances = SceneModel['componentInstances']

// Each placement becomes at least one Object3D. A tiny file with a doubling
// hierarchy can require billions of nodes. Check before expanding it, including
// unused definitions which the component browser may render on their own.
// Depth protects recursive Three.js traversal and serialization. Neither limit
// is a traversal cutoff: every accepted placement is drawn and exported.
export const MAX_COMPONENT_DEPTH = 256
export const MAX_EXPANDED_INSTANCES = 100_000

interface Size { depth: number; count: number }

const summaries = new WeakMap<Definitions, Map<string, Size>>()

function check(depth: number, count: number): void {
  if (depth > MAX_COMPONENT_DEPTH) {
    throw new Error(`Components are nested more than ${MAX_COMPONENT_DEPTH} levels deep. Flatten part of the hierarchy first.`)
  }
  if (count > MAX_EXPANDED_INSTANCES) {
    throw new Error(`The component hierarchy would create more than ${MAX_EXPANDED_INSTANCES.toLocaleString()} instances. Reduce the number of nested copies.`)
  }
}

/** Validate and return the expanded placement count. O(stored definitions +
 * stored instances), even for shared subtrees. */
export function assertComponentGraph(definitions: Definitions, roots: Instances): number {
  const cached = summaries.get(definitions)
  const sizes = cached ?? new Map<string, Size>()
  const visiting = new Set<string>()

  function measure(id: string, level: number): Size {
    const known = sizes.get(id)
    if (known) return known
    if (visiting.has(id)) throw new Error('Cannot nest a component inside itself. This would create a cycle.')
    check(level, 1)
    const def = definitions[id]
    if (!def) throw new Error(`Missing component definition "${id}".`)
    visiting.add(id)
    const children = combine(def.geometry.instances ?? {}, level)
    visiting.delete(id)
    const size = { depth: 1 + children.depth, count: 1 + children.count }
    check(size.depth, size.count)
    sizes.set(id, size)
    return size
  }

  function combine(instances: Instances, level: number): Size {
    let depth = 0, count = 0
    for (const child of Object.values(instances)) {
      const size = measure(child.definitionId, level + 1)
      depth = Math.max(depth, size.depth)
      count += size.count
      check(depth, count)
    }
    return { depth, count }
  }

  if (!cached) {
    for (const id of Object.keys(definitions)) measure(id, 1)
    summaries.set(definitions, sizes)
  }
  return combine(roots, 0).count
}
