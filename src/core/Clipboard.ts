/**
 * Clipboard — internal Copy / Cut / Paste / Paste In Place (P3.3).
 *
 * Module-level clipboard (NOT the OS clipboard). Copy snapshots the current
 * selection out of the OPEN context's focus model in WORLD coordinates
 * (faces bring their bounding edges + vertices, edges bring endpoints —
 * the copySelectionTransformed expansion rules), plus any component
 * instances with their world transforms AND the definitions they reference
 * (deep, so Cut → GC → Paste still works). Because the snapshot is in world
 * coordinates and paste routes through the EditContext funnels, copying in
 * one group and pasting in another preserves world position exactly.
 *
 * Design decision: Ctrl+V pastes at a small fixed offset
 * from the original, selects the copy and switches to the Move tool —
 * SketchUp Web's attach-ghost-to-cursor flow is deferred (MoveTool's
 * copy-drag machinery expects a live mousedown). Paste In Place
 * (Ctrl+Shift+V) pastes at the exact original world coordinates.
 * Section planes / annotations / guides are not clipboard entities.
 */

import type { SceneModel, Vertex, Edge, Face, ComponentInstance, ComponentDefinition, Vec3 } from '@/types'
import { genId } from '@/utils/id'
import { useSceneStore } from '@/store/sceneStore'
import { getFocusModel, withEditContext } from './EditContext'
import { expandGeometrySelection, mergeGeometry } from './GeometryBatch'
import { getToolManager } from '@/utils/globals'

/** Offset applied by a plain Paste so the copy is visibly distinct. */
const PASTE_OFFSET: Vec3 = [12, 0, 12]

interface ClipboardData {
  /** Soup snapshot in world coordinates (focus-model entities, cloned). */
  vertices: Vertex[]
  edges: Edge[]
  faces: Face[]
  /** Instances with world transforms (from the focus model). */
  instances: ComponentInstance[]
  /** Every definition (deep) the instances reference, immutable at copy time. */
  definitions: Record<string, ComponentDefinition>
  layers: SceneModel['layers']
  materials: SceneModel['materials']
}

let clipboard: ClipboardData | null = null

export function hasClipboardContent(): boolean {
  return clipboard !== null
}

// ─── Copy ────────────────────────────────────────────────────────────────────

/** Deep-collect the definitions an instance tree references. */
function collectDefinitions(
  model: SceneModel,
  definitionId: string,
  out: Record<string, ComponentDefinition>,
): void {
  if (out[definitionId]) return
  const def = model.componentDefinitions[definitionId]
  if (!def) return
  out[definitionId] = def
  for (const child of Object.values(def.geometry.instances ?? {})) {
    collectDefinitions(model, child.definitionId, out)
  }
}

/**
 * Snapshot the current selection into the clipboard. Returns false when the
 * selection contains no copyable entities (faces/edges/vertices/instances).
 */
export function copySelectionToClipboard(): boolean {
  const s = useSceneStore.getState()
  const focus = getFocusModel(s.model, s.editingPath)
  const ids = s.selection.ids
  if (ids.length === 0) return false

  const { faceIds, edgeIds, vertexIds, instanceIds } = expandGeometrySelection(focus, ids)

  if (faceIds.size === 0 && edgeIds.size === 0 && vertexIds.size === 0 && instanceIds.size === 0) {
    return false
  }

  const definitions: Record<string, ComponentDefinition> = {}
  const instances: ComponentInstance[] = []
  for (const iid of instanceIds) {
    const inst = focus.componentInstances[iid]
    instances.push(inst)
    // Definitions come from the FULL model — the focus model carries them too,
    // but this is explicit about where definitions live.
    collectDefinitions(s.model, inst.definitionId, definitions)
  }

  clipboard = {
    vertices: [...vertexIds].map(id => ({ ...focus.vertices[id] })),
    edges: [...edgeIds].map(id => ({ ...focus.edges[id] })).filter(e => e.id),
    faces: [...faceIds].map(id => ({
      ...focus.faces[id],
      vertices: [...focus.faces[id].vertices],
      ...(focus.faces[id].holes ? { holes: focus.faces[id].holes.map(l => [...l]) } : {}),
    })),
    instances,
    definitions,
    layers: s.model.layers,
    materials: s.model.materials,
  }
  return true
}

// ─── Cut ─────────────────────────────────────────────────────────────────────

/** Copy the selection, then delete it (one 'Cut' history entry). */
export function cutSelection(): boolean {
  if (!copySelectionToClipboard()) return false
  const s = useSceneStore.getState()
  s.removeEntitiesAction(s.selection.ids)
  s.clearSelection()
  s.pushToHistory('Cut')
  return true
}

