/**
 * persistStorage — IndexedDB-backed zustand persist storage for the scene
 * model, with debounced writes and autosave-integrity guards.
 *
 * Why not the default localStorage storage:
 *  - localStorage writes are synchronous on the main thread and used to fire
 *    on EVERY store write, including per-mousemove preview writes during
 *    drags (SnapshotBasedTool.previewFromSnapshot → applyModel).
 *  - localStorage caps out around 5MB — too small for real models.
 *
 * Design:
 *  - Implements zustand's object-form `PersistStorage<ScenePersistedState>`
 *    (not `createJSONStorage`) so the model can be validated as a plain
 *    object without an extra JSON parse per write.
 *  - `setItem` only records the latest value and (re)arms a 500ms trailing
 *    debounce; the actual IDB write happens off the hot path. A best-effort
 *    flush runs on beforeunload / visibilitychange(hidden) so the trailing
 *    window isn't lost. The MenuBar unsaved-changes beforeunload guard
 *    (P1.3) runs independently — its preventDefault does not stop this
 *    listener.
 *  - Autosave integrity: every write is gated through validateStoredModel
 *    (fileFormat's full referential + finiteness validation), so a
 *    NaN-poisoned or structurally broken model is never persisted — the last
 *    good save stays in place.
 *  - Failures (quota, IDB errors, validation) console.warn and raise
 *    uiStore.autosaveFailed, surfaced in the header next to the filename.
 *  - On first load, a legacy localStorage 'threemesh-scene' payload (old
 *    shape with the full history array) is imported: model validated,
 *    written through to IDB, localStorage key deleted.
 */

import type { PersistStorage, StorageValue } from 'zustand/middleware'
import type { SceneModel } from '@/types'
import { validateStoredModel } from '@/core/fileFormat'
import { useUIStore } from '@/store/uiStore'

export interface ScenePersistedState {
	model: SceneModel
}

// True when a stored scene payload was found on boot (IDB or the legacy
// localStorage migration). The Welcome screen (P3.10) shows only on a truly
// fresh profile — i.e. when this stays false after hydration.
let storedSceneFound = false

export function hasStoredScene(): boolean {
	return storedSceneFound
}

// ─── IndexedDB plumbing ──────────────────────────────────────────────────────

const DB_NAME = 'threemesh'
const DB_VERSION = 1
const OBJECT_STORE = 'persist'
const WRITE_DEBOUNCE_MS = 500

let dbPromise: Promise<IDBDatabase> | null = null

function openDatabase(): Promise<IDBDatabase> {
	if (!dbPromise) {
		dbPromise = new Promise((resolve, reject) => {
			const request = indexedDB.open(DB_NAME, DB_VERSION)
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains(OBJECT_STORE)) {
					request.result.createObjectStore(OBJECT_STORE)
				}
			}
			request.onsuccess = () => resolve(request.result)
			request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
		})
		// Allow a later retry if the open itself failed (e.g. private mode).
		dbPromise.catch(() => {
			dbPromise = null
		})
	}
	return dbPromise
}

async function idbGet(key: string): Promise<string | null> {
	const db = await openDatabase()
	return new Promise((resolve, reject) => {
		const request = db.transaction(OBJECT_STORE, 'readonly').objectStore(OBJECT_STORE).get(key)
		request.onsuccess = () => resolve(typeof request.result === 'string' ? request.result : null)
		request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'))
	})
}

async function idbSet(key: string, value: string): Promise<void> {
	const db = await openDatabase()
	return new Promise((resolve, reject) => {
		const tx = db.transaction(OBJECT_STORE, 'readwrite')
		tx.objectStore(OBJECT_STORE).put(value, key)
		tx.oncomplete = () => {
			devWriteCount++
			resolve()
		}
		tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
		tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted (quota exceeded?)'))
	})
}

async function idbRemove(key: string): Promise<void> {
	const db = await openDatabase()
	return new Promise((resolve, reject) => {
		const tx = db.transaction(OBJECT_STORE, 'readwrite')
		tx.objectStore(OBJECT_STORE).delete(key)
		tx.oncomplete = () => resolve()
		tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete failed'))
	})
}

// Dev-only write counter so debounce behavior can be verified from the console.
let devWriteCount = 0
if (typeof window !== 'undefined' && import.meta.env?.DEV) {
	Object.defineProperty(window, '__autosaveWriteCount', { get: () => devWriteCount, configurable: true })
}

// ─── Debounced write pipeline ────────────────────────────────────────────────

