import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify, stripVTControlCharacters } from 'node:util'
import assert from 'node:assert/strict'
import { engine } from '../../engines/codex.mjs'
import { startCodex } from '../../server/codex-driver.mjs'
import { terminalResumeCommand } from '../../server/terminal-resume.mjs'
import { sendFixtureResponse } from './fixtures/responses-event.mts'
const pty = process.argv.includes('--pty')
assert.equal(process.platform, 'linux')
assert.ok(Object.values(networkInterfaces()).flat().every(address => address?.internal), 'Use a loopback-only network namespace')
if (pty) {
  // Use ./test/smoke/codex-pty-sandbox.mts; never run PTY checks against the host daemon.
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'PTY smoke requires a loopback-only network namespace')
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
  for (const path of ['/home', '/run', '/tmp']) assert.ok(mounts.some(line => line.split(' ')[4] === path &&
    line.split(' - ')[1]?.startsWith('tmpfs ')), `Mount ${path} as tmpfs before running the PTY smoke`)
  assert.equal(process.env.HOME, '/home/fixture')
  assert.equal(tmpdir(), process.env.HOME, 'Use the sandbox HOME as TMPDIR for Codex helper aliases')
  assert.equal(process.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/no-session-bus')
}
const exec = promisify(execFile)
const root=mkdtempSync(join(tmpdir(),'dchat-native-roundtrip-')), cwd=join(root,'work'), home=join(root,'home')
mkdirSync(cwd); mkdirSync(home)
const expiredLogin = process.argv.includes('--expired-login')
let refreshAttempts = 0
type Input = {role?: string; content?: {text?: string}[]}
const requests: {path:string; input:Input[]}[] = []
const web=createServer(async(req,res)=>{
  if (req.url === '/fixture-refresh') {
    refreshAttempts++
    res.writeHead(401,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'refresh_token_expired'}}))
    return
  }
  if (!req.url?.endsWith('/responses')) {res.writeHead(404).end();return}
  if (expiredLogin && req.headers.authorization !== 'Bearer fixture-provider-key') {res.writeHead(403).end();return}
  let body='';for await (const chunk of req) body+=chunk
  const {input}: {input:Input[]} = JSON.parse(body)
  requests.push({path: req.url, input})
  const history=JSON.stringify(input)
  const resumed=history.includes('CHECK_SECOND_TURN')
  const text=req.url.startsWith('/alt/') ? (history.includes('EXTERNAL_AFTER_SWITCH') && history.includes('ALT_ADAPTER_OK') ? 'ALT_EXTERNAL_OK' : history.includes('CHECK_SECOND_REPLY_OK') ? 'ALT_ADAPTER_OK' : 'MISSING_HISTORY') : resumed && history.includes('CHECK_FIRST_REPLY') ? 'CHECK_SECOND_REPLY_OK' : resumed ? 'MISSING_HISTORY' : 'CHECK_FIRST_REPLY'
  sendFixtureResponse(res,text)
})
await new Promise<void>((ok,no)=>web.once('error',no).listen(0,'127.0.0.1',ok))
const address = web.address()
assert.ok(address && typeof address === 'object')
const env: NodeJS.ProcessEnv={HOME:home,CODEX_HOME:home,PATH:process.env.PATH,NO_PROXY:'127.0.0.1',LANG:'C.UTF-8'}
if (pty) env.TERM = 'xterm-256color'
if (expiredLogin) {
  const jwt = ['{"alg":"none"}', JSON.stringify({exp:1,sub:'fixture','https://api.openai.com/auth':{chatgpt_account_id:'fixture-account',chatgpt_plan_type:'plus'}})].map(part=>Buffer.from(part).toString('base64url')).join('.')+'.fixture'
  writeFileSync(join(home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{id_token:jwt,access_token:jwt,refresh_token:'fixture-refresh',account_id:'fixture-account'},last_refresh:'2000-01-01T00:00:00Z'}),{mode:0o600})
  Object.assign(env,{CODEX_REFRESH_TOKEN_URL_OVERRIDE:`http://127.0.0.1:${address.port}/fixture-refresh`,FIXTURE_PROVIDER_KEY:'fixture-provider-key',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1'})
}
for(const k of Object.keys(process.env)) if(!(k in env)) delete process.env[k]
Object.assign(process.env,env)
const tuiConfig = pty ? `cli_auth_credentials_store="file"
check_for_update_on_startup=false
web_search="disabled"
[analytics]
enabled=false
[features]
plugins=false
remote_models=false
[projects.${JSON.stringify(cwd)}]
trust_level="trusted"
` : ''
writeFileSync(home+'/config.toml',`model="gpt-5"\nmodel_provider="localtest"\n${tuiConfig}[model_providers.localtest]\nname="localtest"\nbase_url="http://127.0.0.1:${address.port}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`)
let a: Awaited<ReturnType<typeof startCodex>> | null = null
if (expiredLogin) appendFileSync(home+'/config.toml','env_key="FIXTURE_PROVIDER_KEY"\n')
appendFileSync(home+'/config.toml',`\n[model_providers.alt]\nname="alt"\nbase_url="http://127.0.0.1:${address.port}/alt/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`)
if (expiredLogin) appendFileSync(home+'/config.toml','env_key="FIXTURE_PROVIDER_KEY"\n')

async function sidebarPty(id: string, provider: string | null, previous: string[], prompt: string, reply: string, earlier: string[] = []) {
  assert.equal(typeof engine.prepareTerminalResume, 'function', 'The PTY smoke requires the production prepareTerminalResume API')
  const prepared = await engine.prepareTerminalResume()
  const command = terminalResumeCommand(prepared, {remoteId:id, modelProvider:provider ?? undefined}, provider ? `provider:${provider}` : 'default')
  assert.equal(command, `codex resume --no-daemon ${provider ? `-c "model_provider='${provider}'" ` : ''}${id}`)
  console.log(`$ ${command}  # PTY`)
  const before = requests.length
  const child = spawn('/usr/bin/script', ['-qefc', `stty rows 40 cols 120 && exec ${command}`, '/dev/null'],
    {cwd,env,stdio:['pipe','pipe','pipe']})
  const closed = once(child, 'close')
  const timeout = setTimeout(() => child.kill('SIGTERM'), 15_000)
  let raw = '', stderr = '', sent = false, answered = false, sentExit = false
  let inputTimer: NodeJS.Timeout | undefined, exitTimer: NodeJS.Timeout | undefined, submitExitTimer: NodeJS.Timeout | undefined
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
  child.stdout.setEncoding('utf8').on('data', chunk => {
    // script(1) supplies the PTY, but not a terminal emulator's cursor-position response.
    if (chunk.includes('\x1b[6n')) child.stdin.write('\x1b[1;1R')
    raw = (raw + chunk).slice(-128_000)
    const visible = stripVTControlCharacters(raw)
    if (!sent && previous.every(marker => visible.includes(marker))) {
      sent = true
      child.stdin.write(`\x1b[200~${prompt}\x1b[201~`)
      inputTimer = setTimeout(() => child.stdin.write('\r'), 200)
    }
    if (!answered && visible.includes(reply)) {
      answered = true
      exitTimer = setTimeout(() => {
        child.stdin.write('/exit')
        submitExitTimer = setTimeout(() => {
          sentExit = true
          child.stdin.write('\r')
        }, 200)
      }, 400)
    }
  })
  try {
    const [code] = await closed
    assert.ok(sent && answered, `PTY did not render old context and new reply: ${stripVTControlCharacters(raw).slice(-1800)} ${stderr}`)
    assert.ok(sentExit, 'TUI exited before /exit was submitted')
    assert.equal(code, 0, `TUI did not exit normally: ${stripVTControlCharacters(raw).slice(-600)} ${stderr}`)
    const candidates = requests.slice(before)
    const turns = candidates.filter(({input}) => input.some(message => message.role === 'user' &&
      message.content?.some(part => part.text === prompt)))
    assert.equal(turns.length, 1, `Expected one actual turn (${candidates.length} Responses requests total)`)
    const [request] = turns
    assert.equal(request?.path, provider ? '/alt/v1/responses' : '/v1/responses')
    let index = -1
    for (const [position, marker] of [...earlier, ...previous, prompt].entries()) {
      const role = position % 2 === 0 ? 'user' : 'assistant'
      index = request.input.findIndex((message, i) => i > index && message.role === role && JSON.stringify(message.content).includes(marker))
      assert.ok(index >= 0, `Provider input missing ordered ${role} message ${marker}`)
    }
    console.log(`PTY rendered ${previous.join(' / ')} before input, rendered ${reply} after input; ${request.path} received ordered context`)
  } finally {
    clearTimeout(timeout)
    clearTimeout(inputTimer)
    clearTimeout(exitTimer)
    clearTimeout(submitExitTimer)
  }
}

// Linux 0.175.0 baseline (2026-12-10, without --no-daemon): both PTYs wrote
// readable rollouts. After /exit, default hit codex_session_in_use until the
// isolated daemon stopped (01a2600b-46ea-70b0-9706-a3c78100faf4); alt reopened
// immediately (01a2600b-634e-71b2-a881-8da35d93710b). Do not retry this check.
async function reopenOnce(id: string, modelProvider?: string) {
  const adapter = await startCodex({cwd,env,resumeId:id,modelProvider,emit(){}})
  try {
    assert.equal(adapter.id,id)
    if (pty) console.log(`Direct Chat reopened ${modelProvider ?? 'default'} on ${id} on the first attempt after /exit`)
  } finally { await adapter.close() }
}

try {
  if (pty) {
    const {stdout} = await exec('codex',['--version'],{cwd,env})
    assert.equal(stdout.trim(), 'codex-cli 0.175.0')
    console.log(stdout.trim())
    await exec('git',['init','-q'],{cwd,env})
  }
  let warnings=0
  a=await startCodex({cwd,env,emit(...event){if(event[0]==='codexLoginWarning') warnings++}});const id=a.id
  await a.prompt('CHECK_FIRST_TURN');await a.close();a=null
  console.log('Direct Chat adapter: first turn closed')
  assert.equal(warnings, expiredLogin ? 1 : 0, 'ChatGPT warning count for the first adapter')
  if (pty) await sidebarPty(id, null, ['CHECK_FIRST_TURN','CHECK_FIRST_REPLY'], 'CHECK_SECOND_TURN', 'CHECK_SECOND_REPLY_OK')
  else {
    const {stdout}=await exec('codex',['exec','resume','--json','--skip-git-repo-check',id,'CHECK_SECOND_TURN'],{cwd,env,timeout:45000})
    assert.ok(stdout.includes('CHECK_SECOND_REPLY_OK'),'CLI reply did not confirm prior context')
  }
  if (pty) await reopenOnce(id)
  const rows=await engine.history.list({directory:home,remoteId:id});assert.equal(rows.length,1)
  const messages=await engine.history.messages(rows[0]);for(const token of ['CHECK_FIRST_TURN','CHECK_FIRST_REPLY','CHECK_SECOND_TURN','CHECK_SECOND_REPLY_OK']) assert.ok(messages.some(m=>m.text?.includes(token)),token)
  if (pty) console.log(`Direct Chat read back the PTY turn from ${relative(home, rows[0].file)}`)
  else await reopenOnce(id)
  console.log('External CLI received first reply; Direct Chat read both turns and reopened the same thread. History matches: 1.')
  const options={cwd,env,modelProvider:'alt',switchingAccount:true,emit(){}}
  try {a=await engine.start({...options,resumeId:id})} catch(error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'codex_provider_locked') throw error
    console.log('Switch resume:', error.code)
    a=await engine.fork({...options,sourceId:id})
  }
  const activeId=a.id;console.log('Native ID after switch:',activeId===id?'unchanged':'new fork')
  await a.prompt('ADAPTER_AFTER_SWITCH');await a.close();a=null
  if (pty) {
    await sidebarPty(activeId, 'alt', ['ADAPTER_AFTER_SWITCH','ALT_ADAPTER_OK'], 'EXTERNAL_AFTER_SWITCH', 'ALT_EXTERNAL_OK',
      ['CHECK_FIRST_TURN','CHECK_FIRST_REPLY','CHECK_SECOND_TURN','CHECK_SECOND_REPLY_OK'])
    await reopenOnce(activeId,'alt')
  } else {
    const later=await exec('codex',['exec','resume','-c','model_provider="alt"','--json','--skip-git-repo-check',activeId,'EXTERNAL_AFTER_SWITCH'],{cwd,env,timeout:45000})
    assert.ok(later.stdout.includes('ALT_EXTERNAL_OK'),'CLI did not use alt with full context')
  }
  const after=await engine.history.list({directory:home,remoteId:activeId});assert.equal(after.length,1)
  const afterMessages=await engine.history.messages(after[0]);assert.ok(afterMessages.some(m=>m.text==='ALT_EXTERNAL_OK'))
  if (pty) {
    assert.ok(afterMessages.some(m=>m.role==='user' && m.text==='EXTERNAL_AFTER_SWITCH'))
    console.log(`Direct Chat read back the PTY turn from ${relative(home, after[0].file)}`)
  }
  console.log('External resume on active ID: correct alt provider and prior context; result read back.')
  if (expiredLogin) {assert.ok(refreshAttempts>0,'expired-login fixture did not exercise token refresh');console.log('Rejected ChatGPT refresh; provider-key round trip passed')}
} finally {await a?.close();web.closeAllConnections();web.close();rmSync(root,{recursive:true,force:true})}
