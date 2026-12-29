import { withBrowser } from './chromium.mjs'
import { roundtrip } from './roundtrip.mjs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

// Pass local paths, or a private manifest of [{ asset, path, min?, max?,
// silhouette? }]. Report anonymous IDs and statistics. Keep the manifest,
// reference images and raw logs with the original private fixtures.
const cases = process.env.ASSET_MANIFEST
  ? JSON.parse(await readFile(process.env.ASSET_MANIFEST, 'utf8'))
  : process.argv.slice(2).map((path, i) => ({ path, asset: i + 1 }))
if (!cases.length) throw new Error('Pass a model file path or set ASSET_MANIFEST.')
const selected = process.env.ASSET_CASES?.split(',')
const matches = cases.filter(row => !selected || selected.includes(String(row.asset)))
if (!matches.length) throw new Error('No matching assets.')
if (matches.some(row => !/\.(?:obj|stl|glb|gltf|fbx)$/i.test(row.path))) {
  throw new Error('The automated import driver accepts OBJ, STL, GLB, embedded glTF and FBX.')
}

async function measure({ min, max, png, orbit }) {
  const three = globalThis.__benchThree
  const store = globalThis.__useSceneStore
  const vr = globalThis.__getViewportRenderer()
  const input = document.querySelector('#fixture')
  const file = input.files[0]
  const gl = vr.renderer.getContext()
  const renderer = gl.getExtension('WEBGL_debug_renderer_info')
  const gpu = renderer && gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL)
  const now = () => performance.now()
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const count = obj => Object.keys(obj).length
  const tasks = []
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (entry.startTime + entry.duration >= start) tasks.push(Math.round(entry.duration))
    }
  })
  observer.observe({ type: 'longtask' })
  const start = now()
  await globalThis.__fileIO.importForeignFile(file)
  const imported = now()
  const info = { bytes: file.size, gpu, importMs: Math.round(imported - start) }
  const model = store.getState().model
  const first = Object.values(model.componentDefinitions)[0]
  if (!first) {
    observer.disconnect()
    const toast = globalThis.__dialog.useDialogStore.getState().toasts.at(-1)
    const reason = toast?.message?.split(file.name).at(-1)?.replace(/^":?\s*/, '') || 'Canceled'
    return { ...info, reason }
  }
  const { geometry: geo } = first
  store.getState().clearSelection()
  await frame()
  // Include the legacy comparison, which required manual Zoom Extents.
  const automaticTarget = vr.cameraController.target.clone()
  const automaticPosition = vr.cameraController.camera.position.clone()
  vr.cameraController.zoomExtents(null)
  const alreadyFitted = automaticTarget.distanceTo(vr.cameraController.target) < 1e-6 &&
    automaticPosition.distanceTo(vr.cameraController.camera.position) < 1e-6
  await frame()
  await frame()
  const paints = Object.values(model.materials).filter(p => p.textureUrl)
  const deadline = now() + 3500
  while (paints.length && [...vr.sceneSync.textureCache.values()].some(item => !item.loaded) && now() < deadline) await frame()
  const mapped = [...vr.sceneSync.textureCache.values()].filter(t => t.loaded).length
  const calls = vr.renderer.info.render.calls
  const drawn = vr.renderer.info.render.triangles
  gl.finish()
  const end = now()
  await globalThis.__benchStorage.flushSceneAutosave?.()
  const settled = now()
  await frame()
  await frame()
  observer.disconnect()

  let orbitMs
  if (orbit) {
    // Time the editor's normal render loop. A 1-pixel read makes this a
    // synchronous WebGL measurement, including GPU completion and readback.
    const { renderer, cameraController } = vr
    const render = renderer.render
    const samples = []
    const pixel = new Uint8Array(4)
    renderer.render = function (...args) {
      const begin = now()
      const result = render.apply(this, args)
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
      samples.push(now() - begin)
      return result
    }
    try {
      for (let i = 0; i < 24; i++) {
        cameraController.orbit(3, 0)
        await frame()
      }
    } finally {
      renderer.render = render
    }
    if (samples.length < 24) throw new Error('Camera motion did not redraw the viewport.')
    const times = samples.slice(-21).sort((a, b) => a - b)
    orbitMs = { median: +times[10].toFixed(3), p95: +times[19].toFixed(3), samples: times.length }
  }

  const vertices = Object.values(geo.vertices)
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity]
  for (const v of vertices) {
    low[0] = Math.min(low[0], v.x)
    low[1] = Math.min(low[1], v.y)
    low[2] = Math.min(low[2], v.z)
    high[0] = Math.max(high[0], v.x)
    high[1] = Math.max(high[1], v.y)
    high[2] = Math.max(high[2], v.z)
  }
  let area = 0, volume = 0
  const u = new three.Vector3(), v = new three.Vector3(), w = new three.Vector3()
  for (const face of Object.values(geo.faces)) {
    const [a, b, c] = face.vertices
    u.copy(geo.vertices[a])
    v.copy(geo.vertices[b]).sub(u)
    w.copy(geo.vertices[c]).sub(u)
    v.cross(w)
    area += v.length() / 2
    volume += v.dot(u) / 6
  }
  const serialized = now()
  const json = globalThis.__fileFormat.serializeModel(model, 'model')
  const nativeBytes = new Blob([json]).size
  const serializeMs = Math.round(now() - serialized)
  let iou
  if (png) {
    // The same world coordinates and camera are used for the Blender mask.
    // Project the editor's actual display buffers, suppressing edge overlays.
    const image = new Image()
    image.src = png
    await image.decode()
    const n = image.width
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = n
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image, 0, 0)
    const ref = ctx.getImageData(0, 0, n, n).data
    const box = new three.Box3(new three.Vector3(...min), new three.Vector3(...max))
    const center = box.getCenter(new three.Vector3())
    const span = box.getSize(new three.Vector3()).length() * 1.04
    const half = span / 2
    const camera = new three.OrthographicCamera(-half, half, half, -half, .01 * span, 6 * span)
    camera.position.set(1, .75, 1).normalize().multiplyScalar(2 * span).add(center)
    camera.lookAt(center)
    const target = new three.WebGLRenderTarget(n, n)
    const scene = new three.Scene()
    const mat = new three.MeshBasicMaterial({ side: three.DoubleSide })
    vr.sceneSync.instanceGroup.updateMatrixWorld(true)
    vr.sceneSync.instanceGroup.traverseVisible(obj => {
      if (obj.isMesh && obj.material.side !== three.BackSide) {
        const mesh = new three.Mesh(obj.geometry, mat)
        mesh.matrixAutoUpdate = false
        mesh.matrix.copy(obj.matrixWorld)
        scene.add(mesh)
      }
    })
    const pixels = new Uint8Array(n * n * 4)
    const color = vr.renderer.getClearColor(new three.Color())
    const alpha = vr.renderer.getClearAlpha()
    vr.renderer.setClearColor(0, 0)
    vr.renderer.setRenderTarget(target)
    vr.renderer.render(scene, camera)
    vr.renderer.readRenderTargetPixels(target, 0, 0, n, n, pixels)
    vr.renderer.setRenderTarget(null)
    vr.renderer.setClearColor(color, alpha)
    target.dispose()
    mat.dispose()
    let intersection = 0, union = 0
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const a = ref[4 * (y * n + x) + 3] > 127
      const b = pixels[4 * ((n - y - 1) * n + x) + 3] > 127
      if (a || b) union++
      if (a && b) intersection++
    }
    iou = union ? intersection / union : 0
  }
  return {
    ...info, calls, drawn, alreadyFitted, orbitMs, textures: paints.length, mapped,
    textureFaces: Object.values(geo.faces).filter(f => f.uvs?.length === 6).length,
    renderReadyMs: Math.round(end - start), maxTaskMs: Math.max(0, ...tasks),
    flushMs: Math.round(settled - end),
    vertices: vertices.length, edges: count(geo.edges), triangles: count(geo.faces),
    min: low, max: high, area, volume, iou, nativeBytes, serializeMs,
  }
}

