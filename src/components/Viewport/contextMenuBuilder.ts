/**
 * contextMenuBuilder — context-sensitive right-click menu (P3.2).
 *
 * Two responsibilities, kept in ONE place so the menu stays declarative:
 *  1. resolveContextHit — hit-test under the cursor (raycastModelAll +
 *     annotations/section planes/guides, mirroring SelectTool's priorities)
 *     and, SketchUp-style, SELECT the hit entity when it isn't already in
 *     the current selection.
 *  2. buildContextMenuItems — build the menu for the resolved entity kind.
 *
 * ANNOTATED SKIPS (TODO.md P3.2): edge "Divide" (needs an N-segment
 * interactive flow); empty-space "Hide Rest of Model" (needs per-context
 * rest-of-model dimming).
 */

import type * as THREE from 'three'
import type { SceneModel, Vec3 } from '@/types'
import type { ContextMenuItem } from './ContextMenu'
import { useSceneStore } from '@/store/sceneStore'
import { useUIStore } from '@/store/uiStore'
import { useToolStore } from '@/store/toolStore'
import { getFocusModel, getPathInstances, withEditContext } from '@/core/EditContext'
import {
  raycastModelAll,
  raycastGuides,
  collectSelectableIds,
  isEntitySelectable,
} from '@/core/InferenceEngine'
import { raycastSectionPlanes, toggleSectionPlaneActive, reverseSectionPlane, setSectionPlaneHidden } from '@/core/SectionPlanes'
import { hitTestAnnotations } from '@/core/Annotations'
import { getSelectionBounds } from '@/core/Operations'
import { scaleInstances, getInstanceBounds, getInstanceDefinition } from '@/core/GroupOperations'
import { findEdge } from '@/core/GeometryModel'
import { hideSelection } from '@/core/Visibility'
import { hasClipboardContent, pasteClipboard } from '@/core/Clipboard'
import { intersectFacesWithModel } from '@/core/IntersectFaces'
import { runSolidTool, getSolidToolPair, SOLID_OP_LABELS, type SolidOp } from '@/core/SolidTools'
import { clearModelAxes } from '@/core/Axes'
import { getViewportRenderer } from '@/utils/globals'
import { rayFromCamera, screenToNDC } from '@/utils/math3d'
import { showPromptDialog } from '@/store/dialogStore'

// ─── Hit Resolution ──────────────────────────────────────────────────────────

export type ContextHitKind =
  | 'face'
  | 'edge'
  | 'vertex'
  | 'instance'
  | 'sectionplane'
  | 'annotation'
  | 'guide'
  | 'empty'

export interface ContextHit {
  kind: ContextHitKind
  id: string | null
}

/**
 * Hit-test the cursor position and sync the selection (SketchUp behavior:
 * right-clicking an entity outside the selection selects just it; clicking
 * inside the selection keeps it; guides/empty space leave it untouched).
 */
export function resolveContextHit(opts: {
  x: number
  y: number
  camera: THREE.Camera
  width: number
  height: number
}): ContextHit {
  const { x, y, camera, width, height } = opts
  const store = useSceneStore.getState()
  const focus = getFocusModel(store.model, store.editingPath)
  const ray = rayFromCamera(...screenToNDC(x, y, width, height), camera)

  const hit = raycastModelAll(focus, ray, camera, width, height, x, y)[0] ?? null

  // Annotations (root only): label pill outranks everything; lines lose to
  // thin edge/vertex picks (SelectTool priority rules).
  if (store.editingPath.length === 0) {
    const annHit = hitTestAnnotations(store.model, camera, width, height, x, y)
    if (annHit && (annHit.part === 'label' || !hit || (hit.type !== 'edge' && hit.type !== 'vertex'))) {
      return selectAndReturn({ kind: 'annotation', id: annHit.id })
    }
  }

  // Section plane widgets (root only, widgets visible): lose to edge/vertex,
  // beat face/instance only when closer along the ray.
  if (store.editingPath.length === 0 && useUIStore.getState().viewOptions.sectionPlanes !== false) {
    const spHit = raycastSectionPlanes(store.model, ray)
    if (spHit && (!hit || (hit.type !== 'edge' && hit.type !== 'vertex' && spHit.distance < hit.distance))) {
      return selectAndReturn({ kind: 'sectionplane', id: spHit.id })
    }
  }

  // Guides: beat broad face/instance hits, lose to edge/vertex. Guides are
  // NOT selectable (P1.6) — the menu offers Erase without selection sync.
  const guideHit = raycastGuides(focus, ray, camera, width, height, x, y)
  if (guideHit && (!hit || (hit.type !== 'edge' && hit.type !== 'vertex'))) {
    return { kind: 'guide', id: guideHit.id }
  }

  if (!hit) return { kind: 'empty', id: null }
  return selectAndReturn({ kind: hit.type, id: hit.id })
}

