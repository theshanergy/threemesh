import { create } from 'zustand'
import type { ToolId } from '@/types'

export interface ToolState {
  activeTool: ToolId
  cursorType: string
  statusText: string
  measurementText: string
  /** True only while the active tool can accept typed VCB input. */
  measurementEditable: boolean
  /** Live VCB typing buffer. Non-empty = user is typing a measurement. */
  measurementBuffer: string
  /** Bumped to trigger a brief "invalid input" flash on the VCB field. */
  measurementFlash: number

  setActiveTool(id: ToolId): void
  setCursor(cursor: string): void
  setStatusText(text: string): void
  setMeasurement(text: string, editable?: boolean): void
  setMeasurementBuffer(text: string): void
  flashMeasurement(): void
}

export const useToolStore = create<ToolState>((set, get) => ({
  activeTool: 'select',
  cursorType: 'default',
  statusText: 'Select objects with the Select tool.',
  measurementText: '',
  measurementEditable: false,
  measurementBuffer: '',
  measurementFlash: 0,

  setActiveTool(id) {
    set({ activeTool: id, measurementBuffer: '' })
  },

  setCursor(cursor) {
    set({ cursorType: cursor })
  },

  setStatusText(text) {
    set({ statusText: text })
  },

  setMeasurement(text, editable = false) {
    const state = get()
    if (state.measurementText === text && state.measurementEditable === editable) return
    set({ measurementText: text, measurementEditable: editable })
  },

  setMeasurementBuffer(text) {
    set({ measurementBuffer: text })
  },

  flashMeasurement() {
    set(state => ({ measurementFlash: state.measurementFlash + 1 }))
  },
}))
