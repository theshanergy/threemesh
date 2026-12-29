/**
 * One debounced, validated IndexedDB autosave for the current document.
 * sceneStore supplies immutable committed roots. UI-only changes can update
 * the small file record without copying or serializing geometry again.
 */
import type { PersistStorage, StorageValue } from 'zustand/middleware'
import type { SceneModel } from '@/types'
import { assertWritableModel, validateStoredModel } from '@/core/fileFormat'
import { genId } from '@/utils/id'
import { AUTOSAVE_MESSAGES, useUIStore } from '@/store/uiStore'
import { showToast } from '@/store/dialogStore'

export interface ScenePersistedState {
	model: SceneModel
}

type SceneValue = StorageValue<ScenePersistedState>
interface FileState {
	fileName: string
	hasUnsavedChanges: boolean
}

const DB_NAME = 'threemesh'
const DB_VERSION = 1
const OBJECT_STORE = 'persist'
const WRITE_DEBOUNCE_MS = 500
const fileKey = (key: string) => key + ':file'

let storedSceneFound = false
let dbPromise: Promise<IDBDatabase> | null = null
let devWriteCount = 0

export function hasStoredScene(): boolean {
	return storedSceneFound
}

function openDatabase(): Promise<IDBDatabase> {
	if (dbPromise) return dbPromise
	const opening = new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION)
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(OBJECT_STORE)) {
				request.result.createObjectStore(OBJECT_STORE)
			}
		}
		request.onsuccess = () => {
			const db = request.result
			db.onversionchange = () => {
				db.close()
				if (dbPromise === opening) dbPromise = null
			}
			db.onclose = () => {
				if (dbPromise === opening) dbPromise = null
			}
			resolve(db)
		}
		request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
	})
	dbPromise = opening
	opening.catch(() => {
		if (dbPromise === opening) dbPromise = null
	})
	return opening
}

async function readScene(key: string): Promise<{ raw: unknown; file: unknown }> {
	const db = await openDatabase()
	return new Promise((resolve, reject) => {
		const tx = db.transaction(OBJECT_STORE, 'readonly')
		const store = tx.objectStore(OBJECT_STORE)
		const raw = store.get(key)
		const file = store.get(fileKey(key))
		tx.oncomplete = () => resolve({ raw: raw.result, file: file.result })
		tx.onabort = () => reject(tx.error ?? new Error('IndexedDB read failed'))
	})
}

async function updateStorage(key: string, update: (store: IDBObjectStore, revision: unknown) => void): Promise<void> {
	const db = await openDatabase()
	return new Promise((resolve, reject) => {
		const tx = db.transaction(OBJECT_STORE, 'readwrite')
		tx.oncomplete = () => resolve()
		tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'))
		const store = tx.objectStore(OBJECT_STORE)
		const current = store.get(fileKey(key))
		current.onsuccess = () => {
			try {
				update(store, current.result?.revision)
			} catch (error) {
				tx.abort()
				reject(error)
			}
		}
	})
}

// All tabs share one slot. Compare the last observed revision and write the
// new one in a single transaction so a stale tab cannot displace newer work.
class AutosaveConflict extends Error {}
let storedRevision: string | undefined

interface SaveTarget {
	key: string
	revision: string
}
interface PendingWrite extends SaveTarget {
	value?: SceneValue
}

async function writeScene(target: PendingWrite, file: FileState): Promise<void> {
	const { key, revision, value } = target
	const expected = storedRevision
	let serialized: string | undefined
	if (value) {
		// A broken edit must never displace the last good model or its filename.
		assertWritableModel(value.state.model)
		serialized = JSON.stringify({ ...value, revision })
	} else if (revision !== expected) {
		// A metadata-only update for a geometry write that failed.
		return
	}
	await updateStorage(key, (store, current) => {
		if (current !== expected) throw new AutosaveConflict('The stored scene changed in another tab.')
		if (serialized !== undefined) store.put(serialized, key)
		store.put({ ...file, revision }, fileKey(key))
	})
	storedRevision = revision
	if (value) devWriteCount++
}

let active: PendingWrite | null = null
let pending: PendingWrite | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let writeChain: Promise<void> = Promise.resolve()
let paused = false
let cancelRead: (() => void) | null = null

function reportFailure(reason: unknown): void {
	console.warn('[autosave] could not save or restore the model:', reason)
	const issue = reason instanceof AutosaveConflict ? 'conflict' : paused ? 'restore' : 'write'
	if (issue === 'conflict') paused = true
	const ui = useUIStore.getState()
	if (ui.autosaveIssue !== issue) showToast(AUTOSAVE_MESSAGES[issue], 'error')
	ui.setAutosaveIssue(issue)
}

// If storage is unreadable we cannot tell whether it holds recoverable work.
// Leave it intact until a successful restore, even if the editor stays open.
export function pauseSceneAutosave(reason: unknown): void {
	paused = true
	reportFailure(reason)
}

export function continueWithoutAutosave(): void {
	cancelRead?.()
}

function schedule(write: PendingWrite): void {
	pending = write
	if (debounceTimer !== null) clearTimeout(debounceTimer)
	debounceTimer = setTimeout(flushSceneAutosave, WRITE_DEBOUNCE_MS)
}