let pending: { key: string; value: StorageValue<ScenePersistedState> } | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
// Serializes IDB writes so a slow write can't be overtaken by a newer one.
let writeChain: Promise<void> = Promise.resolve()

function reportAutosaveFailure(reason: unknown): void {
	console.warn('[autosave] failed to persist model:', reason)
	useUIStore.getState().setAutosaveFailed(true)
}

function flushPendingWrite(): void {
	if (debounceTimer !== null) {
		clearTimeout(debounceTimer)
		debounceTimer = null
	}
	if (!pending) return
	const { key, value } = pending
	pending = null

	// Integrity gate: never persist a NaN-poisoned or structurally broken
	// model. The last good save stays in place instead.
	try {
		validateStoredModel(value.state.model)
	} catch (e) {
		console.warn('[autosave] skipped write: model failed validation, keeping last good save.', e)
		useUIStore.getState().setAutosaveFailed(true)
		return
	}

	let serialized: string
	try {
		serialized = JSON.stringify(value)
	} catch (e) {
		reportAutosaveFailure(e)
		return
	}

	writeChain = writeChain
		.then(() => idbSet(key, serialized))
		.then(() => {
			// Self-heal the header indicator once a write succeeds again.
			if (useUIStore.getState().autosaveFailed) useUIStore.getState().setAutosaveFailed(false)
		})
		.catch(reportAutosaveFailure)
}

if (typeof window !== 'undefined') {
	// Best-effort flush of the trailing debounce window. The IDB transaction
	// kicked off here is normally allowed to complete by the browser even as
	// the page unloads.
	window.addEventListener('beforeunload', flushPendingWrite)
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') flushPendingWrite()
	})
}

// ─── Legacy localStorage migration ───────────────────────────────────────────

/**
 * Import the pre-P1.4 localStorage payload (zustand persist envelope with
 * model + full history array), keep only the validated model, write it
 * through to IDB, and delete the localStorage key.
 */
function migrateLegacyLocalStorage(name: string): StorageValue<ScenePersistedState> | null {
	let raw: string | null = null
	try {
		raw = localStorage.getItem(name)
	} catch {
		return null
	}
	if (raw === null) return null
	try {
		const parsed = JSON.parse(raw) as { state?: { model?: unknown } }
		const model = validateStoredModel(parsed?.state?.model)
		const value: StorageValue<ScenePersistedState> = { state: { model }, version: 1 }
		writeChain = writeChain
			.then(() => idbSet(name, JSON.stringify(value)))
			.then(() => console.info('[autosave] migrated legacy localStorage scene into IndexedDB.'))
			.catch((e) => console.warn('[autosave] legacy scene import failed to write IndexedDB:', e))
		localStorage.removeItem(name)
		return value
	} catch (e) {
		console.warn('[autosave] legacy localStorage scene is invalid — discarding it.', e)
		try {
			localStorage.removeItem(name)
		} catch {
			/* ignore */
		}
		return null
	}
}

// ─── The storage adapter ─────────────────────────────────────────────────────

export const sceneStorage: PersistStorage<ScenePersistedState> = {
	async getItem(name) {
		let raw: string | null
		try {
			raw = await idbGet(name)
		} catch (e) {
			console.warn('[autosave] IndexedDB read failed — booting with an empty model.', e)
			return null
		}
		if (raw === null) {
			const migrated = migrateLegacyLocalStorage(name)
			if (migrated) storedSceneFound = true
			return migrated
		}
		try {
			const parsed = JSON.parse(raw) as { state?: { model?: unknown }; version?: unknown }
			// Never crash on boot: a corrupt/garbage payload falls back to the
			// empty model via the catch below.
			const model = validateStoredModel(parsed?.state?.model)
			storedSceneFound = true
			return { state: { model }, version: typeof parsed.version === 'number' ? parsed.version : 1 }
		} catch (e) {
			console.warn('[autosave] stored scene failed validation — booting with an empty model.', e)
			return null
		}
	},

	setItem(name, value) {
		// Hot path: just record the latest value and (re)arm the trailing timer.
		// value.state.model is immutable (every store action builds a new model
		// object), so holding the reference until the flush is safe.
		pending = { key: name, value }
		if (debounceTimer !== null) clearTimeout(debounceTimer)
		debounceTimer = setTimeout(flushPendingWrite, WRITE_DEBOUNCE_MS)
	},

	async removeItem(name) {
		pending = null
		if (debounceTimer !== null) {
			clearTimeout(debounceTimer)
			debounceTimer = null
		}
		await idbRemove(name).catch((e) => console.warn('[autosave] IndexedDB delete failed:', e))
	},
}
