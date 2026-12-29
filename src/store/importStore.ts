import { create } from 'zustand'

interface PendingImport {
  name: string
  fraction: number | null
  controller: AbortController
}

export const useImportStore = create<{ pending: PendingImport | null }>(() => ({ pending: null }))

/** One foreground import at a time. Do not let a slow read from an earlier
 * picker replace, complete or cancel a later request. */
export function startImport(name: string) {
  useImportStore.getState().pending?.controller.abort()
  const controller = new AbortController()
  const current = () => useImportStore.getState().pending?.controller === controller
  useImportStore.setState({ pending: { name, controller, fraction: null } })
  return {
    signal: controller.signal,
    update(fraction: number) {
      if (current()) useImportStore.setState({ pending: { name, controller, fraction } })
    },
    finish() {
      if (current()) useImportStore.setState({ pending: null })
    },
  }
}
