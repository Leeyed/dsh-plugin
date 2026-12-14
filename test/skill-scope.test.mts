import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { readSkillContent, saveSkill } from '../server/shared-assets.mjs'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'dc-skill-scope-'))
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    const previous = process.env[key]
    delete process.env[key]
    t.after(() => { if (previous !== undefined) process.env[key] = previous })
  }
  t.after(() => rmSync(home, {recursive:true, force:true}))
  return {home, dshHome:join(home,'.dsh'), name:'multi-file'}
}

for (const engine of ['claude','agy','codex','dsh']) {
  for (const edit of [false,true]) {
    test(`narrowing to ${engine} retains bundled scripts and references (editing: ${edit})`, t => {
      const options = fixture(t)
      const shared = engine === 'claude' || engine === 'agy'
      const pool = shared ? 'canonical' : 'scoped'
      const start = saveSkill({...options, isNew:true, content:'original', engines:shared ? undefined : [engine,'agy']})
      const initialDir = dirname(start.path)
      for (const folder of ['scripts','references']) {
        mkdirSync(join(initialDir,folder))
        writeFileSync(join(initialDir,folder,'data'),folder)
      }
      const saved = saveSkill({...options, engines:[engine], ...(edit && {content:'updated'})})
      const destination = dirname(saved.path)
      assert.equal(lstatSync(destination).isSymbolicLink(), false)
      assert.equal(readFileSync(saved.path,'utf8'),edit ? 'updated' : 'original')
      for (const folder of ['scripts','references']) {
        assert.equal(readFileSync(join(destination,folder,'data'),'utf8'),folder)
      }
      assert.ok(saved.backupDir)
      assert.equal(readFileSync(join(saved.backupDir,pool,'SKILL.md'),'utf8'),'original')
      assert.equal(existsSync(initialDir),false)
    })
  }
}

test('conflicting skill moves require a current source before changing files or expanding legacy links', t => {
  const options = fixture(t)
  const pool = join(options.home, '.agents', 'skills')
  const legacy = join(options.home, '.claude', 'skills')
  const local = join(options.home, '.codex', 'skills', options.name)
  mkdirSync(join(pool, options.name), { recursive: true })
  mkdirSync(dirname(legacy), { recursive: true })
  symlinkSync(pool, legacy, 'junction')
  mkdirSync(local, { recursive: true })
  const sharedFile = join(pool, options.name, 'SKILL.md')
  writeFileSync(sharedFile, 'shared')
  writeFileSync(join(local, 'SKILL.md'), 'local')
  writeFileSync(join(local, 'script'), 'local bundle')
  assert.equal(readSkillContent(options).hasConflict, true)
  for (const sourceEngine of [undefined, 'agy', 'claude']) {
    assert.throws(() => saveSkill({ ...options, sourceEngine, engines: ['codex'] }), { status: 409 })
    assert.equal(readFileSync(sharedFile, 'utf8'), 'shared')
    assert.equal(readFileSync(join(local, 'SKILL.md'), 'utf8'), 'local')
    assert.equal(lstatSync(legacy).isSymbolicLink(), true)
    assert.equal(existsSync(options.dshHome), false)
  }
  const saved = saveSkill({ ...options, sourceEngine: 'codex', engines: ['agy'] })
  assert.equal(readFileSync(saved.path, 'utf8'), 'local')
  assert.equal(readFileSync(join(dirname(saved.path), 'script'), 'utf8'), 'local bundle')
  assert.ok(saved.backupDir)
  assert.equal(readFileSync(join(saved.backupDir, 'canonical', 'SKILL.md'), 'utf8'), 'shared')
})

test('a vanished source cannot fall back to another skill even after a conflict disappears', t => {
  const options = fixture(t)
  const kept = saveSkill({ ...options, isNew: true, content: 'kept', engines: ['codex'] })
  const stale = { ...options, sourceEngine: 'agy' }
  assert.throws(() => readSkillContent(stale), { status: 409 })
  assert.throws(() => saveSkill({ ...stale, content: 'stale', engines: ['codex'] }), { status: 409 })
  assert.equal(readFileSync(kept.path, 'utf8'), 'kept')
})

test('identical markdown does not discard a different local bundle without a backup', t => {
  const options = fixture(t)
  const kept = saveSkill({...options,isNew:true,content:'same',engines:['claude']})
  writeFileSync(join(dirname(kept.path),'script'),'first')
  const other = join(options.home,'.gemini','config','skills',options.name)
  mkdirSync(other,{recursive:true})
  writeFileSync(join(other,'SKILL.md'),'same')
  writeFileSync(join(other,'script'),'second')
  const saved = saveSkill({...options,engines:['claude']})
  assert.equal(readFileSync(join(dirname(saved.path),'script'),'utf8'),'first')
  assert.equal(existsSync(other),false)
  assert.ok(saved.backupDir)
  assert.equal(readFileSync(join(saved.backupDir,'agy','script'),'utf8'),'second')
})

test('missing SKILL.md fails before removing the selected engine link', t => {
  const options = fixture(t)
  const start = saveSkill({...options,isNew:true,content:'original'})
  const link = join(options.home,'.claude','skills',options.name)
  rmSync(start.path)
  assert.throws(() => saveSkill({...options,engines:['claude']}), {status:400})
  assert.equal(realpathSync(link),realpathSync(dirname(start.path)))
})
