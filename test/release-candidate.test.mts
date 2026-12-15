import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pluginVersion } from '../server/plugin-version.mjs'
import { releaseFiles } from './smoke/fixtures/release-candidate.mts'

test('release declares the exact DSH build used by the plugin and its compatibility matrix', () => {
  const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const manifest = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  const host = manifest.engines.dsh
  assert.match(host, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
  assert.equal(manifest.version, pluginVersion)
  assert.equal(lock.version, pluginVersion)
  assert.equal(lock.packages[''].version, pluginVersion)
  assert.equal(lock.packages[''].engines.dsh, host)
  for (const [name, version] of Object.entries(manifest.devDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(version, host, name)
    assert.equal(lock.packages[`node_modules/${name}`].version, host, name)
  }
  const matrix = read('docs/compatibility.zh-CN.md')
  assert.ok(matrix.includes(`| \`${pluginVersion}\` | \`${host}\` |`))
})

test('release rehearsal includes untracked modules but final verification requires a clean checkout', t => {
  const root = mkdtempSync(join(tmpdir(),'dc-candidate-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git = (...args:string[]) => execFileSync('git',args,{cwd:root})
  git('init','-q')
  mkdirSync(join(root,'server'))
  writeFileSync(join(root,'index.mjs'),'export {}')
  git('add','index.mjs')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture')
  assert.deepEqual(releaseFiles(root,true),{files:['index.mjs'],dirty:false,untracked:0})
  writeFileSync(join(root,'server/new module.mjs'),'export {}')
  writeFileSync(join(root,'server/new module.mts'),'export {}')
  const candidate = releaseFiles(root,false)
  assert.equal(candidate.untracked,1)
  assert.deepEqual(candidate.files.sort(),['index.mjs','server/new module.mjs'])
  assert.throws(()=>releaseFiles(root,true),/clean checkout/)
  git('add','server')
  assert.equal(releaseFiles(root,false).untracked,0)
  assert.throws(()=>releaseFiles(root,true),/clean checkout/)
  rmSync(join(root,'index.mjs'))
  assert.deepEqual(releaseFiles(root,false).files,['server/new module.mjs'])
  assert.throws(()=>releaseFiles(root,true),/clean checkout/)
})
