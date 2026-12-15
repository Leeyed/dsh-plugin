import { createServer } from 'node:http'

export const nativeSeed = 'NATIVE_HANDOFF_SEED_PRIVATE'
export const nativeReply = 'NATIVE_HANDOFF_ASSISTANT_BODY'
export const cliReply = 'fixture-reply-browser'
export const holdPrompt = 'NATIVE_HANDOFF_HOLD_TURN'
export const holdReply = 'NATIVE_HANDOFF_HELD_TURN_DONE'
export const nativeDeliveryReply = 'NATIVE_HANDOFF_DELIVERY_CONSUMED'
export const sendPrompt = 'Review the recent messages, then send the plan to Claude'
export const toolReply = 'NATIVE_TOOL_RECEIPT_CONFIRMED'

export interface ModelMessage {
  role?: string
  content?: string | { type?: string; text?: string }[]
}

export function userTexts(messages: readonly ModelMessage[]): string[] {
  return messages.filter(m => m.role === 'user').flatMap(({ content }) =>
    typeof content === 'string' ? [content] : (content ?? []).flatMap(block =>
      block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
}

export async function startNativeHandoffProvider() {
  const inputs: ModelMessage[][] = []
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.split('?')[0]?.endsWith('/v1/messages')) {
      res.writeHead(404).end()
      return
    }
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      const { messages, model, tools } = JSON.parse(body) as { messages: ModelMessage[]; model: string; tools?:{name:string}[] }
      // Native runtime context can follow the actual user message in the wire request.
      const prompt = userTexts(messages).map(text => text.startsWith(`${sendPrompt} @会话「`) ? sendPrompt : text)
        .findLast(text => [nativeSeed, holdPrompt, cliReply, sendPrompt].includes(text))
      const id = `msg_native_fixture_${inputs.push(messages)}`
      if (prompt === holdPrompt) {
        held.resolve()
        await release.promise
      }
      const results = messages.flatMap(m=>Array.isArray(m.content) ? m.content.filter(b=>b.type==='tool_result') : [])
      const name = prompt===sendPrompt && results.length===0 ? 'read_session'
        : prompt===sendPrompt && results.length===1 && JSON.stringify(results).includes('CLI_HANDOFF_SEED_PRIVATE') ? 'send_to_session' : undefined
      const call = name && tools?.some(tool=>tool.name===name)
      const args = name==='read_session' ? {mode:'context'} : {text:'Plan draft'}
      const text = results.length===2 && JSON.stringify(results).includes('Sent. Delivery receipt:') ? toolReply
        : prompt === nativeSeed ? nativeReply : prompt === holdPrompt ? holdReply
        : prompt === cliReply ? nativeDeliveryReply : 'Native fixture response.'
      const usage = { input_tokens: 12, output_tokens: 4 }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [
        { type: 'message_start', message: { id, model, role: 'assistant', type: 'message', content: [], usage } },
        { type: 'content_block_start', index: 0, content_block: call ? {type:'tool_use',id:`call_${name}`,name,input:{}} : { type: 'text', text } },
        ...(call ? [{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify(args)}}] : []),
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage },
        { type: 'message_stop' },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      res.end()
    } catch {
      if (res.headersSent) res.destroy()
      else res.writeHead(400).end()
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Native fixture did not bind a loopback TCP port')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`, inputs, held: held.promise, release: () => release.resolve(),
    async close() {
      release.resolve()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
