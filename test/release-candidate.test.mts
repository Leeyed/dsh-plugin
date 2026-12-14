import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { releaseFiles } from './smoke/fixtures/release-candidate.mts'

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
