import assert from 'node:assert/strict'
import { join } from 'node:path'
import { stat } from 'node:fs/promises'

// Executed in the isolated page. Keep the reference pixels in memory. No
// screenshots, names or model data are needed in the benchmark output.
async function inspect(stage) {
  const vr = globalThis.__getViewportRenderer()
  const scene = globalThis.__useSceneStore.getState()
  scene.clearSelection()
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  await frame()
  await frame()
  vr.setShowEdges(false)
  vr.setShowAxes(false)
  const defs = Object.values(scene.model.componentDefinitions)
  const faces = Object.values(defs[0]?.geometry.faces ?? {})
  if (!faces.length) throw new Error('The round trip did not restore an editable component.')
  const textured = faces.filter(f => f.uvs?.length === 6).length
  const maps = Object.values(scene.model.materials).filter(m => m.textureUrl).length
  const mapped = () => [...vr.sceneSync.textureCache.values()].filter(t => t.loaded).length
  const deadline = performance.now() + 5000
  while (mapped() < maps && performance.now() < deadline) await frame()
  await frame()
  await frame()

  const gl = vr.renderer.getContext()
  vr.activeCamera.updateMatrixWorld()
  vr.renderer.render(vr.scene, vr.activeCamera)
  const size = gl.drawingBufferWidth * gl.drawingBufferHeight
  const pixels = new Uint8Array(size * 4)
  gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  if (stage === 'source') globalThis.__referencePixels = pixels
  const old = globalThis.__referencePixels
  if (pixels.length !== old.length) throw new Error('The viewport changed size.')
  let total = 0, changed = 0, peak = 0
  for (let i = 0; i < pixels.length; i += 4) {
    const delta = Math.max(Math.abs(pixels[i] - old[i]), Math.abs(pixels[i + 1] - old[i + 1]),
      Math.abs(pixels[i + 2] - old[i + 2]))
    peak = Math.max(peak, delta)
    total += delta
    if (delta > 8) changed++
  }
  await globalThis.__benchStorage.flushSceneAutosave()
  return {
    faces: faces.length, textured, maps, loaded: mapped(), pixels: size,
    meanMaxChannel: total / size, peak, changed, autosave: globalThis.__useUIStore.getState().autosaveIssue,
  }
}

/** Exercise actual native and GLB downloads in a private temporary folder.
 * Reopen through the same validated file entry points as the UI. */
export async function roundtrip(page, scratch) {
  const download = async (method, name) => {
    const [file] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.evaluate(key => globalThis.__fileIO[key](), method),
    ])
    const path = join(scratch, name)
    await file.saveAs(path)
    return path
  }
  const reopen = async (path, native) => {
    // The driver never clicks through a large-file confirmation on its own.
    if (native && (await stat(path)).size > 128 * 1024 * 1024) {
      throw new Error('This backup needs manual large-file confirmation.')
    }
    await page.evaluate(() => globalThis.__fileIO.newModel())
    await page.locator('#fixture').setInputFiles(path, { timeout: 120000 })
    await page.evaluate(native => {
      const file = document.querySelector('#fixture').files[0]
      return native ? globalThis.__fileIO.openModelFile(file) : globalThis.__fileIO.importForeignFile(file)
    }, native)
  }
  const source = await page.evaluate(inspect, 'source')
  await reopen(await download('saveModel', 'backup.threemesh.json'), true)
  const native = await page.evaluate(inspect, 'native')
  assert.equal(native.faces, source.faces)
  assert.equal(native.textured, source.textured)
  assert.equal(native.maps, source.maps)
  await reopen(await download('exportGLB', 'result.glb'), false)
  const glb = await page.evaluate(inspect, 'glb')
  for (const result of [source, native, glb]) {
    assert.equal(result.autosave, null)
    assert.equal(result.loaded, result.maps)
  }
  return { source, native, glb }
}
