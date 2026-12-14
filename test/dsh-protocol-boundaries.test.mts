import assert from 'node:assert/strict'
import { basename, resolve } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'

const adapters = [
  { entry: 'agy-dsh-gemini', foreign: /^(claude|codex)-/ },
  { entry: 'claude-dsh-messages', foreign: /^(agy|gemini|codex)-/ },
  { entry: 'codex-dsh-responses', foreign: /^(agy|gemini|claude)-/ },
]
for (const { entry, foreign } of adapters) {
  test(`${entry} does not transitively import another wire adapter`, async () => {
    const { metafile } = await build({ entryPoints: [resolve(import.meta.dirname, `../server/${entry}.mjs`)],
      bundle: true, packages: 'external', platform: 'node', format: 'esm', write: false, metafile: true })
    assert.deepEqual(Object.keys(metafile.inputs).filter(path => foreign.test(basename(path))), [])
  })
}
