import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { EngineMedia } from '../engines/types.mjs'
import { blockSessionWrites, savedSession } from './session-db-fixture.mts'

type Input = { text: string; media: EngineMedia[] }
type FixtureEngine = {
  turns: (Input & PromiseWithResolvers<{stopReason: 'end_turn' | 'cancelled'}> & {chunk(text: string): void})[]
  steering: (Input & PromiseWithResolvers<void> & {accepted(): void})[]
  cancellations: PromiseWithResolvers<void>[]
  validations: PromiseWithResolvers<void>[]
}
type Upload = EngineMedia | {type: 'file'; name: string; mimeType: string; data: string}
type Attachment = Omit<Upload,'data'> & {bytes: number; previewId?: string}
type QueueItem = {id: string; text: string; clientRequestId?: string; attachments?: Attachment[]}
type View = {
  messages: {role: string; text: string; queueItemId?: string; attachments?: Attachment[]}[]
  queue: QueueItem[]
  busy: boolean
  queuePaused: boolean
  steering?: {text?: string; ids?: string[]}
  error?: string
}
type Status = {sessions: {id: string; state: string; error?: string}[]}
type Request = Readable & {method: string; url: string; headers: {'content-type': string}}
type Dispose = () => void | Promise<void>
type Dispatch = (req: Request, res: FixtureResponse<unknown>) => Promise<void>
type Apply = (ctx: {
  effect(fn: () => Dispose): void
  connection: {admit(): {peer: {principal: {kind: 'owner'}}}}
  webServer: {register(route: {handler: Dispatch}): Dispose}
}, config: {engines: string[]; engineModules: string[]}) => void

class FixtureResponse<T> extends EventEmitter {
  chunks: string[] = []
  status?: number
  headers?: Record<string,string | number>
  bytes?: Buffer
  private json?: T
  writeHead(status: number,headers: Record<string,string | number>){Object.assign(this,{status,headers,headersSent:true})}
  write(value: string){this.chunks.push(value)}
  end(value?: Buffer | string){
    if (Buffer.isBuffer(value)) this.bytes = value
    else if (value) this.json = JSON.parse(value)
  }
  get data(){assert(this.json !== undefined);return this.json}
}

