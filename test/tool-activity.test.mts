import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  appendExecutionText, claudeCommandResult, claudeToolActivity, claudeToolResult, claudeToolTitle,
  commandExecution, completeExecution, toolDiffs, toolErrorText, toolRead, toolSearch,
} from '../server/tool-activity.mjs'

test('Claude background command markers survive split streams and compaction without raw task data', () => {
  const activity = claudeToolActivity('Bash', { command:'fixture', run_in_background:true })
  const result = claudeCommandResult('Bash', {}, { stdout:'', stderr:'', backgroundTaskId:'private-id' })
  assert.deepEqual(activity.execution, { command:'fixture', background:true })
  assert.deepEqual(result, { stdout:'', stderr:'', background:true })
  assert.deepEqual(commandExecution(completeExecution(activity.execution, result)), {
    command:'fixture', stdout:'', stderr:'', background:true,
  })
  assert.deepEqual(commandExecution({command:'foreground',background:'true'}), {command:'foreground'})
})

test('keeps bounded head and tail previews identical for streamed and final tool output', () => {
  const chunks = ['x'.repeat(8191) + '🌱', 'z'.repeat(10_000), 'example failure\n']
  const streamed = chunks.reduce<ReturnType<typeof appendExecutionText>>(
    (previous, chunk) => appendExecutionText(previous, 'output', chunk), undefined,
  )
  const final = commandExecution({ output: chunks.join('') })
  assert.deepEqual(streamed, final)
  assert.deepEqual(commandExecution(streamed), streamed)
  assert.ok(final?.output !== undefined && final.outputTail !== undefined)
  assert.equal(final.output.length, 8191)
  assert.equal(final.outputTail.length, 8192)
  assert.ok(final.outputTail.endsWith('example failure\n'))
  assert.equal(final.outputTruncated, true)
})

test('preview copies preserve UTF-16 code units and avoid splitting boundary pairs', () => {
  const front = '\ud800x\u4e2d'.padEnd(8191,'a')
  const back = 'x\udfff'.padStart(8191,'b')
  const text = front + '\ud83d\ude00' + 'z'.repeat(20000) + '\ud83d\ude00' + back
  const expected = {output:front,outputTail:back,outputTruncated:true}
  assert.deepEqual(commandExecution({output:text}),expected)
  assert.deepEqual(appendExecutionText(undefined,'output',text),expected)
  assert.deepEqual(appendExecutionText({output:front},'output',text.slice(front.length)),expected)
  assert.equal(claudeToolTitle('Bash',{command:text}),'Bash: '+front.slice(0,80))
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

test('Claude Read keeps whole-result numbering and counts past the preview window', () => {
  const numbered = Array.from({length:250},(_,i)=>`${i+101}\trow ${i}`).join('\r\n')
  const read = (content:string) => claudeToolResult('Read',{offset:5},{content}).read
  assert.equal(read(numbered)?.totalLines,350)
  assert.deepEqual(read(numbered)?.lines.at(-1),{number:300,text:'row 199'})
  const mixed = read(numbered+'\rplain')
  assert.equal(mixed?.totalLines,255)
  assert.deepEqual(mixed?.lines[0],{number:5,text:'101\trow 0'})
  const structured = claudeToolResult('Read',{offset:5},{},{file:{content:numbered+'\r\n\r\n'}}).read
  assert.equal(structured?.totalLines,251)
  assert.equal(structured?.lines.length,200)
  assert.deepEqual(structured?.lines.at(-1),{number:204,text:'300\trow 199'})
  assert.deepEqual(read('0\tignored\n7\tkept')?.lines,[{number:7,text:'kept'}])
  assert.deepEqual(claudeToolResult('Read',{},{},{file:{content:'\n'}}).read?.lines,[{number:1,text:''}])
})

test('Claude search keeps file order, late hits in earlier groups and exact totals', () => {
  const content = ['first:1:start',...Array.from({length:125},(_,i)=>`path-${i}:2:text`),'first:3:last'].join('\n')
  const search = claudeToolResult('Grep',{},{content}).search
  assert.ok(search?.kind === 'matches')
  assert.equal(search.total,127)
  assert.equal(search.truncated,true)
  assert.equal(search.files.length,99)
  assert.equal(search.files.at(-1)?.path,'path-97')
  assert.deepEqual(search.files[0].matches,[{lineNumber:1,line:'start'},{lineNumber:3,line:'last'}])
  const structured = claudeToolResult('Grep',{},{},{mode:'content',content:'p:1:x\n'.repeat(250),numLines:1}).search
  assert.ok(structured?.kind === 'matches')
  assert.equal(structured.total,250)
  assert.equal(structured.files[0].matches.length,100)
  for (const name of ['Grep','Glob']) {
    const paths = claudeToolResult(name,{},{content:'bad\0path\n\n'+ '  path  \r\n'.repeat(250)}).search
    assert.ok(paths?.kind === 'paths')
    assert.equal(paths.paths.length,100)
    assert.equal(paths.total,251)
    assert.equal(paths.truncated,true)
  }
})
