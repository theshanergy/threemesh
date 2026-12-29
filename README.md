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

- Node.js 22.12 or newer for local development. The hosting configuration uses Node.js 24.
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
| `npm run type-check` | Validate the application, tests and typed benchmarks. |
| `npm test` | Run the isolated Vitest regression suite. |
| `npm run test:browser` | Build and exercise the production UI in a temporary Chrome profile. |
| `npm run bench` | Time model edits, import/export, snapping and rendering work in Node. |
| `npm run profile` | Capture a CPU profile of those same operations in `.profiles/`. |
| `npm run bench:assets -- /path/to/file.glb` | Measure local assets in Chrome, optionally against Blender references. |
| `npm run build` | Type-check and create a production build in `dist/`. |
| `npm run preview` | Serve the production build locally for a final check. |

The browser commands use `/usr/bin/google-chrome` by default. Set `CHROME_PATH` for another local Chromium executable. Set `HARDWARE_GL=1` to request hardware OpenGL on Linux or `SOFTWARE_GL=1` for a software-rendered test. See the [architecture review and benchmark guide](docs/architecture-review.md) for results, tradeoffs and the [user testing checklist](docs/architecture-review.md#user-testing-checklist).

## Using the modeler

Choose tools from the left toolbar or the Draw and Tools menus. Start an operation, type a measurement and press Enter. Many tools also accept a correction immediately after the edit. For a Ctrl+Move or Ctrl+Rotate copy, enter `3x` to repeat or `3/` to divide the span. The status bar shows the current prompt and value.

Common shortcuts include the following keys.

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

ThreeMesh autosaves the last committed model to IndexedDB in the current browser profile and site origin. The database is named `threemesh`. Finish a drag or save a material edit in its panel before downloading the model.

- Clearing site data, using a private browsing session, or changing domains can remove or isolate the autosave.
- Use **File → Save** to download a portable `.threemesh.json` backup regularly. Confirm the download completed before clearing site data or closing a large project.
- Each origin has one shared autosave slot. A stale tab pauses autosave if another tab has committed a newer revision. Download your changes from the paused tab before reloading it.
- Texture images are resized and embedded. Native files cannot load external textures.

### File compatibility

| Direction | Format | Notes |
| --- | --- | --- |
| Open/save | `.threemesh.json`, `.json` | Versioned JSON envelope with validation and legacy bare-model support. |
| Import | `.stl`, `.obj` | Raw coordinates are interpreted as inches. OBJ sidecars are ignored. |
| Import | `.fbx` | Uses the declared centimeter scale per source unit. Supports material colors where available. External textures are ignored. |
| Import | `.glb`, `.gltf` | Supports self-contained glTF 2.0, including Draco and meshopt compression, meter conversion, base colors and embedded base-color textures with triangle UVs. External resources are blocked. |
| Import | `.svg` | Filled paths and visible strokes become editable geometry on the ground plane. |
| Export | `.stl`, `.obj` | Coordinates use inches. OBJ contains geometry only, with no MTL or texture sidecars. |
| Export | `.glb` | Binary glTF in meters, with supported material colors and embedded textures. |
| Export | `.png` | Snapshot of the current WebGL viewport. |
| Export | `.svg` | Vector snapshot of visible model geometry without editor helpers or textures. |

A mesh import creates one editable component in the active context. It flattens the static scene. Animation, rigging, cameras and full PBR shading are outside this interchange path. The first import into an empty document fits the view. Use **Shift+Z** to refit later.

- Native files over 128 MiB prompt before reading. Save stays available for large assemblies. Browser memory and storage quotas still apply.
- Foreign files are limited to 100 MiB. Conversion allows 256 MiB of packed mesh buffers and 350,000 combined editable vertex, edge and face records per import. Shared topology can fit more than 50,000 triangles. Oversized input is rejected without automatic simplification.
- The editor accepts up to 256 levels of nested components and 100,000 expanded placements. Cycles, missing definitions and invalid boundaries are rejected.
- Images added in the Materials panel are limited to 20 MiB. Newly imported texture images use at most 1,024 pixels on the longest side. Native textures must be embedded PNG or JPEG data URLs of at most 8 MiB of encoded text.

## Architecture

ThreeMesh is a static React and TypeScript single-page app.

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

Bug reports and focused pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes. Run a clean install, TypeScript checks, the regression suite and a production build before submitting.

## License

ThreeMesh is released under the [MIT License](LICENSE). The bundled Helvetiker font and runtime dependencies retain their own licenses. The [Draco](public/licenses/Draco-Apache-2.0.txt) and [meshoptimizer](public/licenses/meshoptimizer.txt) license texts ship with the application.