async function fixture(t: TestContext, engineId = 'fixture', confirmation: 'deferred' | 'immediate' = 'immediate') {
  const dir = await mkdtemp(join(tmpdir(),'dchat-queue-'))
  const env = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const mounted = new Set<Dispose>()
  t.after(async ()=>{
    for (const unmount of mounted) await unmount()
    if (env === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = env
    await rm(dir,{recursive:true,force:true})
  })
  const path = join(dir,'engine.mjs')
  await writeFile(path,`
    import { randomUUID } from 'node:crypto'
    export const turns = [], steering = [], cancellations = [], validations = []
    export const engine = { id:${JSON.stringify(engineId)},label:'Fixture',resolvePrompt({text,adapter}) {
      if (text === '/compact') return {name:'compact'}
      if (text.startsWith('/compact ')) throw Object.assign(Error('/compact does not accept arguments'),{status:400})
      if (text === 'slow edit' || (text === 'queued start' && adapter)) {
        const result = Promise.withResolvers()
        validations.push(result)
        return result.promise
      }
    },start({resumeId,emit}){
      let current
      return {id:resumeId || randomUUID(),options:[],capabilities:{image:true},
        steeringConfirmation:${JSON.stringify(confirmation)},
        prompt(text,media){
          const result = Promise.withResolvers()
          const chunk = text => emit('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}})
          current = {text,media,chunk,...result}
          turns.push(current)
          return result.promise
        },
        steer(text,media,accepted) {
          if (text === 'reject sync') return Promise.reject(Object.assign(Error('Sync rejection'),{status:409}))
          const result = Promise.withResolvers()
          steering.push({text,media,accepted,...result})
          return result.promise
        },
        cancel(){
          const result = Promise.withResolvers()
          cancellations.push(result)
          current.resolve({stopReason:'cancelled'})
          return result.promise
        },
        close(){},
      }
    }}
  `)
  const moduleURL = pathToFileURL(path).href
  const engine: FixtureEngine = await import(moduleURL)
  const {apply}: {apply: Apply} = await import(`../index.mjs?${dir}`)
  const store = join(dir,'direct-chat')
  function mount() {
    const hooks: {handler?: Dispatch; dispose?: Dispose} = {}
    const streams = new Set<EventEmitter>()
    apply({
      effect(fn){hooks.dispose=fn()},
      connection:{admit(){return {peer:{principal:{kind:'owner'}}}}},
      webServer:{register(route){hooks.handler=route.handler;return ()=>{}}},
    },{engines:[],engineModules:[moduleURL]})
    assert(hooks.handler && hooks.dispose)
    const {handler,dispose} = hooks
    function unmount() {
      mounted.delete(unmount)
      for (const stream of streams) stream.emit('close')
      streams.clear()
      return dispose()
    }
    mounted.add(unmount)
    async function call<T = unknown>(method: string,suffix: string,data?: object) {
      const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []),{
        method,url:suffix.startsWith('/api/') ? suffix : '/api/direct-chat/sessions'+suffix,
        headers:{'content-type':'application/json'},
      })
      const res = new FixtureResponse<T>()
      await handler(req,res)
      return res
    }
    function session(id: string) {
      return {
        id,
        async view(){return (await call<View>('GET','/'+id)).data},
        async events(){
          const stream=await call('GET','/'+id+'/events')
          streams.add(stream)
          return ()=>stream.chunks.filter(chunk=>chunk.startsWith('data:'))
            .map((chunk): {type: string; data: Partial<View>}=>JSON.parse(chunk.slice(6)))
        },
        send(text: string,delivery?: 'queue' | 'steer',attachments?: Upload[],clientRequestId?: string){
          return call<View>('POST','/'+id+'/prompt',{text,delivery,attachments,clientRequestId})
        },
        queue(action: 'edit' | 'remove' | 'resume' | 'steer' | 'steer-all',idOfItem?: string,text?: string){
          return call<View & {code?: string}>('POST','/'+id+'/queue',{action,id:idOfItem,text})
        },
        image(item: string,index: string | number){return call('GET','/'+id+'/queue-image?'+new URLSearchParams({item,index:String(index)}))},
        stop(){return call('POST','/'+id+'/cancel',{})},
      }
    }
    return {unmount,session,call,async status(){
      const stream = await call('GET','/api/direct-chat/status')
      streams.add(stream)
      return () => {
        const last = stream.chunks.filter(chunk=>chunk.startsWith('data:')).at(-1)
        assert(last)
        const status: Status = JSON.parse(last.slice(6))
        return status.sessions
      }
    },async start(draft?: boolean){
      const {status,data} = await call<{id: string}>('POST','',{engine:engineId,cwd:dir,draft})
      assert.equal(status,201)
      return session(data.id)
    }}
  }
  return {engine,store,mount}
}