function selectAndReturn(hit: ContextHit): ContextHit {
  const store = useSceneStore.getState()
  if (hit.id && !store.selection.ids.includes(hit.id) && !isVertexOfSelection(store, hit)) {
    store.setSelection([hit.id])
  }
  return hit
}

/**
 * A vertex pick on a multi-entity selection counts as "inside the selection"
 * when a selected edge or face uses that vertex. Select All never includes
 * vertices (collectSelectableIds is faces+edges), so without this a
 * right-click near a corner of fully-selected geometry would clobber the
 * whole selection with one vertex — and swap Make Group out of the menu.
 */
function isVertexOfSelection(
  store: ReturnType<typeof useSceneStore.getState>,
  hit: ContextHit,
): boolean {
  const vertexId = hit.id
  if (hit.kind !== 'vertex' || !vertexId || store.selection.ids.length < 2) return false
  const focus = getFocusModel(store.model, store.editingPath)
  if (!focus.vertices[vertexId]) return false
  return store.selection.ids.some(id => {
    const e = focus.edges[id]
    if (e) return e.v1 === vertexId || e.v2 === vertexId
    const f = focus.faces[id]
    return !!f && f.vertices.includes(vertexId)
  })
}

// ─── Item Helpers ────────────────────────────────────────────────────────────

const SEP: ContextMenuItem = { label: '', action: () => {}, separator: true }

function statusText(text: string): void {
  useToolStore.getState().setStatusText(text)
}

function entityInfoItem(): ContextMenuItem {
  return { label: 'Entity Info', action: () => useUIStore.getState().openRightPanelTab('info') }
}

function eraseItem(label = 'Erase'): ContextMenuItem {
  return {
    label,
    action: () => {
      const s = useSceneStore.getState()
      if (s.selection.ids.length === 0) return
      s.removeEntitiesAction(s.selection.ids)
      s.clearSelection()
      s.pushToHistory('Erase')
    },
  }
}

function hideItem(): ContextMenuItem {
  return { label: 'Hide', action: () => hideSelection() }
}

function zoomSelectionItem(): ContextMenuItem {
  return {
    label: 'Zoom Selection',
    action: () => {
      const s = useSceneStore.getState()
      const bounds = getSelectionBounds(getFocusModel(s.model, s.editingPath), s.selection.ids)
      if (bounds) getViewportRenderer()?.cameraController.zoomSelection(bounds.min, bounds.max)
    },
  }
}

function makeGroupItems(): ContextMenuItem[] {
  return [
    {
      label: 'Make Group',
      shortcut: 'G',
      action: () => {
        const s = useSceneStore.getState()
        if (s.makeGroupAction()) s.pushToHistory('Make Group')
      },
    },
    {
      label: 'Make Component…',
      action: () => {
        void showPromptDialog({ title: 'Make Component', label: 'Component name', initial: 'Component', confirmLabel: 'Create' }).then(name => {
          if (!name || !name.trim()) return
          const s = useSceneStore.getState()
          if (s.makeComponentAction(name.trim())) s.pushToHistory('Make Component')
        })
      },
    },
  ]
}