export function flushSceneAutosave(): Promise<void> {
	if (debounceTimer !== null) clearTimeout(debounceTimer)
	debounceTimer = null
	if (!pending) return writeChain
	const write = pending
	pending = null
	if (active === write && write.value) active = { key: write.key, revision: write.revision }
	const { fileName, hasUnsavedChanges } = useUIStore.getState()
	writeChain = writeChain.then(async () => {
		if (paused) return
		await writeScene(write, { fileName, hasUnsavedChanges })
		if (write.value && !paused) useUIStore.getState().setAutosaveIssue(null)
	}).catch(reportFailure)
	return writeChain
}

useUIStore.subscribe((ui, previous) => {
	// A pending geometry write reads the latest metadata at flush time.
	if (paused || !active || pending?.value) return
	if (ui.fileName !== previous.fileName || ui.hasUnsavedChanges !== previous.hasUnsavedChanges) {
		schedule(active)
	}
})

if (typeof window !== 'undefined') {
	if (import.meta.env.DEV) {
		Object.defineProperty(window, '__autosaveWriteCount', { get: () => devWriteCount, configurable: true })
	}
	window.addEventListener('beforeunload', flushSceneAutosave)
	window.addEventListener('pagehide', flushSceneAutosave)
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') void flushSceneAutosave()
	})
}

function readLegacy(key: string): string | null {
	try {
		return localStorage.getItem(key)
	} catch {
		return null
	}
}

function legacyFileState(model: SceneModel): FileState {
	// Old autosaves did not record whether a portable copy had been saved.
	const hasContent = !!model.axes || !!model.units || model.scenes.length > 0 ||
		Object.keys(model.layers).length > 1 || Object.values(model.materials).some(m => m.textureUrl) ||
		[model.vertices, model.edges, model.faces, model.componentDefinitions, model.componentInstances,
			model.guides, model.sectionPlanes, model.annotations].some(dict => Object.keys(dict).length > 0)
	return { fileName: 'Untitled', hasUnsavedChanges: hasContent }
}

function restoreFileState(model: SceneModel, revision: unknown, file: unknown): FileState {
	if (typeof revision === 'string' && file && typeof file === 'object' &&
		'revision' in file && file.revision === revision &&
		'fileName' in file && typeof file.fileName === 'string' &&
		'hasUnsavedChanges' in file && typeof file.hasUnsavedChanges === 'boolean') {
		return { fileName: file.fileName, hasUnsavedChanges: file.hasUnsavedChanges }
	}
	return legacyFileState(model)
}

export const sceneStorage: PersistStorage<ScenePersistedState> = {
	async getItem(key) {
		storedSceneFound = false
		storedRevision = undefined
		active = null
		paused = true
		try {
			// Some profiles can leave an IDB open blocked indefinitely. The
			// user can continue in memory without letting a late result replace
			// their work or writing over the unread autosave.
			const skipped = new Promise<never>((_, reject) => {
				cancelRead = () => reject(new Error('Local restore was skipped. Autosave is paused until reload.'))
			})
			const { raw, file } = await Promise.race([readScene(key), skipped])
			const legacy = raw === undefined ? readLegacy(key) : null
			if (raw === undefined && legacy === null) {
				paused = false
				useUIStore.getState().setAutosaveIssue(null)
				return null
			}
			const text = legacy ?? raw
			if (typeof text !== 'string') throw new Error('Invalid stored scene')
			const parsed = JSON.parse(text) as { state?: { model?: unknown }; version?: unknown; revision?: unknown }
			if (legacy === null && parsed.version !== undefined && parsed.version !== 0 && parsed.version !== 1) {
				throw new Error('Unsupported autosave version')
			}
			const rawModel = parsed?.state?.model
			if (!rawModel || typeof rawModel !== 'object' ||
				!('vertices' in rawModel || 'edges' in rawModel || 'faces' in rawModel)) {
				throw new Error('The autosave contains no model geometry.')
			}
			const model = validateStoredModel(rawModel)
			const value = { state: { model }, version: 1 }
			const restored = restoreFileState(model, parsed.revision, file)
			const ui = useUIStore.getState()
			ui.setFileName(restored.fileName)
			if (restored.hasUnsavedChanges) ui.markUnsaved()
			else ui.markSaved()
			ui.setAutosaveIssue(null)
			storedSceneFound = true
			paused = false
			if (file && typeof file === 'object' && 'revision' in file && typeof file.revision === 'string') {
				storedRevision = file.revision
			}
			if (legacy !== null) {
				const target = { key, revision: genId() }
				active = target
				writeChain = writeChain.then(async () => {
					await writeScene({ ...target, value }, restored)
					// Only remove the exact payload whose transaction committed.
					if (readLegacy(key) === legacy) localStorage.removeItem(key)
				}).catch(reportFailure)
			} else if (typeof parsed.revision === 'string' && parsed.revision === storedRevision) {
				active = { key, revision: parsed.revision }
			} else {
				// A pre-revision IDB record needs a one-time upgrade if a Save
				// changes file metadata before the first geometry edit.
				active = { key, revision: genId(), value }
			}
			return value
		} catch (error) {
			pauseSceneAutosave(error)
			return null
		} finally {
			cancelRead = null
		}
	},

	setItem(key, value) {
		if (paused) return
		active = { key, revision: genId() }
		schedule({ ...active, value })
	},

	removeItem(key) {
		active = null
		pending = null
		if (debounceTimer !== null) clearTimeout(debounceTimer)
		debounceTimer = null
		writeChain = writeChain.then(async () => {
			await updateStorage(key, store => {
				store.delete(key)
				store.delete(fileKey(key))
			})
			storedRevision = undefined
		}).catch(reportFailure)
		return writeChain
	},
}
