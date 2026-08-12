# ThreeMesh

ThreeMesh is a local-first 3D modeler that runs entirely in the browser. It combines direct face-and-edge editing, inference snapping, components, solid operations, annotations, scenes, and common 3D interchange formats in a desktop-style web interface.

There is no application server, account system, or cloud storage. Models autosave to IndexedDB in the current browser profile and leave the device only when you explicitly export or share a file.

> [!NOTE]
> ThreeMesh is an independent project. It is under active development and is not a replacement for validated CAD software in safety-critical, manufacturing, or engineering workflows.

## Highlights

- Draw lines, freehand paths, rectangles, rotated rectangles, circles, polygons, arcs, and pie shapes.
- Create and edit geometry with Push/Pull, Follow Me, Offset, Move, Rotate, Scale, Eraser, and Paint Bucket tools.
- Snap to endpoints, midpoints, edges, faces, axes, guides, intersections, and inferred directions.
- Organize models with groups, reusable components, nested editing contexts, tags, scenes, and an outliner.
- Combine solid component instances with union, subtract, trim, and intersect operations.
- Add dimensions, text labels, 3D text, guides, custom axes, and section planes.
- Switch among perspective, orthographic, standard, wireframe, hidden-line, monochrome, X-ray, and color-by-tag views.
- Work in metric or imperial units with typed measurements and an on-canvas value control box.
- Autosave locally, maintain undo/redo history, and warn before discarding unsaved work.
- Import STL, OBJ, FBX, self-contained glTF/GLB, and SVG files.
- Export the native ThreeMesh format, STL, OBJ, GLB, PNG, and SVG.

## Requirements

- Node.js 22.12 or newer for local development; Node.js 24 LTS is recommended.
- A current desktop browser with WebGL 2 and IndexedDB support.
- npm, using the included lockfile for reproducible installs.

The interface has touch-aware camera controls, but it is currently designed primarily for a keyboard-and-mouse desktop workflow.

## Quick start

```sh
git clone https://github.com/theshanergy/threemesh.git
cd threemesh
npm ci
npm run dev
```

Vite prints the local development URL after startup. No environment variables or external services are required.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Vite development server with hot reload. |
| `npm run type-check` | Validate the TypeScript project without emitting files. |
| `npm run build` | Type-check and create a production build in `dist/`. |
| `npm run preview` | Serve the production build locally for a final check. |

## Using the modeler

Choose tools from the left toolbar or the Draw and Tools menus. Most drawing and transform tools accept an exact value: start the operation, type a measurement, and press Enter. The status bar shows the current prompt and value.

Common shortcuts:

| Shortcut | Action |
| --- | --- |
| Space | Select |
| L / R / C / A | Line / Rectangle / Circle / 2 Point Arc |
| P / F | Push/Pull / Offset |
| M / Q / S | Move / Rotate / Scale |
| B / E | Paint Bucket / Eraser |
| T | Tape Measure |
| O / H | Orbit / Pan |
| Middle-drag | Orbit |
| Shift + middle-drag | Pan |
| X / Y / Z | Lock the red / green / blue axis |
| Ctrl+Z / Ctrl+Shift+Z | Undo / Redo |
| Ctrl+S | Download the native model file |
| Shift+Z | Zoom extents |
| K | Toggle perspective / orthographic |

Open **Window → Keyboard Shortcuts** in the application for the complete, always-current list.

### Local persistence

The current model is debounced and autosaved to an IndexedDB database named `threemesh`. This data is scoped to the browser profile and site origin:

- Clearing site data, using a private browsing session, or changing domains can remove or isolate the autosave.
- Autosave is not cloud backup. Use **File → Save** to download a portable `.threemesh.json` file regularly.
- Textures are downscaled and embedded in the model; there are no external texture links in native files.

### File compatibility

| Direction | Format | Notes |
| --- | --- | --- |
| Open/save | `.threemesh.json`, `.json` | Versioned JSON envelope with validation and legacy bare-model support. |
| Import | `.stl`, `.obj`, `.fbx` | Imported triangle geometry becomes a component instance. Materials are not preserved. |
| Import | `.glb`, `.gltf` | GLB is recommended. JSON glTF must embed buffers and images as data URLs; external requests are blocked. |
| Import | `.svg` | Filled paths and visible strokes become editable geometry on the ground plane. |
| Export | `.stl`, `.obj` | Geometry export; OBJ does not include an MTL file or textures. |
| Export | `.glb` | Binary glTF with supported material colors and embedded textures. |
| Export | `.png` | Snapshot of the current WebGL viewport. |
| Export | `.svg` | Vector snapshot of visible model geometry; editor helpers and textures are omitted. |

For browser stability, native files are limited to 50 MB, foreign model imports to 100 MB and 50,000 triangles, and source texture images to 20 MB before they are resized.

## Architecture

The application is a static React and TypeScript single-page app:

- `src/core/` contains the immutable geometry model, topology operations, import/export, components, annotations, and file validation.
- `src/tools/` contains interactive drawing, transform, measurement, and camera tools managed by `ToolManager`.
- `src/renderer/` synchronizes model state to Three.js and handles cameras, picking, annotations, and inference graphics.
- `src/store/` contains Zustand scene, tool, dialog, persistence, and UI stores.
- `src/components/` contains the menus, viewport shell, dialogs, toolbars, and inspector panels.
- `src/types/` defines the shared scene and UI types.

Geometry state is kept separate from Three.js render objects. Tools update the model, the scene store records undo history, and the renderer incrementally synchronizes the resulting state.

## Deployment

`npm run build` produces a static site in `dist/`. Any static host works if it serves `index.html` as the fallback for unknown routes.

The included `netlify.toml` configures the build, SPA fallback, long-lived caching for hashed assets, Node.js 24, and security headers. For another host, reproduce the fallback and headers there.

## Contributing

Bug reports and focused pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes. Pull requests are checked with a clean install, TypeScript validation, and a production build.

## License

ThreeMesh is released under the [MIT License](LICENSE). The bundled Helvetiker font and runtime dependencies retain their own licenses.
