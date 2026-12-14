import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { TestContext } from 'node:test'

type Request = Readable & { url: string; method: string; headers: { cookie: string } }
type Response = EventEmitter & { writeHead(status: number): void; write(): void; end(str?: string): void }
type Dispatch = (req: Request, res: Response) => Promise<void>
type Dispose = () => void | Promise<void>
export type Apply = (ctx: {
  effect(fn: () => Dispose): void
  connection: { admit(req: Request): { peer: { principal: { kind: 'owner' } } } | { rejection: 401 } }
  webServer: { register(route: { handler: Dispatch }): () => void }
}) => void

export async function deleteFixture(t: TestContext, prefix: string) {
  const temp = await mkdtemp(join(tmpdir(), prefix))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(temp, { recursive: true, force: true })
  })
  return { temp, store: join(temp, 'direct-chat') }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

type SessionRow = { id: string; archived?: unknown; actions?: { delete?: unknown } }

function sessionRows(data: unknown) {
  assert(isRecord(data) && Array.isArray(data.sessions))
  assert(data.sessions.every((row: unknown): row is SessionRow =>
    isRecord(row) && typeof row.id === 'string' && (row.actions === undefined || isRecord(row.actions))))
  return data.sessions
}

export function mount(apply: Apply) {
  const hooks: { dispatch?: Dispatch; dispose?: Dispose } = {}
  apply({
    effect(fn) { hooks.dispose = fn() },
    connection: { admit(req) { return req.headers.cookie ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } } },
    webServer: { register(route) { hooks.dispatch = route.handler; return () => {} } },
  })
  const { dispatch, dispose } = hooks
  assert(dispatch && dispose)

  const call = async (method: string, suffix = '', body?: object, authenticated = true) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url: '/api/direct-chat/sessions' + suffix, method,
      headers: { 'content-type': 'application/json', cookie: authenticated ? 'auth' : '' },
    })
    let status: number | undefined
    let data: unknown
    const res = Object.assign(new EventEmitter(), {
      writeHead(code: number) { status = code },
      write() {},
      end(str?: string) { data = str && JSON.parse(str) },
    })
    await dispatch(req, res)
    return { status, data }
  }
  return { call, dispose, rows: async () => sessionRows((await call('GET')).data) }
}
