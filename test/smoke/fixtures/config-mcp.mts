import { existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

type Request = {id?: number | string; method: string; params?: {protocolVersion?: string; name?: string}}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params }: Request = JSON.parse(line)
  if (id === undefined) continue
  const gate = process.argv[4]
  if (method === 'tools/list' && gate) {
    writeFileSync(gate + '.waiting', 'waiting')
    const deadline = Date.now() + 5000
    while (!existsSync(gate) && Date.now() < deadline) await delay(10)
  }
  const result = method === 'initialize'
    ? { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'config-fixture', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'marker', description: 'Configuration probe', inputSchema: { type: 'object', properties: {} } }] }
    : method === 'tools/call' && params?.name === 'marker' ? { content: [{ type: 'text', text: process.argv[2] ?? 'fixture-marker' }] }
    : undefined
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Method not found' } }) }))
  if (method === 'tools/list' && process.argv[3]) writeFileSync(process.argv[3], 'ready')
}
