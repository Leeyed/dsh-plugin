import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  appendExecutionText, claudeToolActivity, claudeToolResult, claudeToolTitle,
  commandExecution, completeExecution, toolDiffs, toolErrorText, toolRead, toolSearch,
} from '../server/tool-activity.mjs'

test('keeps bounded head and tail previews identical for streamed and final tool output', () => {
  const chunks = ['x'.repeat(8191) + '🌱', 'z'.repeat(10_000), 'example failure\n']
  const streamed = chunks.reduce((previous, chunk) => appendExecutionText(previous, 'output', chunk), undefined)
  const final = commandExecution({ output: chunks.join('') })
  assert.deepEqual(streamed, final)
  assert.deepEqual(commandExecution(streamed), streamed)
  assert.equal(final.output.length, 8191)
  assert.equal(final.outputTail.length, 8192)
  assert.ok(final.outputTail.endsWith('example failure\n'))
  assert.equal(final.outputTruncated, true)
})

test('replaces the live preview with the final native streams and keeps the command and input', () => {
  const live = commandExecution({ command: 'echo fixture', input: 'stdin', output: 'x'.repeat(20_000) })
  const result = commandExecution({ stdout: '', stderr: 'example failure', exitCode: 1, env: { SECRET: 'fixture' } })
  assert.deepEqual(completeExecution(live, result), {
    command: 'echo fixture', input: 'stdin', stdout: '', stderr: 'example failure', exitCode: 1,
  })
})

test('derives Claude Read, Write, Edit, MultiEdit, Glob, and Grep activities and titles', () => {
  assert.deepEqual(claudeToolActivity('Glob', { pattern: '**/*.mjs', path: 'src' }), {
    kind: 'search',
    locations: [{ path: 'src' }],
  })
  assert.equal(claudeToolTitle('Glob', { pattern: '**/*.mjs' }), 'Glob: **/*.mjs')
  assert.equal(claudeToolTitle('WebFetch', { url: 'https://example.test' }), 'WebFetch: https://example.test')

  assert.deepEqual(claudeToolActivity('Edit', { file_path: 'a.ts', old_string: 'old', new_string: 'new' }), {
    kind: 'edit',
    locations: [{ path: 'a.ts' }],
    diffs: [{ path: 'a.ts', oldText: 'old', newText: 'new' }],
  })

  assert.deepEqual(claudeToolActivity('MultiEdit', {
    file_path: 'b.ts',
    edits: [
      { old_string: 'one', new_string: 'two' },
      { old_string: '', new_string: 'added' },
    ],
  }), {
    kind: 'edit',
    locations: [{ path: 'b.ts' }],
    diffs: [
      { path: 'b.ts', oldText: 'one', newText: 'two' },
      { path: 'b.ts', oldText: null, newText: 'added' },
    ],
  })
})

test('extracts structured Claude Read, Write update, Search, and error results safely', () => {
  assert.deepEqual(claudeToolResult('Read', { file_path: 'src/a.ts', offset: 10 }, {
    content: '    10→const a = 1\n    11→const b = 2\n<system-reminder>ignore</system-reminder>',
  }), {
    read: {
      label: 'src/a.ts',
      lines: [
        { number: 10, text: 'const a = 1' },
        { number: 11, text: 'const b = 2' },
      ],
      totalLines: 11,
    },
  })

  assert.deepEqual(claudeToolResult('Read', { file_path: 'src/b.ts' }, {}, {
    type: 'text',
    file: { filePath: 'src/b.ts', content: 'line1\nline2\n', startLine: 5, totalLines: 40 },
  }), {
    read: {
      label: 'src/b.ts',
      lines: [
        { number: 5, text: 'line1' },
        { number: 6, text: 'line2' },
      ],
      totalLines: 40,
    },
  })

  assert.deepEqual(claudeToolResult('Write', { file_path: 'a.ts', content: 'new' }, {}, {
    type: 'update', filePath: 'a.ts', originalFile: 'old', content: 'new',
  }), {
    diffs: [{ path: 'a.ts', oldText: 'old', newText: 'new' }],
  })

  assert.deepEqual(claudeToolResult('Glob', { pattern: '*.mjs' }, {}, {
    filenames: ['a.mjs', 'b.mjs'], numFiles: 12, truncated: true,
  }), {
    search: { kind: 'paths', paths: ['a.mjs', 'b.mjs'], total: 12, truncated: true },
  })

  assert.deepEqual(claudeToolResult('Grep', { pattern: 'foo' }, {}, {
    mode: 'content', content: 'src/a.ts:3:const foo = 1\nsrc/a.ts:8:return foo', numLines: 2,
  }), {
    search: {
      kind: 'matches',
      files: [{ path: 'src/a.ts', matches: [{ lineNumber: 3, line: 'const foo = 1' }, { lineNumber: 8, line: 'return foo' }] }],
      total: 2,
      truncated: false,
    },
  })

  assert.deepEqual(claudeToolResult('Edit', { file_path: 'a.ts' }, {
    is_error: true,
    content: '<tool_use_error>String to replace not found in file</tool_use_error>',
  }), {
    error: 'String to replace not found in file',
  })

  assert.equal(toolDiffs([{ path: '', newText: 'x' }]), undefined)
  assert.equal(toolRead({ lines: [], totalLines: -1 }), undefined)
  assert.equal(toolSearch({ kind: 'paths', paths: ['a', 'b'], total: 1 })?.total, 2)
  assert.equal(toolErrorText('  <tool_use_error>Boom</tool_use_error>  '), 'Boom')
})
