import React from 'react'
import ReactDOM from 'react-dom/client'
import { App } from './App'
import './index.css'

// Dev-only: expose the stores for console debugging / live verification.
// Dynamic import() of store modules from the console can create duplicate
// module instances — these are the app's real singletons.
if (import.meta.env.DEV) {
	Promise.all([
		import('./store/sceneStore'),
		import('./store/uiStore'),
		import('./store/toolStore'),
		import('./utils/globals'),
		import('./core/fileIO'),
		import('./core/scenes'),
		import('./core/fileFormat'),
		import('./store/dialogStore'),
		import('./core/OutlinerOps'),
		import('./core/SpatialIndex'),
		import('./core/InferenceEngine'),
		import('./core/CommitGeometry'),
		import('./core/GeometryModel'),
		import('./core/SoftenEdges'),
	]).then(([s, u, t, g, f, sc, ff, d, oo, si, ie, cg, gm, se]) => {
		Object.assign(globalThis, {
			__useSceneStore: s.useSceneStore,
			__useUIStore: u.useUIStore,
			__useToolStore: t.useToolStore,
			__getViewportRenderer: g.getViewportRenderer,
			__fileIO: f,
			__scenes: sc,
			__fileFormat: ff,
			__dialog: d,
			__outlinerOps: oo,
			// P4.2: setSpatialIndexingEnabled(false) forces the legacy full
			// scans — verification escape hatch. The engine/commit/geometry
			// modules are the app's real instances (same caches/flags).
			__spatialIndex: si,
			__inference: ie,
			__commitGeometry: cg,
			__geometryModel: gm,
			__softenEdges: se,
		})
	})
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
