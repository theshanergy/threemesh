import 'fake-indexeddb/auto'

// Model and store tests run without a DOM. Give each isolated test file its
// own storage and event targets, without touching Node's on-disk Web Storage.
const items = new Map<string, string>()
const localStorage: Storage = {
  get length() { return items.size },
  key: index => [...items.keys()][index] ?? null,
  getItem: key => items.get(key) ?? null,
  setItem: (key, value) => { items.set(key, String(value)) },
  removeItem: key => { items.delete(key) },
  clear: () => items.clear(),
}

Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true })
Object.assign(globalThis, {
  document: new EventTarget(),
  window: Object.assign(new EventTarget(), { localStorage, indexedDB }),
})
