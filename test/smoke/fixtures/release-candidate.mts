import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function releaseFiles(repo: string, requireClean: boolean) {
  const dirty = execFileSync('git',['--no-optional-locks','status','--porcelain','--untracked-files=normal'],{cwd:repo}).length > 0
  if (requireClean && dirty) throw new Error('Final release verification requires a clean checkout')
  const paths = execFileSync('git',['ls-files','-cot','--exclude-standard','-z','--','package.json','cordis.patch.yml',
    'index.mjs','registry.mjs','ui/client.js','engines/*.d.mts','engines/*.mjs','server/*.mjs','shared/*.mjs','locale/*.json'],{cwd:repo,encoding:'utf8'})
  const entries = paths.split('\0').filter(Boolean)
  const untracked = entries.filter(entry=>entry.startsWith('? ')).length
  const files = entries.map(entry=>entry.slice(2)).filter(file=>existsSync(join(repo,file)))
  return {files,dirty,untracked}
}

// Keep both the HTTP upgrade drill and the DSH host outside the repo's node_modules.
export async function stageRelease(candidate: string) {
  const repo = fileURLToPath(new URL('../../../',import.meta.url))
  const {files,dirty,untracked} = releaseFiles(repo,process.argv.includes('--require-clean'))
  if (dirty) console.warn(`Working-tree rehearsal only: ${untracked} untracked runtime files. Repeat with --require-clean before release.`)
  await mkdir(candidate)
  for (const file of files) {
    const source = join(repo,file)
    const info = await lstat(source)
    assert.ok(info.isFile() && info.size>0,file)
    await mkdir(dirname(join(candidate,file)),{recursive:true})
    await copyFile(source,join(candidate,file))
  }
  for (const file of ['package.json','index.mjs','registry.mjs','server/session-pet.mjs','cordis.patch.yml','ui/client.js',
    'engines/types.d.mts','engines/registry-types.d.mts','locale/en.json','locale/zh.json','locale/session-pet/en.json','locale/session-pet/zh.json']) {
    assert.ok(files.includes(file),file)
  }
  return files.length
}