const upload: Upload = {name:'note.txt',type:'file',mimeType:'text/plain',data:'aGVsbG8='}
const image: EngineMedia = {name:'dot.png',type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9UvxXt8AAAAASUVORK5CYII='}
const pause = () => setImmediate()

test('global status heartbeats stop on disconnect and plugin unload', async t => {
  const { mount } = await fixture(t)
  const app = mount()
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stream = await app.call('GET', '/api/direct-chat/status')
  const other = await app.call('GET', '/api/direct-chat/status')
  const end = t.mock.method(stream, 'end')
  other.emit('close')
  const before = other.chunks.length
  t.mock.timers.tick(20_000)
  assert.equal(other.chunks.length, before)
  assert.equal(stream.chunks.at(-1), 'event: heartbeat\ndata: {}\n\n')
  await app.unmount()
  assert.equal(end.mock.callCount(), 1)
  const after = stream.chunks.length
  t.mock.timers.tick(60_000)
  assert.equal(stream.chunks.length, after)
})

test('global status follows two sessions across completion and a fresh subscription', async t => {
  const { engine, mount } = await fixture(t)
  const app = mount()
  const first = await app.start()
  const second = await app.start()
  const events = await first.events()
  const status = await app.status()
  const states = (rows: Status['sessions']) => Object.fromEntries(rows.map(row => [row.id, row.state]))

  await first.send('first')
  assert.deepEqual(states(status()), { [first.id]: 'running' })
  engine.turns[0].resolve({ stopReason: 'end_turn' })
  await pause()
  assert.ok(events().some(event => event.type === 'done'))
  assert.deepEqual(states(status()), {})

  await second.send('second')
  assert.deepEqual(states(status()), { [second.id]: 'running' })
  const fresh = await app.status()
  assert.deepEqual(states(fresh()), states(status()))
  engine.turns[1].resolve({ stopReason: 'end_turn' })
  await pause()
  assert.deepEqual(states(status()), { [second.id]: 'done' })
  assert.deepEqual(states(fresh()), states(status()))
})

test('a queued attachment mismatch never sends a partial message or consumes the pending row', async t => {
  const { engine, store, mount } = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  await session.send('with attachment', 'queue', [upload])
  const [item] = (await session.view()).queue
  const path = join(store, 'media', session.id, `queued-${item.id}.json`)
  await writeFile(path, '[]')
  engine.turns[0].resolve({ stopReason: 'end_turn' })
  await pause()
  assert.equal(engine.turns.length, 1)
  assert.equal((await session.view()).queuePaused, true)
  assert.deepEqual((await session.view()).queue, [item])
  await writeFile(path, JSON.stringify([upload]))
  await session.queue('resume')
  await pause()
  assert.equal(engine.turns.length, 2)
  assert.match(engine.turns[1].text, /note\.txt/)
  assert.deepEqual((await session.view()).queue, [])
  engine.turns[1].resolve({ stopReason: 'end_turn' })
  await pause()
})

test('queued steering refuses a different attachment or a changed size before dispatch', async t => {
  const { engine, store, mount } = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  await session.send('steer', 'queue', [upload])
  const [item] = (await session.view()).queue
  const path = join(store, 'media', session.id, `queued-${item.id}.json`)
  for (const change of [{ name: 'different.txt' }, { data: 'YQ==' }, { mimeType: 'application/json' }]) {
    await writeFile(path, JSON.stringify([{ ...upload, ...change }]))
    const result = session.queue('steer', item.id)
    await pause()
    assert.equal(engine.steering.length, 0)
    assert.equal((await result).status, 409)
    assert.deepEqual((await session.view()).queue, [item])
  }
  await session.queue('remove', item.id)
  engine.turns[0].resolve({ stopReason: 'end_turn' })
  await pause()
})

test('queue publishes pending metadata, removes rows and follows Stop in FIFO order', async t=>{
  const {engine,store,mount} = await fixture(t)
  const session = await mount().start()
  assert.equal((await session.send('first')).status,202)
  const events = await session.events()
  const bytes = join(store,'media',session.id)
  assert.equal((await session.send('second','queue',[upload])).status,202)
  assert.equal((await session.send('remove','queue',[upload])).status,202)
  assert.equal((await session.send('third','queue')).status,202)
  const queued = (await session.view()).queue
  assert.deepEqual(queued.map(row=>row.text),['second','remove','third'])
  assert.deepEqual(queued[0].attachments,[{name:'note.txt',type:'file',mimeType:'text/plain',bytes:5}])
  assert.equal((await readdir(bytes)).length,2)
  assert.equal((await session.queue('remove',queued[1].id)).status,200)
  assert.equal((await readdir(bytes)).length,1)
  assert.deepEqual(events().at(-1)?.data.queue?.map(row=>row.text),['second','third'])
  assert.ok(events().every(event=>!JSON.stringify(event).includes(upload.data)))
  assert.equal((await session.send('legacy while busy')).status,409)

  const stopped = session.stop()
  await pause()
  assert.equal(engine.cancellations.length,1)
  assert.equal(engine.turns.length,1)
  engine.cancellations[0].resolve()
  assert.equal((await stopped).status,200)
  await pause()
  assert.equal(engine.turns.length,2)
  const second = engine.turns[1]
  const tail = second.text.split('\n').at(-1)
  assert(tail)
  const [reference]: {path: string}[] = JSON.parse(tail)
  assert.equal(await readFile(reference.path,'utf8'),'hello')
  assert.equal((await readdir(bytes)).length,1)
  assert.deepEqual((await session.view()).queue.map(row=>row.text),['third'])
  second.resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns[2].text,'third')
  engine.turns[2].resolve({stopReason:'end_turn'})
  await pause()
  const completed = await session.view()
  assert.deepEqual(completed.messages.map(row=>row.text),['first','second','third'])
  assert.deepEqual(completed.queue,[])
  assert.equal(completed.queuePaused,false)
})

