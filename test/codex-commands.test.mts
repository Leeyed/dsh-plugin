import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCodexCommand, type CodexCommand } from '../server/codex-commands.mts'

test('parses supported Codex commands and preserves their payloads', () => {
  const longSha = 'a'.repeat(64)
  const cases: [string, CodexCommand][] = [
    [' \t/compact\n', { name: 'compact' }],
    ['/mcp', { name: 'mcp' }],
    ['/goal', { name: 'goal', action: 'get' }],
    ['/goal pause ', { name: 'goal', action: 'set', status: 'paused' }],
    ['/goal\tclear', { name: 'goal', action: 'clear' }],
    ['/goal set \n first line\nsecond line  ', { name: 'goal', action: 'set', objective: 'first line\nsecond line', status: 'paused' }],
    ['/review', { name: 'review', target: { type: 'uncommittedChanges' } }],
    ['/review uncommitted', { name: 'review', target: { type: 'uncommittedChanges' } }],
    ['/review base\tfeature/topic', { name: 'review', target: { type: 'baseBranch', branch: 'feature/topic' } }],
    ['/review commit AbCd', { name: 'review', target: { type: 'commit', sha: 'AbCd' } }],
    [`/review commit ${longSha}`, { name: 'review', target: { type: 'commit', sha: longSha } }],
    ['/review custom\n first line\nsecond line ', { name: 'review', target: { type: 'custom', instructions: 'first line\nsecond line' } }],
    ['/review inspect  changes', { name: 'review', target: { type: 'custom', instructions: 'inspect  changes' } }],
  ]
  for (const [text, expected] of cases) assert.deepEqual(parseCodexCommand(text), expected, text)
})

test('rejects invalid arguments with the original errors', () => {
  const goalError = 'Use /goal, /goal set <objective>, /goal pause, or /goal clear. Automatic execution is not available here.'
  const baseError = 'Use /review base <branch> with one branch name'
  const commitError = 'Use /review commit <sha> with a commit hash'
  const cases = [
    ['/compact extra', '/compact does not accept arguments'],
    ['/mcp extra', '/mcp does not accept arguments'],
    ['/goal resume', goalError],
    ['/goal set \t ', goalError],
    ['/goal pause extra', goalError],
    ['/review uncommitted extra', 'Use /review uncommitted without additional arguments'],
    ['/review base', baseError],
    ['/review base -branch', baseError],
    ['/review base two branches', baseError],
    ['/review commit abc', commitError],
    ['/review commit abcG', commitError],
    [`/review commit ${'a'.repeat(65)}`, commitError],
    ['/review custom', 'Use /review custom <instructions>'],
  ] as const
  for (const [text, message] of cases) assert.throws(() => parseCodexCommand(text), { name: 'Error', message }, text)
})

test('rejects attachments before validating command arguments', () => {
  for (const name of ['compact', 'mcp', 'goal', 'review']) {
    assert.throws(() => parseCodexCommand(`/${name} extra`, 1), { name: 'Error', message: `/${name} does not accept attachments` })
  }
})

test('does not match ordinary text, unknown commands, or command prefixes', () => {
  for (const text of ['', ' \n', 'please /review', '/unknown', '/goalkeeper', '/review: base main', '/MCP']) {
    assert.equal(parseCodexCommand(text), undefined, text)
    assert.equal(parseCodexCommand(text, 1), undefined, text)
  }
})
