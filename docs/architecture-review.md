# ThreeMesh architecture review and testing checkpoint

**29 December 2026** · Local branch `review/architecture-frontier` from `master` at `24289a8`.

This phase keeps the local-first browser editor and its editable mesh format. The largest gains came from sharing immutable state, reducing the number of Three.js objects, querying geometry in its own coordinates, and committing an edit once. A new rendering backend or mandatory geometry kernel would need to beat that measured baseline and preserve existing documents.

## User testing checklist

Run `npm run dev` in the prepared checkout and open Vite's local URL. On a fresh checkout, run `npm ci` first. Back up any work already in your browser with **File → Save**. A separate browser profile or origin keeps test autosaves isolated.

1. **Draw at a known scale.** In a millimeter model, start a rectangle, type `254,127` and press Enter. Expect 254 × 127 mm. Add an inner loop, remove the island and push/pull the surround. The opening should remain visible and pickable through both faces.
2. **Correct a recent edit.** Start a polygon, type `64s`, then the radius. Change the segment count or radius again, undo and redo. Try moving and rotating a copy with Ctrl and entering `3x` or `3/`. Check that the copies stay selected and that Undo reverses the whole array.
3. **Use a production part.** Import a self-contained GLB or a moderately dense OBJ into a blank model. It should fit automatically. Click the background to clear the selection. Orbit, try a named view, zoom toward the cursor, double-click into the component and paint a small face. Follow a painted seam across a second instance and check X-ray, Hidden Geometry, and a section cut. A closed component needs to be opened for face painting.
4. **Check interchange.** Save, reopen, export GLB and import that GLB into a blank document. Compare a known length, orientation, texture alignment and cutouts. Consider importing the same GLB in Blender. OBJ and STL use raw inch coordinates. FBX scale depends on its unit metadata.
5. **Try interrupted work.** Begin a line and choose New, or begin editing a material and open another document. Check that the old anchor and preview are gone. Try Cancel during a larger import and confirm the previous model stays intact. Parsing and image decode can delay cancellation.
6. **Test recovery with disposable documents.** Open two tabs at the same URL. Edit one and let it autosave. A subsequent edit in the older tab should pause its autosave and offer a recovery download. Save both versions separately before reloading.

For a failure, record the browser and GPU, file type and size, active tool, editing context, view style and shortest sequence that reproduces it. For rendering problems, matching views and a known dimension help distinguish framing, scale, winding and texture issues.

## Scope and decisions

The review covered the checked-in application, model and geometry routines, tools, renderer, stores, inspector panels, browser lifecycle, import/export, tests, dependency lock and static deployment configuration. Geometry, rendering and file handling received separate reviews. A fresh reviewer then exercised cross-cutting failure cases. The last review found the small-triangle paint target and a preview leaking across documents with reused material IDs. Both have regression tests. This checkpoint has no deployment, branch merge or changes to external projects.