test('queued steering waits for acknowledgement and leaves rejected messages pending', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  engine.turns[0].chunk('before')
  await session.send('queued steering','queue')
  const {id} = (await session.view()).queue[0]
  const rejected = session.queue('steer',id)
  await pause()
  assert.equal(engine.steering.length,1)
  assert.equal((await session.queue('remove',id)).status,409)
  engine.steering[0].reject(Object.assign(Error('Turn rejected steering'),{status:409}))
  assert.equal((await rejected).status,409)
  assert.equal((await session.view()).queue[0].id,id)
  assert.equal((await session.view()).queuePaused,false)

  const steered = session.queue('steer',id)
  await pause()
  assert.equal(engine.steering.length,2)
  assert.deepEqual((await session.view()).messages.map(row=>row.text),['first','before'])
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal((await session.view()).busy,true)
  engine.steering[1].resolve()
  assert.equal((await steered).status,200)
  await pause()
  assert.equal((await session.queue('steer',id)).data.code,'queue_entered_chat')
  assert.equal((await session.queue('remove',id)).data.code,'queue_entered_chat')
  assert.equal(engine.steering.length,2)
  assert.equal(engine.steering[1].text,'queued steering')
  assert.equal(engine.turns.length,1)
  assert.deepEqual((await session.view()).messages.map(row=>row.text),['first','before','queued steering'])
  assert.equal((await session.view()).busy,false)
  assert.deepEqual((await session.view()).queue,[])
  assert.equal((await session.send('steering while idle','steer')).status,409)
})

for (const status of [408, 500, 502, 503, 504]) {
  test(`a ${status} after dispatch cannot replay a queued steer`, async t=>{
    const {engine,mount} = await fixture(t)
    const session = await mount().start()
    await session.send('first')
    const item = (await session.send('execute once','queue')).data.queue[0]
    const pending = session.queue('steer',item.id)
    await pause()
    engine.steering[0].reject(Object.assign(Error('Delivery unknown'),{status}))
    assert.equal((await pending).data.code,'steering_unconfirmed')
    engine.turns[0].resolve({stopReason:'end_turn'})
    await pause()
    const view = await session.view()
    assert.equal(view.queuePaused,true)
    assert.equal(view.queue[0].id,item.id)
    assert.equal(engine.turns.length,1)
  })
}

test('stop during settlement releases an unconfirmed external steer without replay or late writes', { timeout: 3000 }, async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  const item = (await session.send('uncertain','queue')).data.queue[0]
  const pending = session.queue('steer',item.id)
  await pause()
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal((await session.stop()).status,200)
  assert.equal((await pending).data.code,'steering_unconfirmed')
  await pause()
  const view = await session.view()
  assert.equal(view.busy,false)
  assert.equal(view.queuePaused,true)
  assert.equal(engine.cancellations.length,0)
  assert.equal(engine.turns.length,1)
  assert.equal(view.queue[0].id,item.id)
  await session.queue('resume')
  await pause()
  engine.steering[0].accepted()
  engine.steering[0].resolve()
  engine.turns[1].resolve({stopReason:'end_turn'})
  await pause()
  assert.deepEqual((await session.view()).messages.map(row=>row.text),['first','uncertain'])
})

