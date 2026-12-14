import assert from 'node:assert/strict'
import test from 'node:test'
import { soleForegroundJob, transcriptJobs } from './transcript-jobs.mts'

test('turn cancellation cannot target an unrelated, parallel, finished or detached command', () => {
  const job = { toolCallId:'current', kind:'execute', status:'in_progress' }
  assert.equal(soleForegroundJob([job], 'current'), true)
  assert.equal(soleForegroundJob([job], 'old'), false)
  assert.equal(soleForegroundJob([job, {...job,toolCallId:'other'}], 'current'), false)
  assert.equal(soleForegroundJob([{...job,status:'completed'}], 'current'), false)
  assert.equal(soleForegroundJob([{...job,execution:{background:true}}], 'current'), false)
  assert.equal(soleForegroundJob([{...job,execution:{output:'Running as a background task'}}], 'current'), false)
})

test('a new viewer recovers pending commands from saved messages without importing unrelated work', () => {
  const job = { toolCallId:'pending', kind:'execute', status:'in_progress' }
  const read = { toolCallId:'read', kind:'read', status:'in_progress' }
  const done = { ...job, toolCallId:'done', status:'completed' }
  const row = { role:'assistant', activityRef:'ref', tools:[job,read,done] }
  assert.deepEqual([...transcriptJobs([], [row]).values()], [job])
})

test('a folded snapshot settles a live job without losing its output or importing unrelated jobs', () => {
  const live = { toolCallId:'job', kind:'execute', status:'in_progress', execution:{ command:'fixture', output:'result' } }
  const finished = { ...live, status:'completed', execution:{ ...live.execution, exitCode:0 } }
  const running = transcriptJobs([live], [])
  const seen = transcriptJobs([finished], [], running)
  const row = { role:'assistant', activityRef:'ref', tools:[{ toolCallId:'job', status:'completed' }] }
  assert.deepEqual(transcriptJobs([], [row], seen).get('job'), finished)
  assert.equal(transcriptJobs([], [row], running).get('job')?.status, 'completed')
  assert.equal(transcriptJobs([], [row]).size, 0)
  assert.equal(transcriptJobs([], [], seen).size, 0)
  const background = { ...finished, execution:{ ...finished.execution, background:true } }
  assert.equal(transcriptJobs([], [{ ...row, tools:[background] }]).get('job'), background)
})
