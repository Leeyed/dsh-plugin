import { createServer } from 'node:http'

type FixtureInput = { model: string; stream?: boolean; system?: unknown
  messages: { role: string; content: string | { type: string; text?: string }[] }[] }
export type ClaudeFixtureRequest<Route extends string | number> = Pick<FixtureInput, 'messages' | 'system'> & { route: Route }

export function claudeProvider<Route extends string | number>(route: Route, requests: {
  push(request: ClaudeFixtureRequest<Route>): unknown; readonly length: number
}) {
  return createServer(async (req,res) => {
    let body = ''; for await (const part of req) body += part
    if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) return res.writeHead(404).end()
    if (req.headers['x-api-key']!==`fixture-${route}`) return res.writeHead(401).end()
    const input: FixtureInput = JSON.parse(body)
    requests.push({route,messages:input.messages,system:input.system})
    const text=`fixture-reply-${route}`, usage={input_tokens:12,output_tokens:4}
    const message={type:'message',id:`msg_${requests.length}`,role:'assistant',model:input.model,usage}
    if (!input.stream) return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...message,content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null}))
    res.writeHead(200,{'content-type':'text/event-stream'})
    for(const event of [
      {type:'message_start',message:{...message,content:[],stop_reason:null,stop_sequence:null}},
      {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text}},
      {type:'content_block_stop',index:0},
      {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage},
      {type:'message_stop'},
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    res.end()
  })
}