test('a missing external steering acknowledgement has a deadline only after parent completion', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  const item = (await session.send('unconfirmed','queue')).data.queue[0]
  t.mock.timers.enable({ apis:['setTimeout'] })
  const pending = session.queue('steer',item.id)
  await pause()
  t.mock.timers.tick(60_000)
  await pause()
  assert.equal((await session.view()).busy,true)
  assert.equal((await session.view()).queuePaused,false)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  t.mock.timers.tick(12_000)
  assert.equal((await pending).data.code,'steering_unconfirmed')
  await pause()
  assert.equal((await session.view()).busy,false)
  assert.equal((await session.view()).queuePaused,true)
  assert.equal(engine.turns.length,1)
})

test('uncertain AGY acknowledgement pauses the queue instead of sending the same prompt twice', async t=>{
  const {engine,mount} = await fixture(t,'agy','deferred')
  const session = await mount().start()
  await session.send('first')
  const item = (await session.send('uncertain','queue')).data.queue[0]
  await session.queue('steer',item.id)
  engine.turns[0].resolve({stopReason:'end_turn'})
  engine.steering[0].reject(Object.assign(Error('Not confirmed'),{status:409,code:'steering_unconfirmed'}))
  await pause()
  const view = await session.view()
  assert.equal(view.busy,false)
  assert.equal(view.queuePaused,true)
  assert.equal(view.queue[0].id,item.id)
  assert.equal(view.error,'Not confirmed')
  assert.equal(engine.turns.length,1)
})

test('native acceptance removes the queued message and splits streamed replies immediately', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  engine.turns[0].chunk('before')
  const events = await session.events()
  await session.send('follow-up','queue')
  const {id} = (await session.view()).queue[0]
  const delivery = session.queue('steer',id)
  await pause()
  engine.steering[0].accepted()
  const accepted = events().at(-1)
  assert(accepted)
  assert.equal(accepted.type,'snapshot')
  assert.deepEqual(accepted.data.queue,[])
  assert.equal(accepted.data.messages?.at(-1)?.queueItemId,id)
  engine.turns[0].chunk('after')
  assert.deepEqual((await session.view()).messages.map(row=>row.text),['first','before','follow-up','after'])
  engine.steering[0].resolve()
  await delivery
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal((await session.view()).messages.length,4)
})

test('queued edits validate commands and preserve identity, ordering and attachments', async t=>{
  const {engine,store,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('active')
  const clientRequestId = randomUUID()
  const events = await session.events()
  assert.equal((await session.send('invalid id','queue',undefined,'bad-id')).status,400)
  const queued = await session.send('pending','queue',undefined,clientRequestId)
  assert.equal(queued.status,202)
  const [item] = queued.data.queue
  assert.equal(item.clientRequestId,clientRequestId)
  assert.equal(events().at(-1)?.data.queue?.[0].clientRequestId,clientRequestId)
  const withFile = (await session.send('with file','queue',[upload])).data.queue[1]
  assert.equal((await session.queue('edit',withFile.id,'edited attachment')).status,409)
  assert.equal((await session.queue('edit',item.id,'   ')).status,400)
  assert.equal((await session.queue('edit',item.id,'/compact with arguments')).status,400)
  const slow = session.queue('edit',item.id,'slow edit')
  await pause()
  const fast = await session.queue('edit',item.id,'edited')
  assert.equal(fast.status,200)
  engine.validations[0].resolve()
  assert.equal((await slow).status,409)
  const expected = [{...item,text:'edited'},withFile]
  assert.deepEqual(fast.data.queue,expected)
  assert.deepEqual(events().at(-1)?.data.queue,expected)
  const record: {queue: QueueItem[]} = JSON.parse(savedSession(store,session.id))
  assert.deepEqual(record.queue,expected)
  await session.queue('remove',withFile.id)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns[1].text,'edited')
  assert.equal((await session.queue('edit',item.id,'too late')).status,404)
  engine.turns[1].resolve({stopReason:'end_turn'})
  await pause()
})

