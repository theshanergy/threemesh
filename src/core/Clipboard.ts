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
 * ANNOTATED DECISION (TODO.md P3.3): Ctrl+V pastes at a small fixed offset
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
import { addEdge, addFace, findEdge, getOrCreateVertex, mapFaceHoles } from './GeometryModel'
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
  /** Every definition (deep) the instances reference, cloned at copy time. */
  definitions: Record<string, ComponentDefinition>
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
  depth = 0,
): void {
  if (depth > 32 || out[definitionId]) return
  const def = model.componentDefinitions[definitionId]
  if (!def) return
  out[definitionId] = structuredClone(def)
  for (const child of Object.values(def.geometry.instances ?? {})) {
    collectDefinitions(model, child.definitionId, out, depth + 1)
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

  const faceIds = new Set<string>()
  const edgeIds = new Set<string>()
  const vertexIds = new Set<string>()
  const instanceIds = new Set<string>()
  for (const id of ids) {
    if (focus.faces[id]) faceIds.add(id)
    else if (focus.edges[id]) edgeIds.add(id)
    else if (focus.vertices[id]) vertexIds.add(id)
    else if (focus.componentInstances[id]) instanceIds.add(id)
  }
  // Faces bring bounding edges + vertices — outer boundary AND hole rings
  // (P0.4), so a copied holed face keeps its hole; edges bring endpoints.
  for (const fid of faceIds) {
    const face = focus.faces[fid]
    for (const loop of [face.vertices, ...(face.holes ?? [])]) {
      for (let i = 0; i < loop.length; i++) {
        vertexIds.add(loop[i])
        const e = findEdge(focus, loop[i], loop[(i + 1) % loop.length])
        if (e) edgeIds.add(e.id)
      }
    }
  }
  for (const eid of edgeIds) {
    const e = focus.edges[eid]
    if (!e) continue
    vertexIds.add(e.v1)
    vertexIds.add(e.v2)
  }

  if (faceIds.size === 0 && edgeIds.size === 0 && vertexIds.size === 0 && instanceIds.size === 0) {
    return false
  }

  const definitions: Record<string, ComponentDefinition> = {}
  const instances: ComponentInstance[] = []
  for (const iid of instanceIds) {
    const inst = focus.componentInstances[iid]
    instances.push(structuredClone(inst))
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
      componentDefinitions[id] = structuredClone(def)
      defsChanged = true
    }
  }
  if (defsChanged) m = { ...m, componentDefinitions }

  const newIds: string[] = []

  // Soup: weld vertices at the pasted position, dedupe edges, add faces.
  const vidMap = new Map<string, string>()
  const referenced = new Set<string>()
  for (const e of clip.edges) {
    referenced.add(e.v1)
    referenced.add(e.v2)
  }
  for (const f of clip.faces) {
    for (const vid of f.vertices) referenced.add(vid)
    for (const loop of f.holes ?? []) for (const vid of loop) referenced.add(vid)
  }
  for (const v of clip.vertices) {
    const [nm, nid] = getOrCreateVertex(m, [v.x + delta[0], v.y + delta[1], v.z + delta[2]])
    m = nm
    vidMap.set(v.id, nid)
    if (!referenced.has(v.id)) newIds.push(nid)
  }
  for (const e of clip.edges) {
    const v1 = vidMap.get(e.v1)
    const v2 = vidMap.get(e.v2)
    if (!v1 || !v2 || v1 === v2) continue
    const [nm, nid] = addEdge(m, v1, v2, {
      soft: e.soft,
      smooth: e.smooth,
      curve: e.curve,
      layerId: e.layerId,
      hidden: e.hidden,
    })
    m = nm
    newIds.push(nid)
  }
  for (const f of clip.faces) {
    const mapped = f.vertices.map(vid => vidMap.get(vid))
    if (mapped.some(v => !v) || new Set(mapped).size < 3) continue
    const [nm, nid] = addFace(m, mapped as string[], {
      materialId: f.materialId,
      layerId: f.layerId,
      hidden: f.hidden,
      reversed: f.reversed,
      holes: mapFaceHoles(f, vidMap), // P0.4 — holes survive paste
    })
    m = nm
    newIds.push(nid)
  }

  // Instances: fresh ids, world transform translated by delta.
  if (clip.instances.length > 0) {
    const componentInstances = { ...m.componentInstances }
    for (const inst of clip.instances) {
      const nid = genId()
      const transform = [...inst.transform]
      transform[12] += delta[0]
      transform[13] += delta[1]
      transform[14] += delta[2]
      componentInstances[nid] = { ...structuredClone(inst), id: nid, transform }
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
  s.applyModel(next)
  s.setSelection(newIds)
  s.pushToHistory(opts.inPlace ? 'Paste In Place' : 'Paste')

  // Plain paste hands the selection to Move for placement (annotated
  // approximation of SketchUp Web's paste-attached-to-cursor).
  if (!opts.inPlace) getToolManager()?.setActiveTool('move')
  return true
}