// ─── Connectivity (Select > submenus) ────────────────────────────────────────

/** Edges bounding a face. */
function faceBoundingEdgeIds(model: SceneModel, faceId: string): string[] {
  const face = model.faces[faceId]
  if (!face) return []
  const ids: string[] = []
  for (let i = 0; i < face.vertices.length; i++) {
    const e = findEdge(model, face.vertices[i], face.vertices[(i + 1) % face.vertices.length])
    if (e) ids.push(e.id)
  }
  return ids
}

/** Faces sharing at least one vertex with the given face. */
function connectedFaceIds(model: SceneModel, faceId: string): string[] {
  const face = model.faces[faceId]
  if (!face) return []
  const verts = new Set(face.vertices)
  return Object.values(model.faces)
    .filter(f => f.vertices.some(v => verts.has(v)))
    .map(f => f.id)
}

/** Flood-fill all faces+edges connected (via shared vertices) to the seeds. */
function allConnectedIds(model: SceneModel, seedIds: string[]): string[] {
  const vertexEdges = new Map<string, string[]>()
  for (const e of Object.values(model.edges)) {
    ;(vertexEdges.get(e.v1) ?? vertexEdges.set(e.v1, []).get(e.v1)!).push(e.id)
    ;(vertexEdges.get(e.v2) ?? vertexEdges.set(e.v2, []).get(e.v2)!).push(e.id)
  }
  const vertexFaces = new Map<string, string[]>()
  for (const f of Object.values(model.faces)) {
    for (const v of f.vertices) {
      ;(vertexFaces.get(v) ?? vertexFaces.set(v, []).get(v)!).push(f.id)
    }
  }

  const seenVerts = new Set<string>()
  const faces = new Set<string>()
  const edges = new Set<string>()
  const queue: string[] = []
  const pushVert = (v: string) => {
    if (!seenVerts.has(v)) {
      seenVerts.add(v)
      queue.push(v)
    }
  }

  for (const id of seedIds) {
    if (model.faces[id]) {
      faces.add(id)
      model.faces[id].vertices.forEach(pushVert)
    } else if (model.edges[id]) {
      edges.add(id)
      pushVert(model.edges[id].v1)
      pushVert(model.edges[id].v2)
    } else if (model.vertices[id]) {
      pushVert(id)
    }
  }

  while (queue.length > 0) {
    const v = queue.pop()!
    for (const eid of vertexEdges.get(v) ?? []) {
      if (!edges.has(eid)) {
        edges.add(eid)
        pushVert(model.edges[eid].v1)
        pushVert(model.edges[eid].v2)
      }
    }
    for (const fid of vertexFaces.get(v) ?? []) {
      if (!faces.has(fid)) {
        faces.add(fid)
        model.faces[fid].vertices.forEach(pushVert)
      }
    }
  }

  return [...faces, ...edges].filter(id => isEntitySelectable(model, id))
}

function selectSubmenuForFace(faceId: string): ContextMenuItem {
  const setSel = (ids: string[]) => useSceneStore.getState().setSelection(ids)
  const focus = () => {
    const s = useSceneStore.getState()
    return getFocusModel(s.model, s.editingPath)
  }
  return {
    label: 'Select',
    action: () => {},
    submenu: [
      {
        label: 'Bounding Edges',
        action: () => setSel([faceId, ...faceBoundingEdgeIds(focus(), faceId)]),
      },
      {
        label: 'Connected Faces',
        action: () => setSel(connectedFaceIds(focus(), faceId)),
      },
      {
        label: 'All Connected',
        action: () => setSel(allConnectedIds(focus(), [faceId])),
      },
    ],
  }
}

// ─── Entity Actions ──────────────────────────────────────────────────────────