test('queue image previews serve signed images scoped to a pending session item', async t=>{
  const {engine,mount} = await fixture(t)
  const host = mount()
  const session = await host.start()
  const other = await host.start()
  await session.send('first')
  const fakeImage = {...image,mimeType:'image/jpeg'}
  const svg: EngineMedia = {name:'svg.svg',type:'image',mimeType:'image/svg+xml',data:Buffer.from('<svg/>').toString('base64')}
  const sent = await session.send('pending','queue',[upload,image,fakeImage,svg])
  assert.equal(sent.status,202)
  const [item] = sent.data.queue
  const bytes = Buffer.from(image.data,'base64')
  assert(item.attachments)
  assert.equal(item.attachments[1].bytes,bytes.length)
  assert.equal(JSON.stringify(item).includes(image.data),false)
  assert.equal((await session.image(item.id,0)).status,404)
  assert.equal((await other.image(item.id,1)).status,404)
  assert.equal((await session.image(item.id,'01')).status,404)
  assert.equal((await session.image(item.id,4)).status,404)
  assert.equal((await session.image(item.id,2)).status,415)
  assert.equal((await session.image(item.id,3)).status,415)
  const preview = await session.image(item.id,1)
  assert.equal(preview.status,200)
  assert.deepEqual(preview.headers,{
    'Content-Type':'image/png','Content-Length':bytes.length,
    'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
  })
  assert.deepEqual(preview.bytes,bytes)
  await session.queue('remove',item.id)
  assert.equal((await session.image(item.id,1)).status,404)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
})

test('steer-all sends the pending snapshot in FIFO order and commits each acknowledgement', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('active')
  await session.send('first','queue')
  const {id} = (await session.send('second','queue')).data.queue[1]
  const result = session.queue('steer-all')
  await pause()
  assert.deepEqual(engine.steering.map(row=>row.text),['first'])
  assert.equal((await session.queue('steer-all')).status,409)
  assert.equal((await session.queue('edit',id,'changed')).status,409)
  assert.equal((await session.queue('remove',id)).status,409)
  await session.send('queued during steering','queue')
  engine.steering[0].resolve()
  await pause()
  assert.deepEqual(engine.steering.map(row=>row.text),['first','second'])
  assert.deepEqual((await session.view()).messages.map(row=>row.text),['active','first'])
  engine.steering[1].resolve()
  assert.equal((await result).status,200)
  assert.deepEqual((await session.view()).queue.map(row=>row.text),['queued during steering'])
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns[1].text,'queued during steering')
  engine.turns[1].resolve({stopReason:'end_turn'})
  await pause()
})

test('steer-all retains unacknowledged input when the active turn ends', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('active')
  await session.send('acknowledged','queue')
  await session.send('still pending','queue')
  const result = session.queue('steer-all')
  await pause()
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  engine.steering[0].resolve()
  assert.equal((await result).status,409)
  await pause()
  assert.deepEqual(engine.steering.map(row=>row.text),['acknowledged'])
  const view = await session.view()
  assert.deepEqual(view.messages.map(row=>row.text),['active','acknowledged'])
  assert.deepEqual(view.queue.map(row=>row.text),['still pending'])
  assert.equal(view.queuePaused,true)
  assert.equal(engine.turns.length,1)
  assert.equal((await session.queue('steer-all')).status,409)
  assert.equal((await session.queue('resume')).status,202)
  await pause()
  assert.equal(engine.turns[1].text,'still pending')
  engine.turns[1].resolve({stopReason:'end_turn'})
  await pause()
})

test('steer-all retains the rejected message and its successors', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('active')
  for (const text of ['accepted','rejected','untouched']) await session.send(text,'queue')
  const result = session.queue('steer-all')
  await pause()
  engine.steering[0].resolve()
  await pause()
  engine.steering[1].reject(Object.assign(Error('Turn rejected steering'),{status:409}))
  assert.equal((await result).status,409)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  const view = await session.view()
  assert.deepEqual(engine.steering.map(row=>row.text),['accepted','rejected'])
  assert.deepEqual(view.messages.map(row=>row.text),['active','accepted'])
  assert.deepEqual(view.queue.map(row=>row.text),['rejected','untouched'])
  assert.equal(view.queuePaused,true)
  assert.equal(engine.turns.length,1)
})