await withBrowser(async ({ url, newContext, scratch }) => {
  for (const row of matches) {
    const { asset, path, min, max, silhouette } = row
    const context = await newContext()
    try {
      const page = await context.newPage()
      await page.addInitScript(() => localStorage.setItem('threemesh-welcome-dismissed', '1'))
      await page.goto(url)
      await page.waitForFunction(() => !!globalThis.__getViewportRenderer?.(), null, { timeout: 15000 })
      await page.evaluate(() => {
        const input = document.createElement('input')
        input.id = 'fixture'
        input.type = 'file'
        input.hidden = true
        document.body.appendChild(input)
      })
      await page.locator('#fixture').setInputFiles(resolve(path), { timeout: 120000 })
      const png = silhouette ? 'data:image/png;base64,' + (await readFile(silhouette)).toString('base64') : undefined
      const cdp = await context.newCDPSession(page)
      if (process.env.ASSET_PROFILE) {
        await cdp.send('Profiler.enable')
        await cdp.send('Profiler.start')
      }
      const data = await page.evaluate(measure, { min, max, png, orbit: process.env.ORBIT === '1' })
      if (process.env.ASSET_PROFILE) {
        const { profile } = await cdp.send('Profiler.stop')
        await mkdir('.profiles', { recursive: true })
        await writeFile(`.profiles/asset-${cases.indexOf(row)}-${Date.now()}.cpuprofile`, JSON.stringify(profile))
      }
      await cdp.send('HeapProfiler.collectGarbage')
      const memory = await cdp.send('Runtime.getHeapUsage')
      await cdp.detach()
      if (process.env.ROUNDTRIP === '1' && data.triangles) data.roundtrip = await roundtrip(page, scratch)
      console.log(JSON.stringify({ asset, ...data, retainedHeap: memory.usedSize, buffers: memory.backingStorageSize }))
    } finally {
      await context.close()
    }
  }
}, { hooks: true })