/** Flip an instance by mirroring about its bounds center on one axis. */
function flipInstanceAlong(instanceId: string, axis: 0 | 1 | 2, label: string): void {
  const s = useSceneStore.getState()
  const focus = getFocusModel(s.model, s.editingPath)
  const bounds = getInstanceBounds(focus, instanceId)
  if (!bounds) return
  const center: Vec3 = [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ]
  const scale: Vec3 = [axis === 0 ? -1 : 1, axis === 1 ? -1 : 1, axis === 2 ? -1 : 1]
  s.applyModel(withEditContext(s.model, s.editingPath, m =>
    scaleInstances(m, [instanceId], center, scale[0], scale[1], scale[2])))
  s.pushToHistory(`Flip Along ${label} Axis`)
}

/** Intersect the selected faces' planes with every other face (P3.2). */
function intersectSelectionWithModel(): void {
  const s = useSceneStore.getState()
  let count = 0
  const next = withEditContext(s.model, s.editingPath, m => {
    const faceIds = s.selection.ids.filter(id => !!m.faces[id])
    const r = intersectFacesWithModel(m, faceIds)
    count = r.segmentCount
    return r.model
  })
  if (count === 0) {
    statusText('Intersect Faces: no intersections found.')
    return
  }
  s.applyModel(next)
  s.pushToHistory('Intersect Faces')
  statusText(`Intersect Faces: ${count} intersection segment${count === 1 ? '' : 's'} added.`)
}

function reverseFacesItem(): ContextMenuItem {
  return {
    label: 'Reverse Faces',
    action: () => {
      const s = useSceneStore.getState()
      const m = getFocusModel(s.model, s.editingPath)
      const faceIds = s.selection.ids.filter(id => !!m.faces[id])
      if (faceIds.length === 0) return
      s.reverseFacesAction(faceIds)
      s.pushToHistory('Reverse Faces')
    },
  }
}

function solidToolItems(): ContextMenuItem[] {
  if (!getSolidToolPair()) return []
  return [
    SEP,
    {
      label: 'Solid Tools',
      action: () => {},
      submenu: (['union', 'subtract', 'trim', 'intersect'] as SolidOp[]).map(op => ({
        label: SOLID_OP_LABELS[op],
        action: () => void runSolidTool(op),
      })),
    },
  ]
}

// ─── Per-Kind Menus ──────────────────────────────────────────────────────────

function faceMenu(faceId: string): ContextMenuItem[] {
  return [
    entityInfoItem(),
    SEP,
    eraseItem(),
    hideItem(),
    SEP,
    selectSubmenuForFace(faceId),
    SEP,
    ...makeGroupItems(),
    SEP,
    {
      label: 'Intersect Faces',
      action: () => {},
      submenu: [{ label: 'With Model', action: intersectSelectionWithModel }],
    },
    reverseFacesItem(),
    SEP,
    zoomSelectionItem(),
  ]
}

function edgeMenu(edgeId: string): ContextMenuItem[] {
  const s = useSceneStore.getState()
  const focus = getFocusModel(s.model, s.editingPath)
  const edge = focus.edges[edgeId]
  const softened = !!edge && (edge.soft || edge.smooth)
  // NOTE: "Divide" is SKIPPED this pass (needs an interactive N-segment flow).
  return [
    entityInfoItem(),
    SEP,
    eraseItem(),
    hideItem(),
    SEP,
    {
      // P2.11 convention: soften and smooth toggle TOGETHER (panel/eraser
      // always set both; soft-only edges are reserved for circle/arc rims).
      label: 'Soften/Smooth',
      checked: softened,
      action: () => {
        const st = useSceneStore.getState()
        st.updateEdgesAction({ [edgeId]: { soft: !softened, smooth: !softened } })
        st.pushToHistory(softened ? 'Unsoften Edge' : 'Soften Edge')
      },
    },
    SEP,
    {
      label: 'Select',
      action: () => {},
      submenu: [
        {
          label: 'Connected',
          action: () => {
            const st = useSceneStore.getState()
            st.setSelection(allConnectedIds(getFocusModel(st.model, st.editingPath), [edgeId]))
          },
        },
      ],
    },
    SEP,
    zoomSelectionItem(),
  ]
}

