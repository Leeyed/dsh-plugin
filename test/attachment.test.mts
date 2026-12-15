import { fixturePlugin } from './fixture-runtime.mts'
import { blockSessionWrites, savedSession } from './session-db-fixture.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { EngineMedia } from '../engines/types.mjs'
import type { sendDocument } from '../server/workspace-file.mjs'

type OfficeKit = NonNullable<Parameters<typeof sendDocument>[4]['officeKit']>
type Request = Readable & { url: string; method: string; headers: Record<string,string> }
type Response = Parameters<typeof sendDocument>[0] & {status?: number; headers?: Record<string,string | number>}
type Dispatch = (req: Request, res: Response) => Promise<void>
type Dispose = () => void | Promise<void>
type Apply = (ctx: {
  effect(fn: () => Dispose): void
  get(name: string): OfficeKit | undefined
  connection: { admit(): { peer: { principal: { kind: 'owner' } } } }
  webServer: { register(route: { handler: Dispatch }): Dispose }
}, config: { engines: string[]; engineModules: string[] }) => void
type Mock = {
  calls: { text: string; media: EngineMedia[] }[]
  hold(): { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }
}
type Upload = EngineMedia | { type: 'file'; name: string; mimeType?: string; data: string }
type Created = { id: string }
type Session = { messages: { text: string; attachments: {
  name: string; type: Upload['type']; mimeType: string; previewId: string
}[] }[] }
type Preview = { path: string; text?: string; data?: string; mediaKind?: string; documentKind?: string }

async function attachmentFixture(t: TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(),prefix))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const disposers = new Set<Dispose>()
  t.after(async () => {
    try {
      for (const dispose of disposers) await dispose()
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(dir,{recursive:true,force:true})
    }
  })
  function mount(apply: Apply, moduleUrl: string, officeKit?: OfficeKit) {
    const { call, dispose } = mountPlugin(apply,moduleUrl,officeKit)
    disposers.add(dispose)
    return { call, async dispose() {
      await dispose()
      disposers.delete(dispose)
    } }
  }
  return { dir, mount }
}