test('steer-all stops before a native command and leaves the remaining queue paused', async t=>{
  const {engine,mount} = await fixture(t)
  const session = await mount().start()
  await session.send('active')
  await session.send('/compact','queue')
  await session.send('following','queue')
  assert.equal((await session.queue('steer-all')).status,409)
  assert.equal(engine.steering.length,0)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns.length,1)
  const view = await session.view()
  assert.deepEqual(view.queue.map(row=>row.text),['/compact','following'])
  assert.equal(view.queuePaused,true)
})

test('direct steering uses the selected session and forwards native media', async t=>{
  const {engine,mount} = await fixture(t)
  const host = mount()
  const first = await host.start()
  const second = await host.start()
  await first.send('one')
  await second.send('two')
  const pushed = second.send('','steer',[image])
  await pause()
  assert.equal(engine.steering[0].text,'')
  assert.deepEqual(engine.steering[0].media,[image])
  engine.steering[0].resolve()
  assert.equal((await pushed).status,202)
  engine.turns[1].chunk('after')
  assert.equal((await first.view()).messages.length,1)
  const {messages} = await second.view()
  assert.deepEqual(messages.map(row=>[row.role,row.text]),[['user','two'],['user',''],['assistant','after']])
  assert(messages[1].attachments)
  assert.equal(messages[1].attachments[0].name,'dot.png')
  assert.ok(messages[1].attachments[0].previewId)
  engine.turns.forEach(turn=>turn.resolve({stopReason:'end_turn'}))
  await pause()
})

test('an empty rejection from an adapter releases the turn and pauses the queue', async t => {
  const { engine, mount } = await fixture(t)
  const session = await mount().start()
  await session.send('first')
  await session.send('pending', 'queue')
  engine.turns[0].reject(null)
  await setImmediate()
  const failed = await session.view()
  assert.equal(failed.busy, false)
  assert.equal(failed.error, 'Request failed')
  assert.equal(failed.queuePaused, true)
  assert.deepEqual(failed.queue.map(item => item.text), ['pending'])
  await session.queue('resume')
  await setImmediate()
  assert.equal(engine.turns[1].text, 'pending')
  engine.turns[1].resolve({ stopReason: 'end_turn' })
  await setImmediate()
})

test('pending queue survives host restart and turn failure until explicit resume', async t=>{
  const {engine,mount} = await fixture(t)
  const original = mount()
  const session = await original.start(true)
  assert.equal((await session.send('first','queue')).status,202)
  await pause()
  assert.equal(engine.turns[0].text,'first')
  await session.send('after restart','queue',[upload])
  await original.unmount()
  const recovered = mount().session(session.id)
  assert.equal((await recovered.view()).queuePaused,true)
  await pause()
  assert.equal(engine.turns.length,1)
  assert.equal((await recovered.queue('resume')).status,202)
  await pause()
  assert.ok(engine.turns[1].text.startsWith('after restart'))
  await recovered.send('after failure','queue')
  engine.turns[1].reject(Error('Fixture turn failure'))
  await pause()
  assert.equal(engine.turns.length,2)
  assert.equal((await recovered.view()).queuePaused,true)
  assert.deepEqual((await recovered.view()).queue.map(row=>row.text),['after failure'])
  assert.equal((await recovered.queue('resume')).status,202)
  await pause()
  assert.equal(engine.turns[2].text,'after failure')
  engine.turns[2].resolve({stopReason:'end_turn'})
  await pause()
  assert.deepEqual((await recovered.view()).queue,[])
})

test('a queued startup failure persists and reaches the global status stream', async t=>{
  const {engine,store,mount} = await fixture(t)
  const app = mount()
  const session = await app.start()
  const status = await app.status()
  const initial = await session.send('queued start','queue')
  assert.equal(initial.status,202)
  await pause()
  engine.validations[0].reject(Error('Fixture startup failure'))
  await pause()
  const failure = status().find(row=>row.id===session.id)
  assert.equal(failure?.state,'error')
  assert.equal(failure.error,'Fixture startup failure')
  const view = await session.view()
  assert.equal(view.busy,false)
  assert.equal(view.queuePaused,true)
  assert.deepEqual(view.queue,initial.data.queue)
  const record: {lastError?: string} = JSON.parse(savedSession(store,session.id))
  assert.equal(record.lastError,failure.error)
})