function vertexMenu(): ContextMenuItem[] {
  return [entityInfoItem(), SEP, eraseItem(), SEP, zoomSelectionItem()]
}

function instanceMenu(instanceId: string): ContextMenuItem[] {
  const s = useSceneStore.getState()
  const focus = getFocusModel(s.model, s.editingPath)
  const inst = focus.componentInstances[instanceId]
  const isGroup = inst ? getInstanceDefinition(s.model, inst)?.isGroup !== false : true
  return [
    entityInfoItem(),
    SEP,
    eraseItem(),
    hideItem(),
    SEP,
    {
      label: isGroup ? 'Edit Group' : 'Edit Component',
      action: () => useSceneStore.getState().openEditContext(instanceId),
    },
    {
      label: 'Explode',
      action: () => {
        const st = useSceneStore.getState()
        if (st.explodeSelectedAction()) st.pushToHistory('Explode')
      },
    },
    {
      label: 'Make Component…',
      action: () => {
        void showPromptDialog({ title: 'Make Component', label: 'Component name', initial: 'Component', confirmLabel: 'Create' }).then(name => {
          if (!name || !name.trim()) return
          const st = useSceneStore.getState()
          if (st.makeComponentAction(name.trim())) st.pushToHistory('Make Component')
        })
      },
    },
    SEP,
    {
      label: 'Flip Along',
      action: () => {},
      submenu: [
        { label: "Red Axis (X)", action: () => flipInstanceAlong(instanceId, 0, 'Red') },
        { label: "Green Axis (Y)", action: () => flipInstanceAlong(instanceId, 1, 'Green') },
        { label: "Blue Axis (Z)", action: () => flipInstanceAlong(instanceId, 2, 'Blue') },
      ],
    },
    ...solidToolItems(),
    SEP,
    zoomSelectionItem(),
  ]
}

function multiSelectionMenu(): ContextMenuItem[] {
  const s = useSceneStore.getState()
  const focus = getFocusModel(s.model, s.editingPath)
  const hasInstance = s.selection.ids.some(id => !!focus.componentInstances[id])
  const hasFace = s.selection.ids.some(id => !!focus.faces[id])
  const items: ContextMenuItem[] = [
    entityInfoItem(),
    SEP,
    eraseItem(),
    hideItem(),
    SEP,
    ...makeGroupItems(),
  ]
  if (hasInstance) {
    items.push({
      label: 'Explode',
      action: () => {
        const st = useSceneStore.getState()
        if (st.explodeSelectedAction()) st.pushToHistory('Explode')
      },
    })
  }
  if (hasFace) {
    items.push(SEP, {
      label: 'Intersect Faces',
      action: () => {},
      submenu: [{ label: 'With Model', action: intersectSelectionWithModel }],
    }, reverseFacesItem())
  }
  items.push(...solidToolItems())
  items.push(SEP, zoomSelectionItem())
  return items
}

function sectionPlaneMenu(spId: string): ContextMenuItem[] {
  const s = useSceneStore.getState()
  const sp = s.model.sectionPlanes?.[spId]
  if (!sp) return emptySpaceMenu()
  return [
    entityInfoItem(),
    SEP,
    {
      label: sp.active ? 'Deactivate Cut' : 'Activate Cut',
      action: () => {
        const st = useSceneStore.getState()
        st.applyModel(toggleSectionPlaneActive(st.model, spId))
        st.pushToHistory(sp.active ? 'Deactivate Section Cut' : 'Activate Section Cut')
      },
    },
    {
      label: 'Reverse',
      action: () => {
        const st = useSceneStore.getState()
        st.applyModel(reverseSectionPlane(st.model, spId))
        st.pushToHistory('Reverse Section Plane')
      },
    },
    {
      label: sp.hidden ? 'Unhide' : 'Hide',
      action: () => {
        const st = useSceneStore.getState()
        st.applyModel(setSectionPlaneHidden(st.model, spId, !sp.hidden))
        st.pushToHistory(sp.hidden ? 'Unhide Section Plane' : 'Hide Section Plane')
      },
    },
    SEP,
    eraseItem(),
  ]
}

