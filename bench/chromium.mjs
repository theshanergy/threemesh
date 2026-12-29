import { chromium } from 'playwright-core'
import { build, preview } from 'vite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve(process.env.BENCH_ROOT ?? '.')

// Reuse the project's console hooks in a benchmark-only build. The UI smoke
// test uses the ordinary release build with all hooks removed.
const instrument = {
  name: 'bench:enable-console-hooks',
  enforce: 'pre',
  transform(code, id) {
    if (id !== join(root, 'src/main.tsx')) return
    assert.match(code, /if \(import\.meta\.env\.DEV\)/)
    return `import * as THREE from 'three'; globalThis.__benchThree = THREE;\n` +
      `import * as storage from './store/persistStorage'; globalThis.__benchStorage = storage;\n` +
      code.replace('if (import.meta.env.DEV)', 'if (true)')
  },
}

export async function withBrowser(check, { hooks = false } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'threemesh-browser-'))
  let server, launcher, browser
  try {
    const outDir = join(scratch, 'dist')
    const config = { root, logLevel: 'error', build: { outDir, emptyOutDir: true } }
    // Keep function names in diagnostic CPU profiles only.
    if (hooks && process.env.ASSET_PROFILE) config.build.minify = false
    await build({ ...config, plugins: hooks ? [instrument] : [] })
    server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, open: false } })
    const url = server.resolvedUrls.local[0]
    console.error(`[${new Date().toISOString()}] preview pid=${process.pid} url=${url} dir=${outDir}`)
    launcher = await chromium.launchServer({
      executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
      chromiumSandbox: true,
      headless: true,
      args: process.env.SOFTWARE_GL === '1' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
        : process.env.HARDWARE_GL === '1' ? ['--enable-gpu', '--use-angle=gl'] : [],
    })
    const proc = launcher.process()
    console.error(`[${new Date().toISOString()}] chrome pid=${proc.pid} ${proc.spawnargs.find(arg => arg.startsWith('--user-data-dir='))}`)
    browser = await chromium.connect(launcher.wsEndpoint())
    const errors = []
    const newContext = async () => {
      const context = await browser.newContext({ viewport: { width: 1024, height: 720 }, acceptDownloads: true })
      context.on('page', page => {
        page.on('pageerror', error => errors.push(error.stack ?? String(error)))
        page.on('crash', () => errors.push('Renderer crashed'))
      })
      await context.route('**/*', route => {
        const src = new URL(route.request().url())
        if (src.origin === new URL(url).origin || ['data:', 'blob:'].includes(src.protocol)) return route.continue()
        errors.push('Unexpected non-local request to ' + src.origin)
        return route.abort()
      })
      return context
    }
    const result = await check({ browser, newContext, url, scratch, errors })
    assert.deepEqual(errors, [])
    return result
  } finally {
    try {
      await browser?.close()
    } finally {
      try {
        // close() on a remote connection only disconnects the Playwright
        // client. The server owns the process and its temporary profile.
        await launcher?.close()
      } finally {
        await server?.close()
        await rm(scratch, { recursive: true, force: true })
        console.error(`[${new Date().toISOString()}] preview and browser closed`)
      }
    }
  }
}
