import { withBrowser } from './chromium.mjs'
import { buffer } from 'node:stream/consumers'
import assert from 'node:assert/strict'

const label = (page, text) => page.getByText(text, { exact: true }).first()

async function menu(page, item, subitem) {
  await label(page, 'File').click()
  await label(page, item).click()
  if (subitem) await label(page, subitem).click()
}

async function download(page, trigger) {
  const [file] = await Promise.all([page.waitForEvent('download'), trigger()])
  return { name: file.suggestedFilename(), buffer: await buffer(await file.createReadStream()) }
}

async function save(page) {
  const result = await download(page, () => page.keyboard.press('Control+s'))
  return { ...result, model: JSON.parse(result.buffer.toString('utf8')).model }
}

async function choose(page, item, subitem, { name, buffer }) {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), menu(page, item, subitem)])
  await picker.setFiles({ name, buffer, mimeType: 'application/octet-stream' })
}

async function rectangle(page, x, y, dimensions) {
  await page.keyboard.press('Escape')
  await page.keyboard.press('r')
  await page.mouse.click(x, y)
  await page.mouse.move(x + 65, y + 43)
  await page.keyboard.type(dimensions)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
}

function extents(geometry) {
  const vertices = Object.values(geometry.vertices)
  return ['x', 'y', 'z'].map(k => {
    const values = vertices.map(v => v[k])
    return +((Math.max(...values) - Math.min(...values)).toFixed(4))
  }).sort((a, b) => a - b)
}

// A pending Promise is a truthy predicate in some Playwright versions.
// Await each transaction explicitly, including the shared revision metadata.
async function committed(page, faces, instance) {
  await page.evaluate(async ({ faces, instance }) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('threemesh')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      const deadline = performance.now() + 10000
      do {
        const [raw, meta] = await new Promise((resolve, reject) => {
          const tx = db.transaction('persist', 'readonly')
          const store = tx.objectStore('persist')
          const scene = store.get('threemesh-scene')
          const file = store.get('threemesh-scene:file')
          tx.oncomplete = () => resolve([scene.result, file.result])
          tx.onabort = () => reject(tx.error)
        })
        if (raw && meta?.revision) {
          const saved = JSON.parse(raw)
          const model = saved.state.model
          if (saved.revision === meta.revision && Object.keys(model.faces).length === faces &&
            (!instance || model.componentInstances[instance])) return
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      } while (performance.now() < deadline)
      throw new Error(`No committed revision with ${faces} faces`)
    } finally {
      db.close()
    }
  }, { faces, instance })
}

await withBrowser(async ({ url, newContext, errors }) => {
  const context = await newContext()
  context.setDefaultTimeout(10000)
  const page = await context.newPage()
  try {
    await page.goto(url)
    await label(page, 'Metric (millimeters)').click()
    await label(page, 'New Model').click()
    assert.equal(await page.evaluate(() => typeof globalThis.__useSceneStore), 'undefined')
    await rectangle(page, 420, 400, '254,127')
    const first = await save(page)
    assert.equal(first.model.units.lengthUnit, 'mm')
    assert.deepEqual(extents(first.model), [0, 5, 10])
    assert.equal(Object.keys(first.model.faces).length, 1)
    await page.keyboard.press('Control+z')
    assert.equal(Object.keys((await save(page)).model.faces).length, 0)
    await page.keyboard.press('Control+Shift+z')
    assert.deepEqual((await save(page)).model, first.model)
    console.log('Metric rectangle, native download and undo/redo passed')

    const glb = await download(page, () => menu(page, 'Export', 'glTF (.glb)'))
    assert.equal(glb.buffer.toString('ascii', 0, 4), 'glTF')
    const gltf = JSON.parse(glb.buffer.toString('utf8', 20, 20 + glb.buffer.readUInt32LE(12)))
    assert.ok(gltf.nodes.some(node => Math.abs(node.matrix?.[0] - 0.0254) < 1e-7))
    await page.keyboard.press('l')
    await page.mouse.click(420, 400)
    await menu(page, 'New')
    await label(page, '0F').waitFor()
    await page.mouse.click(530, 500)
    await page.keyboard.press('Escape')
    assert.equal(Object.keys((await save(page)).model.edges).length, 0)
    await choose(page, 'Import', 'glTF (.glb, .gltf)', glb)
    await page.getByText(/^Imported "/).first().waitFor()
    const roundtrip = (await save(page)).model
    const [def] = Object.values(roundtrip.componentDefinitions)
    assert.deepEqual(extents(def.geometry), [0, 5, 10])
    assert.equal(Object.keys(def.geometry.faces).length, 2)
    // Disambiguate the next one-face restore from the original rectangle.
    await committed(page, 0, Object.keys(roundtrip.componentInstances)[0])
    console.log('GLB export in meters and re-import at original size passed')

    await choose(page, 'Open…', null, first)
    await label(page, '1F').waitFor()
    await committed(page, 1)
    const stale = await context.newPage()
    await stale.goto(url)
    await label(stale, '1F').waitFor()
    await rectangle(page, 690, 530, '12,13')
    await label(page, '2F').waitFor()
    await menu(page, 'New')
    await label(page, 'Cancel').click()
    await committed(page, 2)
    await rectangle(stale, 280, 310, '14,15')
    await stale.locator('[title^="Another tab changed"]').waitFor()
    const other = await save(stale)
    assert.equal(Object.keys(other.model.faces).length, 2)
    await stale.close()
    const latest = await save(page)
    assert.notDeepEqual(latest.model, other.model)
    await page.reload()
    await label(page, '2F').waitFor()
    assert.deepEqual((await save(page)).model, latest.model)
    console.log('Native reopen, cancel, concurrent tabs, recovery download and reload passed')

    await page.getByRole('button', { name: 'Open Materials', exact: true }).click()
    const editBlue = async () => {
      await page.locator('[title="Blue"]').hover()
      await page.getByRole('button', { name: 'Edit Blue', exact: true }).click()
    }
    const name = page.getByPlaceholder('Material name')
    await editBlue()
    await name.fill('Pending')
    await choose(page, 'Open…', null, first)
    await label(page, '1F').waitFor()
    await name.waitFor({ state: 'hidden' })
    await editBlue()
    assert.equal(await name.inputValue(), 'Blue')
    await name.fill('Ocean')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    assert.equal((await save(page)).model.materials['color-blue'].name, 'Ocean')
    await page.keyboard.press('Control+z')
    assert.equal((await save(page)).model.materials['color-blue'].name, 'Blue')
    console.log('Isolated material previews, explicit commit and undo passed')
  } catch (error) {
    console.error('Page errors', errors)
    console.error(await page.locator('body').innerText().then(t => t.slice(-800)).catch(() => 'Page unavailable'))
    throw error
  } finally {
    await context.close()
  }
})