function annotationMenu(): ContextMenuItem[] {
  return [entityInfoItem(), SEP, eraseItem()]
}

function guideMenu(guideId: string): ContextMenuItem[] {
  return [
    {
      label: 'Erase',
      action: () => {
        const st = useSceneStore.getState()
        st.removeEntitiesAction([guideId])
        st.pushToHistory('Erase')
      },
    },
  ]
}

function emptySpaceMenu(): ContextMenuItem[] {
  const store = useSceneStore.getState()
  const hasSelection = store.selection.ids.length > 0
  const items: ContextMenuItem[] = [
    {
      label: 'Select All',
      shortcut: 'Ctrl+A',
      action: () => {
        const s = useSceneStore.getState()
        s.setSelection(collectSelectableIds(getFocusModel(s.model, s.editingPath)))
      },
    },
    {
      label: 'Deselect All',
      action: () => useSceneStore.getState().clearSelection(),
      disabled: !hasSelection,
    },
  ]

  if (hasClipboardContent()) {
    items.push(SEP)
    items.push({ label: 'Paste', shortcut: 'Ctrl+V', action: () => pasteClipboard({ inPlace: false }) })
    items.push({
      label: 'Paste In Place',
      shortcut: 'Ctrl+Shift+V',
      action: () => pasteClipboard({ inPlace: true }),
    })
  }

  // NOTE: "Hide Rest of Model" is SKIPPED this pass (TODO.md annotation).

  if (store.editingPath.length > 0) {
    const openDef = getPathInstances(store.model, store.editingPath).slice(-1)[0]
    const openIsGroup = openDef
      ? store.model.componentDefinitions[openDef.definitionId]?.isGroup !== false
      : true
    items.push(SEP)
    items.push({
      label: openIsGroup ? 'Close Group' : 'Close Component',
      shortcut: 'Esc',
      action: () => useSceneStore.getState().closeEditContext(),
    })
  }

  if (store.model.axes) {
    items.push(SEP)
    items.push({
      label: 'Reset Axes',
      action: () => {
        const s = useSceneStore.getState()
        s.applyModel(clearModelAxes(s.model))
        s.pushToHistory('Reset Axes')
      },
    })
  }

  items.push(SEP)
  items.push({
    label: 'Zoom Extents',
    shortcut: 'Shift+Z',
    action: () => getViewportRenderer()?.cameraController.zoomExtents(null),
  })

  return items
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

/** Build the context menu for a resolved hit (selection already synced). */
export function buildContextMenuItems(hit: ContextHit): ContextMenuItem[] {
  const store = useSceneStore.getState()

  switch (hit.kind) {
    case 'guide':
      return guideMenu(hit.id!)
    case 'annotation':
      return annotationMenu()
    case 'sectionplane':
      return sectionPlaneMenu(hit.id!)
    case 'empty':
      return emptySpaceMenu()
    default:
      break
  }

  // Entity hit: a multi-entity selection gets the selection menu; a single
  // selected entity gets its kind-specific menu.
  if (store.selection.ids.length > 1) return multiSelectionMenu()

  switch (hit.kind) {
    case 'face':
      return faceMenu(hit.id!)
    case 'edge':
      return edgeMenu(hit.id!)
    case 'vertex':
      return vertexMenu()
    case 'instance':
      return instanceMenu(hit.id!)
    default:
      return emptySpaceMenu()
  }
}
