import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { claudePlanPath, readClaudePlanText } from '../server/claude-plan-file.mts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dc-claude-plan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'workspace')
  const plans = join(cwd, '.claude', 'plans')
  const configDir = join(cwd, 'config')
  const env = { HOME: join(dir, 'home'), CLAUDE_CONFIG_DIR: 'config' }
  mkdirSync(plans, { recursive: true })
  mkdirSync(join(configDir, 'plans'), { recursive: true })
  return { dir, cwd, plans, configDir, env }
}

test('Claude plan paths are confined to the workspace and selected config plan roots', t => {
  const { cwd, plans, configDir, env } = fixture(t)
  assert.deepEqual(claudePlanPath(cwd, env, '.claude/plans/nested/plan.MD'), {
    target: join(plans, 'nested', 'plan.MD'), root: [cwd, join('.claude', 'plans')],
  })
  const configPlan = join(configDir, 'plans', 'plan.md')
  assert.deepEqual(claudePlanPath(cwd, env, configPlan), { target: configPlan, root: [configDir, 'plans'] })
  const homeConfig = join(env.HOME, '.claude')
  const homePlan = join(homeConfig, 'plans', 'plan.md')
  assert.deepEqual(claudePlanPath(cwd, { HOME: env.HOME }, homePlan), { target: homePlan, root: [homeConfig, 'plans'] })
  for (const candidate of [homePlan, '.claude/plans/../outside.md', '.claude/plans-extra/plan.md', 'config/plans-extra/plan.md', '.claude/plans/plan.txt', null]) {
    assert.equal(claudePlanPath(cwd, env, candidate), undefined, String(candidate))
  }
})

test('Claude plan roots follow platform path casing while rejecting sibling directories', t => {
  const { cwd, plans, env } = fixture(t)
  writeFileSync(join(plans, 'plan.md'), 'workspace')
  const candidate = join(cwd, '.CLAUDE', 'PLANS', 'plan.md')
  if (process.platform === 'win32') {
    assert.equal(readClaudePlanText(cwd, env, undefined, candidate), 'workspace')
  } else {
    assert.equal(claudePlanPath(cwd, env, candidate), undefined)
  }
  assert.equal(claudePlanPath(cwd, env, '.CLAUDE/PLANS-extra/plan.md'), undefined)
})

test('Claude plan reads allow in-root symlinks but reject escapes and non-files', t => {
  const { dir, cwd, plans, env } = fixture(t)
  const inside = join(plans, 'inside.md')
  const outside = join(dir, 'outside.md')
  writeFileSync(inside, 'inside')
  writeFileSync(outside, 'outside')
  symlinkSync(inside, join(plans, 'inside-link.md'), 'file')
  symlinkSync(outside, join(plans, 'outside-link.md'), 'file')
  symlinkSync(dir, join(plans, 'outside-dir'), 'dir')
  mkdirSync(join(plans, 'directory.md'))

  assert.equal(readClaudePlanText(cwd, env, undefined, join(plans, 'inside-link.md')), 'inside')
  for (const candidate of ['outside-link.md', 'outside-dir/outside.md', 'directory.md', 'missing.md']) {
    assert.equal(readClaudePlanText(cwd, env, undefined, join(plans, candidate)), '', candidate)
  }
})

test('Claude plan input uses inline text, then planFilePath, filePath, and fallback', t => {
  const { cwd, plans, env } = fixture(t)
  const planFilePath = join(plans, 'preferred.md')
  const filePath = join(plans, 'secondary.md')
  const fallbackPath = join(plans, 'fallback.md')
  writeFileSync(planFilePath, ' preferred\n')
  writeFileSync(filePath, 'secondary')
  writeFileSync(fallbackPath, 'fallback')

  assert.equal(readClaudePlanText(cwd, env, { plan: ' inline\n', planFilePath, filePath }, fallbackPath), 'inline')
  assert.equal(readClaudePlanText(cwd, env, { plan: ' \n', planFilePath, filePath }, fallbackPath), 'preferred')
  assert.equal(readClaudePlanText(cwd, env, { planFilePath: ' ', filePath }, fallbackPath), 'secondary')
  assert.equal(readClaudePlanText(cwd, env, { planFilePath: false, filePath: '' }, fallbackPath), 'fallback')
  assert.equal(readClaudePlanText(cwd, env, { planFilePath: 'outside.md', filePath }, fallbackPath), '')
})

test('Claude plan text is capped at 64 KiB for files and 64 Ki code units for inline input', t => {
  const { cwd, plans, env } = fixture(t)
  const limit = 64 * 1024
  const text = '\u00e9'.repeat(limit)
  const planPath = join(plans, 'large.md')
  writeFileSync(planPath, text)

  assert.equal(readClaudePlanText(cwd, env, undefined, planPath), text.slice(0, limit / 2))
  assert.equal(readClaudePlanText(cwd, env, { plan: ' ' + text }, planPath), text.slice(0, limit - 1))
})