test('a queue startup failure still publishes and pauses when saving the error fails', async t=>{
  const {engine,store,mount} = await fixture(t)
  const app = mount()
  const session = await app.start()
  const status = await app.status()
  assert.equal((await session.send('queued start','queue')).status,202)
  await pause()
  const unlock = blockSessionWrites(store)
  try {
    engine.validations[0].reject(Error('Fixture startup failure'))
    await pause()
    const failure = status().find(row=>row.id===session.id)
    assert.equal(failure?.state,'error')
    assert.equal(failure.error,'Fixture startup failure')
    const view = await session.view()
    assert.equal(view.busy,false)
    assert.equal(view.queuePaused,true)
    assert.deepEqual(view.queue.map(item=>item.text),['queued start'])
  } finally {
    unlock()
  }
  assert.equal((await session.queue('resume')).status,202)
  await pause()
  engine.validations[1].resolve()
  await pause()
  assert.equal(engine.turns[0].text,'queued start')
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
})

test('external deferred steering exposes pending delivery and allows queueing new messages', {timeout:3000}, async t=>{
  const {engine,mount} = await fixture(t, 'custom','deferred')
  const session = await mount().start()
  await session.send('first')
  engine.turns[0].chunk('before')
  assert.equal((await session.send('reject sync','steer')).status,409)

  const steered = await session.send('follow-up','steer')
  assert.equal(steered.status,202)
  assert.equal(steered.data.steering?.text,'follow-up')
  assert.equal(engine.steering.length,1)
  assert.equal((await session.send('second steer','steer')).status,409)

  const queued = await session.send('queued during steer','queue')
  assert.equal(queued.status,202)
  assert.equal(queued.data.steering?.text,'follow-up')
  assert.deepEqual(queued.data.queue.map(row=>row.text),['queued during steer'])

  engine.turns[0].chunk('after')
  engine.steering[0].resolve()
  await pause()
  assert.equal((await session.view()).steering,undefined)
  assert.deepEqual((await session.view()).messages.map(row=>row.text),['first','before','follow-up','after'])
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns[1].text,'queued during steer')
  engine.turns[1].resolve({stopReason:'end_turn'})
  await pause()
})

test('AGY queued steering and post-dispatch steering errors report cleanly without blocking the composer', async t=>{
  const {engine,mount} = await fixture(t, 'agy','deferred')
  const session = await mount().start()
  await session.send('first')
  const queued = await session.send('queued item','queue')
  const id = queued.data.queue[0].id
  const steered = await session.queue('steer', id)
  assert.equal(steered.status,200)
  assert.deepEqual(steered.data.steering,{ids:[id]})
  assert.equal((await session.send('next queued','queue')).status,202)

  engine.steering[0].reject(Object.assign(Error('AGY rejected follow-up'),{status:409}))
  await pause()
  let view = await session.view()
  assert.equal(view.steering,undefined)
  assert.equal(view.error,'AGY rejected follow-up')
  assert.deepEqual(view.queue.map(row=>row.text),['queued item','next queued'])
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns[1].text,'queued item')
  engine.turns[1].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal(engine.turns[2].text,'next queued')
  engine.turns[2].resolve({stopReason:'end_turn'})
  await pause()
})

test('AGY post-dispatch steering error survives turn completion when no queued turn runs next', async t=>{
  const {engine,mount} = await fixture(t, 'agy','deferred')
  const session = await mount().start()
  await session.send('first')
  assert.equal((await session.send('steered','steer')).status,202)
  engine.steering[0].reject(Object.assign(Error('AGY rejected follow-up'),{status:409}))
  await pause()
  assert.equal((await session.view()).error,'AGY rejected follow-up')
  engine.turns[0].resolve({stopReason:'end_turn'})
  await pause()
  assert.equal((await session.view()).error,'AGY rejected follow-up')
})
