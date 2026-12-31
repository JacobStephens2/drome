// Imports a TypeScript module (and what it imports) into a Node test.
import { build } from 'esbuild'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = join(dirname(fileURLToPath(import.meta.url)), '../../src')

/** `path` is relative to web/src, e.g. 'views/slots.ts'. */
export async function load(path) {
  const built = await build({
    entryPoints: [join(src, path)],
    bundle: true,
    write: false,
    outdir: '/out',
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    define: { __PREVIEW__: 'false', __OFFLINE__: 'false', __CORE_GZ__: '""', __CORE_WASM__: '""' },
  })
  const js = built.outputFiles.find((file) => file.path.endsWith('.js')).text
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}