// ─── Paste ───────────────────────────────────────────────────────────────────

/**
 * Merge the clipboard into a (focus) model, translated by `delta`.
 * Vertices weld at the destination; edges dedupe; instances get fresh ids.
 * Missing definitions are re-added (Cut may have garbage-collected them).
 */
function mergeClipboard(model: SceneModel, clip: ClipboardData, delta: Vec3): [SceneModel, string[]] {
  let m = model

  // Re-add any definitions the model no longer has (same ids — instances of
  // the same definition pasted twice share it).
  const componentDefinitions = { ...m.componentDefinitions }
  let defsChanged = false
  for (const [id, def] of Object.entries(clip.definitions)) {
    if (!componentDefinitions[id]) {
      componentDefinitions[id] = def
      defsChanged = true
    }
  }
  if (defsChanged) m = { ...m, componentDefinitions }

  // Cross-document paste (or restoring a deleted tag) must also restore
  // referenced appearances. Retain live changes to existing IDs. Traverse
  // only newly installed definitions, never unrelated geometry or textures.
  if (clip.materials !== m.materials || clip.layers !== m.layers) {
    let { materials, layers } = m
    const bringTag = (item: Edge | Face | ComponentInstance) => {
      const id = item.layerId
      if (!layers[id] && clip.layers[id]) {
        if (layers === m.layers) layers = { ...layers }
        layers[id] = clip.layers[id]
      }
    }
    const bringFace = (face: Face) => {
      bringTag(face)
      const id = face.materialId
      if (id && !materials[id] && clip.materials[id]) {
        if (materials === m.materials) materials = { ...materials }
        materials[id] = clip.materials[id]
      }
    }
    clip.edges.forEach(bringTag)
    clip.faces.forEach(bringFace)
    clip.instances.forEach(bringTag)
    for (const [id, { geometry }] of Object.entries(clip.definitions)) {
      if (model.componentDefinitions[id]) continue
      Object.values(geometry.edges).forEach(bringTag)
      Object.values(geometry.faces).forEach(bringFace)
      Object.values(geometry.instances ?? {}).forEach(bringTag)
    }
    if (layers !== m.layers || materials !== m.materials) m = { ...m, materials, layers }
  }

  // Paste selects the new faces, edges and isolated vertices.
  const referenced = new Set<string>()
  for (const e of clip.edges) {
    referenced.add(e.v1)
    referenced.add(e.v2)
  }
  for (const f of clip.faces) {
    for (const vid of f.vertices) referenced.add(vid)
    for (const loop of f.holes ?? []) for (const vid of loop) referenced.add(vid)
  }
  const merged = mergeGeometry(
    m, clip,
    ([x, y, z]) => [x + delta[0], y + delta[1], z + delta[2]],
    id => !referenced.has(id),
  )
  m = merged.model
  const { newIds } = merged

  // Instances: fresh ids, world transform translated by delta.
  if (clip.instances.length > 0) {
    const componentInstances = { ...m.componentInstances }
    for (const inst of clip.instances) {
      const nid = genId()
      const transform = [...inst.transform]
      transform[12] += delta[0]
      transform[13] += delta[1]
      transform[14] += delta[2]
      componentInstances[nid] = { ...inst, id: nid, transform }
      newIds.push(nid)
    }
    m = { ...m, componentInstances }
  }

  return [m, newIds]
}

/**
 * Paste the clipboard into the OPEN context. `inPlace` pastes at the exact
 * original world coordinates; otherwise a small offset is applied, and the
 * Move tool is activated so the copy can be repositioned immediately.
 */
export function pasteClipboard(opts: { inPlace: boolean }): boolean {
  const clip = clipboard
  if (!clip) return false
  const s = useSceneStore.getState()
  const delta: Vec3 = opts.inPlace ? [0, 0, 0] : PASTE_OFFSET

  let newIds: string[] = []
  const next = withEditContext(s.model, s.editingPath, m => {
    const [nm, ids] = mergeClipboard(m, clip, delta)
    newIds = ids
    return nm
  })
  if (newIds.length === 0) return false
  if (!s.applyModel(next)) return false
  s.setSelection(newIds)
  s.pushToHistory(opts.inPlace ? 'Paste In Place' : 'Paste')

  // Plain paste hands the selection to Move for placement (annotated
  // approximation of SketchUp Web's paste-attached-to-cursor).
  if (!opts.inPlace) getToolManager()?.setActiveTool('move')
  return true
}
