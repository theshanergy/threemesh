import { create } from 'zustand'
import type { ToolId } from '@/types'

export interface ToolState {
  activeTool: ToolId
  previousTool: ToolId
  cursorType: string
  statusText: string
  measurementText: string
  measurementEditable: boolean
  inferenceText: string

  setActiveTool(id: ToolId): void
  setPreviousTool(id: ToolId): void
  setCursor(cursor: string): void
  setStatusText(text: string): void
  setMeasurement(text: string, editable?: boolean): void
  setInferenceText(text: string): void

  // Tool-specific temporary state (keyed by tool id)
  toolData: Record<string, unknown>
  setToolData(toolId: ToolId, data: unknown): void
  getToolData<T>(toolId: ToolId): T | undefined
  clearToolData(toolId: ToolId): void
}

export const useToolStore = create<ToolState>((set, get) => ({
  activeTool: 'select',
  previousTool: 'select',
  cursorType: 'default',
  statusText: 'Select objects with the Select tool.',
  measurementText: '',
  measurementEditable: false,
  inferenceText: '',
  toolData: {},

  setActiveTool(id) {
    const state = get()
    set({ previousTool: state.activeTool, activeTool: id, toolData: {} })
  },

  setPreviousTool(id) {
    set({ previousTool: id })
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

  setInferenceText(text) {
    set({ inferenceText: text })
  },

  setToolData(toolId, data) {
    set(state => ({ toolData: { ...state.toolData, [toolId]: data } }))
  },

  getToolData<T>(toolId: ToolId): T | undefined {
    return get().toolData[toolId] as T | undefined
  },

  clearToolData(toolId) {
    set(state => {
      const { [toolId]: _, ...rest } = state.toolData
      return { toolData: rest }
    })
  },
}))
