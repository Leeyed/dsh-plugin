// Synthetic JSONL only. Track responsiveness separately from elapsed time.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { history } from '../../engines/agy-history.mjs'

async function measure(file: string, remoteId: string, count: number, lastLength: number) {
  global.gc?.()
  const start = performance.now()
  let last = start, maxGapMs = 0
  const sample = () => {
    const now = performance.now()
    maxGapMs = Math.max(maxGapMs,now - last)
    last = now
  }
  const timer = setInterval(sample,1)
  try {
    const rows = await history.messages({remoteId,file})
    sample()
    assert.equal(rows.length,count)
    assert.equal(rows.at(-1)?.text.length,lastLength)
    console.log({rows:rows.length,lastLength,ms:last-start,maxGapMs})
  } finally { clearInterval(timer) }
}

const dir = await mkdtemp(join(tmpdir(),'direct-chat-agy-read-'))
try {
  const remoteId = randomUUID(), file = join(dir,'conversation_summaries.db')
  const logs = join(dir,'brain',remoteId,'.system_generated','logs')
  await mkdir(logs,{recursive:true})
  const path = join(logs,'transcript_full.jsonl')
  const turn = JSON.stringify({type:'USER_INPUT',content:'request'}) + '\n' +
    JSON.stringify({type:'PLANNER_RESPONSE',content:'response',extra:'x'.repeat(16384)}) + '\n'
  await writeFile(path,turn.repeat(3072))
  await measure(file,remoteId,6144,'response'.length)
  for (const mib of [1,8,32]) {
    const size = mib * 1024 ** 2
    await writeFile(path,JSON.stringify({type:'PLANNER_RESPONSE',content:'x'.repeat(size)}) + '\n')
    await measure(file,remoteId,1,size)
  }
} finally { await rm(dir,{recursive:true,force:true}) }
