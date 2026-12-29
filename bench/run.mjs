import { build } from 'vite'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Session } from 'node:inspector/promises'

// Bundle the same driver against this checkout or a clean baseline archive.
// Native ESM avoids measuring module-loader instrumentation in the hot loops.
const source = resolve(process.env.BENCH_ROOT || '.', 'src')
const output = await mkdtemp('node_modules/.bench-')
try {
  await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    resolve: { alias: { '@': source } },
    build: {
      ssr: 'bench/model.ts',
      outDir: output,
      sourcemap: true,
      rolldownOptions: { output: { entryFileNames: 'model.mjs' } },
    },
  })
  const { run } = await import(pathToFileURL(resolve(output, 'model.mjs')).href)
  const profiler = process.argv.includes('--profile') ? new Session() : null
  if (profiler) {
    profiler.connect()
    await profiler.post('Profiler.enable')
    await profiler.post('Profiler.start')
  }
  try {
    const results = await run({ reopenOnly: process.argv.includes('--reopen') })
    console.log(JSON.stringify(results, null, 2))
  } finally {
    if (profiler) {
      const { profile } = await profiler.post('Profiler.stop')
      profiler.disconnect()
      await mkdir('.profiles', { recursive: true })
      const file = `.profiles/model-${Date.now()}.cpuprofile`
      await writeFile(file, JSON.stringify(profile))
      console.error(`CPU profile saved to ${file}`)
    }
  }
} finally {
  await rm(output, { recursive: true, force: true })
}