| Area | Findings and changes | Boundary kept or tradeoff |
| --- | --- | --- |
| Model and history | Reuse immutable geometry in undo roots. Store selections with editing paths. Check the revision, model and path after a delayed calculation or dialog. Typed corrections replace only the originating entry. | Up to 100 entries including the current snapshot. A history of unrelated large imports can still retain substantial memory. |
| File lifecycle | Validate before replacement. Keep uncommitted drag and material previews out of model saves. Reset tools, camera framing and inspector state on replacement. Prompt before reading native files over 128 MiB. Compact downloads stay available above that threshold. | Native version 1 plus validated bare mesh files. Exact-only documents are rejected explicitly. Downloads cannot certify that the user finished saving the file to disk. |
| Browser storage | Debounce committed roots, validate before writing, store small file metadata separately and compare revisions within a single IndexedDB transaction. Pause on a stale tab or unreadable recovery data. The write resolves on [transaction completion](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction/complete_event). | One local slot per origin. The 500 ms debounce and browser lifecycle mean a hard shutdown can lose recent edits. Quota failure requires a manual backup. |
| Topology | Replace the short loop search with planar boundary walks. Use indexed candidate bounds, stable far-origin area, projected triangulation for longer contours, and boundary-aware holes, islands, intersections and offset borders. Batch geometry transfers, extrusion, reversals and welded edits. | Floating-point polygons still require tolerances. Coincident, non-manifold or self-intersecting inputs can be ambiguous. Curves remain tessellated. |
| Components | Validate cycles, missing definitions, depth and expanded size before installing a graph. Traverse accepted paths fully, including past the old 32-level cutoff. Preserve layer and material references through copy/paste, group, explode and nested edits. | 256 nested levels and 100,000 expanded placements guard recursive traversal and exponential fan-out. Interactive speed still depends on scene complexity. |
| Tools | Apply unitless scale and angle entries correctly in metric documents. Keep array selections through undo/redo. Close radial arrays at the source. Preserve hollow Follow Me profiles with mitered joins. Re-pick the paint target on click and update welded surfaces in one edit. | The per-operation 350,000-record budget also bounds copy arrays, sweep expansion and typed ring allocations. It does not limit the total document to one import. |
| Picking and camera | Reuse per-definition bounds trees for points, segments, polygons and constrained snaps. Clip guides and segments against the camera, honor cuts and locks, intersect the rendered triangles of warped faces, and transform normals across reflections. Fit visible corners and preserve named views and cursor zoom. | A [triangle BVH](https://github.com/gkjohnson/three-mesh-bvh) remains useful in the solid solver. Editable endpoints, construction geometry, holes and constraints also need specialized queries. |
| Rendering | Share opaque component buffers by material. Keep editable root faces in 256-face pages with local invalidation. Update selection ranges and affected placements, retire cached resources, and avoid recomposing stationary transforms. Draw on demand. | Dense X-ray, ghost and revealed hidden faces use 128-face spatial pages above 2,048 visible face occurrences. Overlapping transparent surfaces have approximate ordering there. Ordinary translucent materials keep individual depth sorting and can still be costly. |
| Solids | Work in a centered, scaled frame. Validate clipping output, repair junctions, preserve winding, paint and UV seams, and retry triangulation only when needed. Do not replace operands if the result fails validation or the document has changed. | Mesh Booleans cannot give an exact CAD guarantee. Retain an explicit failure rather than committing an invalid solid. |
| Panels and UI | Count references and tag memberships in one pass. Clean up nested references on deletion. Handle touch cancellation, modal scope, unfinished tools, async font/texture results and visible storage errors. | Desktop keyboard and mouse were exercised in Chrome. Touch hardware, other browser engines and assistive technology still need device testing. |
| Tooling and deployment | Added Vitest, isolated IndexedDB fixtures, Playwright Core, browser smoke checks, Node and GPU benchmarks, and optional Blender references. Updated Vite within the 8.2 line and refreshed affected transitive packages. Removed the UUID type stub. | Kept the static host and existing headers. The base commit explicitly removed CSP. Reassess any future policy with local decoders, workers, blobs and offline loading enabled. |

### Interchange and bounded work

- **Model units.** The editor retains inches internally. Scale glTF node translations and vertices together at the hierarchy boundary, and handle reflected winding according to the [Khronos glTF coordinate system](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#coordinate-system-and-units). FBX uses the file's [centimeter scale factor](https://help.autodesk.com/cloudhelp/2018/ENU/FBX-Developer-Help/cpp_ref/class_fbx_system_unit.html). Unitless OBJ and STL coordinates retain their numeric values.
- **Local loading.** Inspect JSON and GLB resources before creating the loader. Use bundled [Draco](https://threejs.org/docs/pages/DRACOLoader.html) and meshopt decoders on demand. Embedded glTF base colors and maps, transformed triangle UVs, alpha cutoffs and approximate [hashed opacity](https://threejs.org/docs/pages/Material.html) are supported. Assets become editable static geometry. Animation, rigs, general PBR reconstruction, sidecars, arbitrary remeshing of UVs and lossless FBX interchange remain outside that contract.
- **Admission.** The old 50,000 disconnected triangles implied as many as 350,000 editable records. Charge the actual welded vertices, edges and faces instead. Refuse source triangle counts already above that record budget before building the topology, even if duplicate filtering might shrink them. Skip degenerate and coincident unpainted triangles. Respect the 100 MiB input and 256 MiB packed-buffer limits. These budgets exclude parser, decoded image, renderer and retained history memory. They do not guarantee a memory ceiling.
- **Responsiveness.** Conversion yields between batches of 2,048 input triangles, checks cancellation and installs one completed component. The [long-task guidance](https://web.dev/articles/optimize-long-tasks) also applies to parsing, image decoding, model validation and JSON serialization. These phases can still cause visible pauses. Reopening an oversized native file is an explicit choice.
- **Rendering backend.** Keep the measured WebGL 2 path. The [Three.js batching API](https://threejs.org/docs/pages/BatchedMesh.html) illustrates why grouping common materials can reduce submissions. Editor-owned pages retain face IDs, selection ranges and local invalidation. [WebGPURenderer](https://threejs.org/docs/pages/WebGPURenderer.html) is a candidate for a separate comparison with the same models, shaders, section cuts, picking and readback. No WebGPU speedup is claimed.

### Exact geometry decision

The existing `feat/usd-brep-wasm-backend` branch at `fde95ea` was evaluated separately. Its kernel suite passed 32 groups, and the build and API smoke test passed. It has attractive analytic results. The box union returned six faces, versus 52 mesh triangles in the earlier mesh probe. There is a high cost to converting every editable mesh into that representation.

| Operation | Mesh at `96c61a3` | Exact branch |
| --- | ---: | ---: |
| Four-edge loop | 0.162 ms | 3.51 ms |
| 64-edge loop | 1.28 ms | 23.85 ms |
| Push/Pull | 0.053 ms | 12.01 ms |
| Move cube | 0.014 ms | 11.30 ms |
| Reopen cube | 0.049 ms | 12.07 ms |
| Overlapping cube union | 1.85 ms | 58.18 ms |

These are historical feasibility measurements on Node 26.13.1, with four warm-ups and 21 samples per median. The kernel was initialized before timing, with worker startup excluded. The mesh snapshot predates the paint and solid repair fixes. In a separate single 11,250-triangle grid trial, the mesh file was 8.87 MB and opened in 78 ms. Conversion took 55.1 seconds and produced 57.7 MB of version 2 data. The kernel also adds a 7.20 MB WASM payload, 2.19 MB gzipped. The measured conversion exceeds that branch's 30-second worker default. Keep the branches separate for this test. The next credible experiment is an optional analytic body operation behind a lazy worker with an explicit migration and recovery path.

## Performance evidence

Measured on Linux, Intel Core i7-9700K, 60 GiB RAM, Node 26.13.1, npm 11.20.0, Chrome 159.0.8154.112, NVIDIA RTX 3090 Ti and Blender 5.3.1. The comparison uses clean source archives of `24289a8` and `d545789`. Subsequent commits added an oversized ring-input guard, corrected the default gray used for unpainted exports, expanded verification and updated documentation. A final clean rerun after those code changes also beat the baseline median on all 29 operations.

### Model operations

Three sequential paired runs with the second pair reversed, using the same [Node driver](../bench/model.ts) and fixtures. Each operation has three warm-ups in each process. Numbers are the median across the three process medians and the median of the three within-process p95s, in **milliseconds per operation**. The sample count is per process. In short cases the p95 is the maximum. Some fast queries average several operations per sample. These measure synchronous model work, excluding the browser, display, disk and asynchronous autosave. The 12,000-triangle root case deliberately excludes edge upload costs.

| Operation | Samples | Base median | Branch median | Base p95 | Branch p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Move 225 vertices / 392 triangles | 11 | 28.6120 | 0.3650 | 29.9877 | 1.0481 |
| Draw 64-edge loop | 11 | 1.7111 | 0.5605 | 2.1743 | 1.1723 |
| Weld 1024 vertices / dense | 7 | 29.9428 | 1.9876 | 42.0366 | 2.5533 |
| Weld 1024 vertices / survey | 7 | 28.3853 | 2.8768 | 28.8020 | 3.3297 |
| Import grid / 6000 triangles | 9 | 75.2489 | 19.8897 | 89.9431 | 31.4891 |
| Commit + undo + redo / 6000 triangles | 11 | 99.8336 | 0.0235 | 116.7122 | 0.0404 |
| Serialize / 6000 triangles | 11 | 14.6609 | 8.7391 | 16.3134 | 9.5746 |
| Deserialize / 6000 triangles | 11 | 29.9212 | 26.1842 | 36.7918 | 37.2054 |
| Prepare export / 6000 triangles | 7 | 51.5651 | 7.8997 | 61.4838 | 9.1306 |
| Cold pick / 6000 triangles | 11 | 18.2487 | 7.5683 | 23.0686 | 10.3112 |
| Pick after metadata edit / 6000 triangles | 11 | 16.4168 | 0.0332 | 17.1190 | 0.0565 |
| Warm pick / 6000 triangles | 31 | 0.2498 | 0.0139 | 0.4035 | 0.0273 |
| Warm infer / 6000 triangles | 31 | 0.0969 | 0.0187 | 0.1694 | 0.0445 |
| Constrained snap / 6000 triangles | 31 | 1.9737 | 0.0085 | 2.5378 | 0.0190 |
| Pick after orbit / 6000 triangles | 21 | 2.2728 | 0.0174 | 3.4368 | 0.0431 |
| Sync 4 copies / 24000 triangles | 7 | 210.9882 | 10.4660 | 238.4568 | 11.5183 |
| Update world matrices / 4 copies | 21 | 11.2410 | 0.0077 | 11.5521 | 0.0117 |
| Select instance / 4 copies | 21 | 1.5212 | 0.0029 | 1.8929 | 0.0135 |
| Enter + leave edit context / 4 copies | 5 | 317.0155 | 9.0723 | 343.8349 | 9.4229 |
| Select nested face / 4 copies | 21 | 44.3569 | 0.3321 | 56.1847 | 0.3717 |
| Cold sync + dispose / 12000 root triangles | 5 | 153.6430 | 13.5161 | 165.7492 | 14.4516 |
| Update world matrices / 12000 root triangles | 21 | 5.9970 | 0.0082 | 6.0466 | 0.0096 |
| Select face / 12000 root triangles | 31 | 0.5340 | 0.0171 | 0.9401 | 0.0222 |
| Sync moved corner / 12000 root triangles | 21 | 18.5809 | 2.4756 | 20.0649 | 2.7067 |
| Sync translation / 12000 root triangles | 7 | 59.5632 | 8.2773 | 65.1868 | 8.8634 |
| Append and remove 257th root triangle | 21 | 0.4199 | 0.1792 | 0.5444 | 0.2003 |
| Select face / 4 copies inside a group | 9 | 159.6136 | 0.2076 | 244.9606 | 0.2392 |
| Select face / 4 copies inside a group in X-ray | 9 | 160.9089 | 0.0145 | 263.1719 | 0.0206 |
| Update world matrices / 4 copies inside a group in X-ray | 21 | 10.3111 | 0.0124 | 10.4174 | 0.0138 |

All 29 medians improved. The short native read trial had a 0.41 ms slower tail. Three fresh paired runs of `npm run bench -- --reopen`, with 101 reads per process and no earlier scene benchmarks, returned medians of **25.46 → 18.95 ms** and p95s of **30.27 → 27.24 ms**. The new compact grid file is 3,561,470 bytes, down from 7,906,195. Each build reads the file it writes. This includes the effect of the smaller representation.

The 6,000-triangle export went from 6,000 meshes to one. Four displayed copies went from 48,000 front/back meshes to eight. The 12,000-triangle root went from 24,000 meshes to 94, and the four-copy X-ray example from 48,000 to 376. The biggest timing ratios reflect avoiding whole-scene work. They should not be interpreted as whole-application speedups.

### CPU profiles and targeted checks

Separate V8 inspector profiles of the same model driver took 19.8 s on the baseline and 1.74 s on the branch. Weighting leaf samples by their time deltas, baseline `Object3D` construction accounted for 26.5%, garbage collection 14.6% and `structuredClone` 9.5%. The branch's leading costs were native deserialization (10.8%), serialization (7.9%), geometry validation (7.6%) and mesh conversion (6.2%). Garbage collection was 4.3%. These shares describe this workload and include warm-ups. They explain why file handling is a priority for the next phase.

Additional focused comparisons during review used the preceding implementation of each operation.

- Painting 1,024 welded quads took 266.0 → 5.3 ms per click, median of five after warm-up, with 1,024 → 1 model updates. Moving 128 quad copies took 21.9 → 4.8 ms.
- Entering edit on one of six 5,000-face placements dropped from 50,002 to 402 mesh objects and from 104.6 to 2.5 MiB of incremental post-GC heap and backing buffers. Three-angle WebGL comparisons of intersecting primitives matched coverage. Across those views mean maximum-channel error on covered pixels was at most 1.1/255. Up to 1.4% of covered ghost pixels differed by more than 8/255. Transparent ordering is a real tradeoff.
- With a common triangulator and the old solid solver from `2ae92c4`, an interleaved 96-sided mixed prism union took 20.10 → 11.33 ms median. A 192-sided stress case took 51.35 → 45.77 ms over 51 pairs and the repaired result passed the closed-edge check where the previous result had a hole.

### Browser and Blender comparison

The private collection contained 84 files in these four exchange formats. The sample used all five STLs, all six OBJs, all three GLBs and three of the 70 FBXs, including large rejection cases. Each first pass ran all 17 in isolated browser contexts. The same 10 opened on the RTX 3090 Ti through ANGLE/OpenGL ES and in software through SwiftShader. The baseline opened five. Neither failing nor rejected cases count as successful conversions. No original models, private paths, masks or profile dumps are committed.

All 10 accepted assets matched Blender's triangle counts after degenerate and unpainted duplicate filtering. Across the sample, relative surface area error and maximum axis extent error divided by the longest dimension were each below 0.00003%. Every accepted first import framed automatically. Two textured GLBs loaded all five and four embedded base-color maps respectively. Texture coordinates were retained on 36,973 and 52,708 triangles.

| Source | Blender triangles | WebGL draw calls | Fitted view (ms) | Orbit median / p95 (ms) | Retained JS heap (MiB) | Mask overlap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| STL A | 7,004 | 18 | 124 | 2.0 / 2.2 | 9.4 | 99.997% |
| STL B | 10,846 | 18 | 126 | 1.1 / 1.4 | 10.9 | 99.998% |
| OBJ A | 50,018 | 18 | 494 | 1.9 / 2.7 | 27.5 | 100% |
| OBJ B | 59,996 | 18 | 670 | 1.4 / 2.2 | 32.4 | 99.994% |
| OBJ C | 59,996 | 18 | 668 | 2.0 / 2.8 | 32.3 | 99.985% |
| OBJ D | 80,018 | 18 | 847 | 1.9 / 2.9 | 39.1 | 99.994% |
| GLB A | 36,973 | 21 | 868 | 1.6 / 1.9 | 31.8 | 99.990% |
| GLB B, Draco | 52,840 | 21 | 983 | 2.3 / 3.4 | 42.1 | 100% |
| FBX A | 41 | 18 | 50 | 1.6 / 2.5 | 6.7 | 99.967% |
| FBX B | 2,497 | 44 | 118 | 1.7 / 2.7 | 8.9 | 99.997% |

The table uses the hardware run. The five cases common to both builds have three independent runs per build. Other cases have one run per build. First fitted view includes parsing after the file was staged, a selection clear, Zoom Extents, animation frames, texture readiness and a WebGL flush. The orbit measure covers 21 draws after three warm-ups, with a synchronous one-pixel readback per draw. It includes driver stalls and excludes input processing, the overlay and time between frames. It does not predict interactive frame rate. The heap measurement follows forced garbage collection and excludes native image, GPU and buffer memory.

The mask is one 512 × 512 orthographic view per model with a common world-space fit. Blender Cycles provides the reference alpha mask. WebGL renders the editor's actual geometry buffers with a solid double-sided override and no edge overlays. Intersection over union measures silhouette alignment only. It cannot detect all internal missing surfaces or establish shading, texture, lighting or topology equivalence. The minimum was 99.9666% on the RTX and 99.7818% with SwiftShader.

| Shared case | Import (ms) | Fitted view (ms) | Draw calls | Orbit median (ms) | JS heap (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| STL A | 297 → 65 | 568 → 124 | 14,024 → 18 | 40.0 → 2.0 | 53.5 → 9.4 |
| STL B | 456 → 88 | 785 → 126 | 21,708 → 18 | 61.2 → 1.1 | 78.7 → 10.9 |
| GLB A | 1,833 → 553 | 3,465 → 868 | 72,502 → 21 | 234.8 → 1.6 | 255.0 → 31.8 |
| FBX A | 20 → 21 | 48 → 50 | 98 → 18 | 2.7 → 1.6 | 7.0 → 6.7 |
| FBX B | 183 → 66 | 268 → 118 | 5,010 → 44 | 12.7 → 1.7 | 24.9 → 8.9 |

The baseline read GLB A at 0.0254 times its intended size and lost 730 triangles. Its two FBX extents were 2.54 times the reference. The comparisons include these fixes and the new material work.

**Remaining limits.** Three STLs with 169,728, 192,768 and 356,352 reference triangles, a GLB with 382,930 and an FBX with 465,219 hit the editable conversion budget. Two OBJs of 121.6 and 172.8 MiB exceeded the 100 MiB input limit. Their references contained 1,291,248 and 2,163,940 triangles. A separate read-only reference mode or tiled import warrants a future experiment. Automatic reduction would compromise the geometry comparison.

The 41-triangle FBX was slightly slower to open in the three-run comparison. Twelve fresh contexts per build after one warm-up had identical 20 ms median import times and 62.5 → 53.5 ms median fitted-view times. A consistent difference for such a small model was not established. Keep the larger sample and the original observation together.

### Round-trip fidelity and the remaining bottleneck

On the RTX, native downloads of OBJ D and both textured GLBs reopened with identical viewport pixels, face counts, mapped face counts and image counts. GLB export and reimport kept all three face counts and both texture sets. A first pass exposed a mismatch between the unpainted export gray and the viewport front gray. Sharing that color reduced OBJ D's changed pixels from 28,986 to 709. The following results include that fix at `28493ff`.

| After GLB export and reimport | Faces | Mapped faces | Maps | Pixels changed by more than 8 | Mean maximum channel change |
| --- | ---: | ---: | ---: | ---: | ---: |
| OBJ D | 80,018 | 0 | 0 | 709 | 0.0136 / 255 |
| GLB A | 36,973 | 36,973 | 5 | 232 | 0.0219 / 255 |
| GLB B | 52,840 | 52,708 | 4 | 4 | 0.0009 / 255 |

The comparison reads the same 976 × 648 ThreeMesh viewport, with edges and axes hidden. It measures the largest absolute RGB difference at each pixel over all 632,448 pixels, including background. This is an interchange check within ThreeMesh. The Blender comparison above is geometric. Exported float precision, UVs, alpha coverage and the editor's darker diagnostic back faces prevent a general pixel-equality guarantee.

OBJ D generated a 51.5 MiB portable file and GLB B generated 51.6 MiB. The old 50 MiB native threshold would refuse to reopen them. In the hardware pass the largest observed long task during accepted imports and immediate autosave was 321 ms on OBJ D. In diagnostic unminified Chrome profiles, autosave took roughly 208 ms of self time there, with another 69 ms in validation. The equivalent figures on GLB B were 193 and 51 ms. The profile separately serializes a portable copy for measurement. Large saves still block interaction. A worker handling transferable geometry, or incremental encoding of immutable records, deserves a benchmark that includes transfer, memory peaks, cancellation and reload recovery.

## Release checks

The clean checkout passed `npm ci`, both TypeScript projects, 219 tests in 31 files, the production build and a full `npm audit` with no reported advisories. The package update addresses the [Vite development server advisory](https://github.com/advisories/GHSA-p4f5-76q4-ffq7), [source-map-js advisory](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) and [fflate advisory](https://github.com/advisories/GHSA-px8p-9vwx-vf98). An audit is a point-in-time dependency check. It cannot establish the safety of all third-party parsers or files.

The production UI check draws a metric rectangle, downloads a native file, undoes and redoes, starts a new document mid-line, exchanges a GLB, reopens the native model, cancels a replacement, isolates a stale tab, recovers by download, reloads autosave and exercises material edits across documents. A faster hardware run revealed that the test initially proceeded on an empty database read. It now waits for the transaction to complete and the scene and file metadata revisions to match before creating the second tab. The corrected check passed twice on the RTX and once on SwiftShader in fresh browser profiles from the clean checkout.

The main JS bundle grew from 1,250.17 to 1,285.57 kB, or 335.76 to 350.22 kB gzipped. Vite's large-chunk warning remains visible. Format-specific loaders and mesh decoders are lazy. The extra code and the heavy JSON pauses are measurable costs of this checkpoint.

## Reproducing the measurements

Use a clean install with the lockfile. Browser scripts start an ephemeral loopback preview and a private Chrome profile and close both in cleanup. They block unexpected non-local requests. The UI smoke test uses the release build. Asset probes temporarily enable the existing developer hooks during their own build. CPU profiles are written to the ignored `.profiles/` directory.

```sh
npm ci
npm run type-check
npm test
npm run build
npm audit
HARDWARE_GL=1 npm run test:browser
npm run bench
npm run bench -- --reopen
npm run profile
```

For comparisons, use the same benchmark driver for both revisions. Create a separate checkout of the baseline and install its dependencies, or use a temporary archive. Run the pairs sequentially, alternating which one goes first. Keep CPU profiling separate from timings.

```sh
baseline=$(mktemp -d)
git archive 24289a8 | tar -x -C "$baseline"
npm ci --prefix "$baseline"
BENCH_ROOT="$baseline" npm run bench
npm run bench
BENCH_ROOT="$baseline" npm run profile
```

Use a system Chromium executable through `CHROME_PATH` if needed. On this Linux host `HARDWARE_GL=1` requested ANGLE OpenGL. Verify the `gpu` field before interpreting timings. For software GL set `SOFTWARE_GL=1` instead. A manifest is optional for direct file tests.

```sh
HARDWARE_GL=1 ORBIT=1 npm run bench:assets -- /path/to/part.obj /path/to/model.glb
HARDWARE_GL=1 ROUNDTRIP=1 npm run bench:assets -- /path/to/model.glb
HARDWARE_GL=1 ASSET_PROFILE=1 npm run bench:assets -- /path/to/part.obj
```

For matched silhouettes, use a separate headless Blender process with trusted files. The reference script resets Blender's temporary scene between cases. Choose a new private output directory outside the repository. The manifest contains local paths and the masks are derivatives of the originals. Keep both private. Use only the files you intend to measure.

```sh
refs=$(mktemp -d)
blender --background --factory-startup --disable-autoexec --offline-mode \
  --threads 4 --python-exit-code 1 --python bench/blender_reference.py -- \
  "$refs/reference" /path/to/part.obj /path/to/model.glb
ASSET_MANIFEST="$refs/reference/cases.json" HARDWARE_GL=1 ORBIT=1 npm run bench:assets
ASSET_MANIFEST="$refs/reference/cases.json" SOFTWARE_GL=1 npm run bench:assets
```

The manifest accepts an array of entries with `asset`, `path`, `min`, `max` and `silhouette`. Bounds are in editor inches. Filter by comma-separated IDs with `ASSET_CASES=1,2`. Omit the bounds and silhouette for timing only. The optional `ROUNDTRIP=1` step uses the current app's autosave and download entry points and requires room for temporary native and GLB files.