test('generic uploads use private session paths, retain previews and preserve native media', async t => {
  const { dir, mount } = await attachmentFixture(t,'dchat-attachments-')
  const fixture = `
    import { randomUUID } from 'node:crypto'
    export const calls = []
    export let gate
    export function hold() {
      const entered = Promise.withResolvers()
      const released = Promise.withResolvers()
      gate = { entered, released }
      return gate
    }
    function start({resumeId} = {}) {
      return {id:resumeId ?? randomUUID(),options:[],capabilities:{image:true,audio:true},
        prompt(text,media){calls.push({text,media});return {stopReason:'end_turn'}}, close(){}}
    }
    export const engine = {id:'mock',label:'Mock',start,fork:()=>start(),deleteSession(){},
      async resolvePrompt({text,attachmentCount,adapter}) {
        if (text === '/compact' && attachmentCount) throw Object.assign(Error('Command excludes attachments'),{status:400})
        if (gate && !adapter) {
          const pending = gate
          pending.entered.resolve()
          await pending.released.promise
          gate = undefined
        }
      },
    }
  `
  const modulePath = join(dir,'mock.mjs')
  await writeFile(modulePath,fixture)
  const moduleUrl = pathToFileURL(modulePath).href
  const mock: Mock = await import(moduleUrl)
  const { apply } = await fixturePlugin<Dispatch>()
  const { call, dispose } = mount(apply,moduleUrl)
  const create = () => call<Created>('POST','',{engine:'mock',cwd:dir})
  const source = (await create()).data.id
  const sibling = (await create()).data.id
  const upload = (attachments: Upload[],text='') => call('POST',`/${source}/prompt`,{text,attachments})
  const file = (name: string,text: string | Buffer,mimeType?: string): Upload => ({name,type:'file',mimeType,data:Buffer.from(text).toString('base64')})
  const image: EngineMedia = {name:'dot.png',type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9UvxXt8AAAAASUVORK5CYII='}
  const audio: EngineMedia = {name:'native.wav',type:'audio',mimeType:'audio/wav',data:'AAEC'}
  const workspaceFile = (id: string,path: string) => call<Preview>('GET',`/${id}/file?path=${encodeURIComponent(path)}`)
  const getAttachment = (id: string,key: string) => call<Preview>('GET',`/${id}/attachment?key=${key}`)
  const getMessages = async (id=source) => (await call<Session>('GET',`/${id}`)).data.messages
  const store = join(dir,'direct-chat')
  const media = join(store,'media',source)
  const promptMarker = 'Attached files (local paths):\n'

  assert.equal((await upload([{...file('bad.txt',''),data:'AA=A'}])).status,400)
  assert.equal((await upload([{...image,data:''}])).status,400)
  assert.equal((await upload([file('bad.txt','', 'text/plain\n')])).status,400)
  assert.equal((await upload(Array.from({length:17},(_,index)=>file(`${index}.txt`,'')))).status,400)
  assert.equal((await upload([file('first.bin',Buffer.alloc(8*1024*1024)),file('over.bin','a')])).status,413)
  assert.equal((await upload([file('note.md','fixture')],'/compact')).status,400)
  assert.equal(mock.calls.length,0)
  assert.deepEqual(await getMessages(),[])

  const unlock = blockSessionWrites(store)
  try {
    assert.equal((await upload([file('note.md','rollback fixture'),image])).status,500)
    assert.deepEqual(await getMessages(),[])
    assert.deepEqual(await readdir(media),[])
  } finally {
    unlock()
  }

  const gate = mock.hold()
  const submitted = upload([file('..\\private\\example\n.md','hello'),file('empty.txt',''),file('fallback.wav',Buffer.from([0,1,2,3]),'audio/wav'),image,audio],'Use these files')
  await gate.entered.promise
  assert.equal((await upload([file('overlap.txt','busy fixture')])).status,409)
  gate.released.resolve()
  assert.equal((await submitted).status,202)
  await setImmediate()
  const [{text,attachments}] = await getMessages()
  assert.equal(text,'Use these files')
  assert.deepEqual(attachments.map(({name,type,mimeType})=>[name,type,mimeType]),[
    ['example_.md','file','application/octet-stream'],['empty.txt','file','application/octet-stream'],
    ['fallback.wav','file','audio/wav'],['dot.png','image','image/png'],['native.wav','audio','audio/wav'],
  ])
  assert.equal(mock.calls.length,1)
  assert.deepEqual(mock.calls[0].media,[image,audio])
  assert.ok(mock.calls[0].text.startsWith('Use these files\n\n'+promptMarker))
  const [reference,empty]: {path: string}[] = JSON.parse(mock.calls[0].text.split(promptMarker)[1])
  assert.deepEqual(reference,{name:'example_.md',mimeType:'application/octet-stream',path:join(media,attachments[0].previewId+'.md')})
  assert.equal(await readFile(reference.path,'utf8'),'hello')
  assert.equal((await stat(empty.path)).size,0)
  if (process.platform !== 'win32') {
    assert.equal((await stat(reference.path)).mode & 0o777,0o600)
    assert.equal((await stat(media)).mode & 0o777,0o700)
  }
  assert.ok(!savedSession(store,source).includes(reference.path))
  assert.deepEqual((await getAttachment(source,attachments[0].previewId)).data,{path:'example_.md',text:'hello',truncated:false})
  assert.equal((await getAttachment(source,attachments[1].previewId)).data.text,'')
  assert.equal((await getAttachment(source,attachments[3].previewId)).data.data,image.data)
  assert.equal((await getAttachment(sibling,attachments[0].previewId)).status,404)
  assert.equal((await getAttachment(source,'..')).status,404)
  assert.equal((await workspaceFile(source,reference.path)).data.text,'hello')
  assert.equal((await workspaceFile(sibling,reference.path)).status,403)
  assert.equal((await call<{entries: {name: string}[]}>('GET',`/${source}/files?path=direct-chat`)).data.entries.some(entry=>entry.name==='media'),false)
  assert.equal((await call('GET',`/${source}/files?path=direct-chat/media/${source}`)).status,403)
  await symlink(reference.path,join(dir,'linked.md'))
  assert.equal((await workspaceFile(sibling,'linked.md')).status,403)

  const mediaQuery = `/media?attachment=${attachments[2].previewId}`
  assert.equal((await getAttachment(source,attachments[2].previewId)).data.mediaKind,'audio')
  const partial = await call('GET',`/${source}${mediaQuery}`,undefined,{range:'bytes=1-2'})
  assert.equal(partial.status,206)
  assert.equal(partial.headers['Content-Type'],'audio/wav')
  assert.deepEqual(partial.bytes,Buffer.from([1,2]))
  assert.equal((await call('GET',`/${sibling}${mediaQuery}`)).status,404)

  assert.equal((await upload([file('example_.md','second')])).status,202)
  await setImmediate()
  const latest = (await getMessages()).at(-1)
  assert(latest)
  const duplicate = latest.attachments[0]
  assert.notEqual(duplicate.previewId,attachments[0].previewId)
  assert.equal((await getAttachment(source,duplicate.previewId)).data.text,'second')
  assert.equal((await getAttachment(source,attachments[0].previewId)).data.text,'hello')

  const fork = await call<Created>('POST',`/${source}/fork`,{})
  assert.equal(fork.status,201)
  assert.deepEqual(await getMessages(fork.data.id),await getMessages())
  assert.equal((await getAttachment(fork.data.id,attachments[0].previewId)).data.text,'hello')
  const removed = await call('DELETE',`/${source}`,{confirmId:source})
  assert.equal(removed.status,200)
  await assert.rejects(stat(media),{code:'ENOENT'})
  assert.equal((await getAttachment(fork.data.id,attachments[0].previewId)).data.text,'hello')
  await dispose()
  const reopened = mount(apply,moduleUrl)
  assert.equal((await reopened.call<Preview>('GET',`/${fork.data.id}/attachment?key=${attachments[0].previewId}`)).data.text,'hello')
})

test('document routes return scoped preview bytes and use the host Office converter', async t => {
  const { dir, mount } = await attachmentFixture(t,'dchat-documents-')
  const modulePath = join(dir,'mock.mjs')
  await writeFile(modulePath,`import {randomUUID} from 'node:crypto';
    import {join} from 'node:path';
    export const engine = {id:'mock',label:'Mock',start:()=>({id:randomUUID(),options:[],
      prompt:()=>({stopReason:'end_turn'}),close(){}}),readableRoots:({cwd})=>[join(cwd,'../shared')]};`)
  const workspace = join(dir,'workspace')
  const shared = join(dir,'shared')
  await mkdir(workspace)
  await mkdir(shared)
  const html = '<script>globalThis.testDocumentFixture = true</script>'
  const pdf = Buffer.from('%PDF-1.7\nfixture\n%%EOF')
  const office = Buffer.from('generated Office test input')
  await writeFile(join(workspace,'example.html'),html)
  await writeFile(join(workspace,'fake.pdf'),html)
  await writeFile(join(workspace,'example.pdf'),pdf)
  await writeFile(join(workspace,'example.csv'),'name,quantity\none,1\n')
  await writeFile(join(workspace,'example.txt'),'plain text')
  await writeFile(join(workspace,'example.docx'),office)
  await writeFile(join(shared,'sample.xlsx'),Buffer.from([0x50,0x4b,0x03,0x04]))
  await writeFile(join(dir,'secret.pptx'),office)
  await symlink(join(dir,'secret.pptx'),join(workspace,'escape.pptx'))

  const converted: string[] = []
  let replaceSource = false
  const converter: OfficeKit = { async convert({extension,priority,source}, signal) {
    assert.equal(priority,'foreground')
    assert.equal(source.bytes,office.length)
    assert.equal(signal.aborted,false)
    if (replaceSource) await writeFile(join(workspace,'example.docx'),'new Office fixture')
    const input = await source.read(signal, office.length)
    assert.equal(input.version,source.version)
    assert.deepEqual(input.bytes,office)
    converted.push(extension)
    return { pdf }
  }}
  const entry = '../index.mjs?document-routes-test'
  const {apply}: {apply: Apply} = await import(entry)
  const moduleUrl = pathToFileURL(modulePath).href
  const {call} = mount(apply,moduleUrl,converter)
  const create = async () => (await call<Created>('POST','',{engine:'mock',cwd:workspace})).data.id
  const source = await create()
  const sibling = await create()
  const document = (path: string,headers?: {range: string}) => call('GET',`/${source}/document?${new URLSearchParams({path})}`,undefined,headers)
  const metadata = (path: string) => call<Preview>('GET',`/${source}/file?${new URLSearchParams({path})}`)
  assert.deepEqual((await metadata('example.pdf')).data,{path:join(workspace,'example.pdf'),
    documentKind:'pdf',mimeType:'application/pdf',size:pdf.length,truncated:false})
  assert.equal((await metadata('example.html')).data.documentKind,'html')
  assert.equal((await metadata('example.csv')).data.documentKind,'spreadsheet')
  assert.equal((await metadata('example.docx')).data.documentKind,'pdf')
  const htmlResponse = await document('example.html')
  assert.equal(htmlResponse.headers['Content-Type'],'application/octet-stream')
  assert.equal(htmlResponse.headers['Content-Disposition'],'attachment')
  assert.equal(htmlResponse.headers['X-Content-Type-Options'],'nosniff')
  assert.equal(htmlResponse.bytes.toString(),html)
  assert.equal((await document('example.csv')).bytes.toString(),'name,quantity\none,1\n')
  assert.deepEqual((await document(pathToFileURL(join(shared,'sample.xlsx')).href)).bytes,Buffer.from([0x50,0x4b,0x03,0x04]))
  const pdfResponse = await document('example.pdf',{range:'bytes=0-4'})
  assert.equal(pdfResponse.status,206)
  assert.equal(pdfResponse.headers['Content-Type'],'application/pdf')
  assert.equal(pdfResponse.bytes.toString(),'%PDF-')
  assert.equal((await document('fake.pdf')).status,415)
  assert.equal((await document('example.txt')).status,415)
  assert.equal((await document('escape.pptx')).status,403)
  assert.deepEqual((await document('example.docx')).bytes,pdf)

  await call('POST',`/${source}/prompt`,{text:'',attachments:[{
    name:'slides.pptx',type:'file',mimeType:'application/octet-stream',data:office.toString('base64'),
  }]})
  await setImmediate()
  const {previewId} = (await call<Session>('GET',`/${source}`)).data.messages[0].attachments[0]
  assert.equal((await call<Preview>('GET',`/${source}/attachment?key=${previewId}`)).data.path,'slides.pptx')
  assert.deepEqual((await call('GET',`/${source}/document?attachment=${previewId}`)).bytes,pdf)
  assert.equal((await call('GET',`/${sibling}/document?attachment=${previewId}`)).status,404)
  const privatePath = join(dir,'direct-chat','media',source,previewId+'.pptx')
  assert.equal((await call('GET',`/${sibling}/document?${new URLSearchParams({path:privatePath})}`)).status,403)
  await t.test('downloads stream original bytes from the workspace tree only', async () => {
    const download = (path: string,id=source) => call('GET',`/${id}/download?${new URLSearchParams({path})}`)
    const name = process.platform === 'win32' ? '原始 100%文档.docx' : '原始 "文档".docx'
    await writeFile(join(workspace,name),office)
    const original = await download(name)
    assert.equal(original.status,200)
    assert.equal(original.headers['Content-Type'],'application/octet-stream')
    assert.equal(original.headers['X-Content-Type-Options'],'nosniff')
    assert.equal(original.headers['Cache-Control'],'no-store')
    assert(typeof original.headers['Content-Disposition'] === 'string')
    assert.match(original.headers['Content-Disposition'],/^attachment; filename="[\x20-\x21\x23-\x5b\x5d-\x7e]+";/)
    assert.ok(original.headers['Content-Disposition'].endsWith(`filename*=UTF-8''${encodeURIComponent(name)}`))
    assert.deepEqual(original.bytes,office)
    const head = (path: string) => call('HEAD',`/${source}/download?${new URLSearchParams({path})}`)
    const available = await head(name)
    assert.equal(available.status,200)
    assert.deepEqual(available.headers,original.headers)
    assert.equal(available.bytes.length,0)
    assert.equal((await head('missing')).status,404)
    assert.equal((await head('escape.pptx')).status,403)
    assert.equal((await download(join(workspace,name))).status,400)
    assert.equal((await download(pathToFileURL(join(shared,'sample.xlsx')).href)).status,400)
    await symlink(join(shared,'sample.xlsx'),join(workspace,'shared.xlsx'))
    assert.equal((await download('shared.xlsx')).status,403)

    const enclosing = (await call<Created>('POST','',{engine:'mock',cwd:dir})).data.id
    await call('POST',`/${enclosing}/prompt`,{text:'',attachments:[{
      name:'private.pptx',type:'file',mimeType:'application/octet-stream',data:office.toString('base64'),
    }]})
    await setImmediate()
    const own = (await call<Session>('GET',`/${enclosing}`)).data.messages[0].attachments[0].previewId
    const ownPrivate = join('direct-chat','media',enclosing,own+'.pptx')
    assert.equal((await download(ownPrivate,enclosing)).status,403)
    await symlink(join(dir,ownPrivate),join(dir,'private-link.pptx'))
    assert.equal((await download('private-link.pptx',enclosing)).status,403)
    assert.equal((await download(join('direct-chat','media',source,previewId+'.pptx'),enclosing)).status,403)
    assert.equal((await download('escape.pptx')).status,403)
    assert.equal((await download('../secret.pptx')).status,403)
    assert.equal((await download('missing')).status,404)
    assert.equal((await download('.')).status,415)
    assert.equal((await call('GET',`/${source}/download`)).status,400)
    assert.equal((await download(name,'00000000-0000-4000-8000-000000000000')).status,404)

    await writeFile(join(workspace,'empty'),'')
    const empty = await download('empty')
    assert.equal(empty.status,200)
    assert.equal(empty.headers['Content-Length'],0)
    assert.equal(empty.bytes.length,0)

    const bytes = Buffer.alloc(32 * 1024 * 1024 + 1,0xff)
    bytes[0] = 0
    await writeFile(join(workspace,'large.bin'),bytes)
    const large = await download('large.bin')
    assert.equal(large.status,200)
    assert.equal(large.headers['Content-Length'],bytes.length)
    assert.deepEqual(large.bytes,bytes)
  })
  assert.deepEqual(converted,['docx','pptx'])
  replaceSource = true
  assert.equal((await document('example.docx')).status,409)
  const unavailable = mount(apply,moduleUrl)
  const noConverter = (await unavailable.call<Created>('POST','',{engine:'mock',cwd:workspace})).data.id
  assert.equal((await unavailable.call('GET',`/${noConverter}/document?path=example.docx`)).status,503)
})

function mountPlugin(apply: Apply,moduleUrl: string,officeKit?: OfficeKit) {
  const hooks: {handler?: Dispatch; dispose?: Dispose} = {}
  apply({
    effect(fn){hooks.dispose=fn()},
    get(name){return name === 'officeKit' ? officeKit : undefined},
    connection:{admit(){return {peer:{principal:{kind:'owner'}}}}},
    webServer:{register(route){hooks.handler=route.handler;return ()=>{}}},
  },{engines:[],engineModules:[moduleUrl]})
  const {handler,dispose} = hooks
  assert(handler && dispose)
  return {dispose,async call<T = unknown>(method: string,suffix: string,body?: object,headers: Record<string,string>={}) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),{
      url:'/api/direct-chat/sessions'+suffix, method, headers:{'content-type':'application/json',...headers},
    })
    const chunks: Buffer[] = []
    const res: Response = Object.assign(new Writable({write(chunk: Buffer,encoding,done){chunks.push(chunk);done()}}),{
      writeHead(status: number,headers: Record<string,string | number>) {
        return Object.assign(this,{status,headers,headersSent:true})
      },
    })
    await handler(req,res)
    const bytes = Buffer.concat(chunks)
    const {status,headers: responseHeaders} = res
    assert(responseHeaders)
    const type = responseHeaders['Content-Type']
    const json = typeof type === 'string' && type.startsWith('application/json')
    const data: T | undefined = json ? JSON.parse(bytes.toString()) : undefined
    return {status,headers:responseHeaders,
      get data() { assert(data !== undefined); return data },
      get bytes() { assert(!json); return bytes },
    }
  }}
}
