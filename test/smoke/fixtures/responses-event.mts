import type { ServerResponse } from 'node:http'

type FixtureUsage = {
  input_tokens: number; output_tokens: number; total_tokens: number
  input_tokens_details?: { cached_tokens: number }; output_tokens_details?: { reasoning_tokens: number }
}

export function sendFixtureResponse(res: ServerResponse, text: string,
  { commentary, usage }: { commentary?: string; usage?: FixtureUsage } = {}) {
  res.writeHead(200,{'content-type':'text/event-stream'})
  const send=(type: string, fields: object)=>res.write('data: '+JSON.stringify({type,...fields})+'\n\n')
  const id='resp_'+Date.now()
  const replies=commentary ? [[commentary,'commentary'],[text,'final_answer']] : [[text]]
  const output=replies.map(([text,phase],i)=>({id:`${id}_msg_${i}`,type:'message',role:'assistant',status:'completed',
    ...(phase ? {phase} : {}),content:[{type:'output_text',text,annotations:[]}]}))
  send('response.created',{response:{id,status:'in_progress'}})
  for (const [i,item] of output.entries()) {
    send('response.output_item.added',{output_index:i,item:{...item,status:'in_progress',content:[]}})
    send('response.output_text.delta',{item_id:item.id,output_index:i,content_index:0,delta:item.content[0].text})
    send('response.output_item.done',{output_index:i,item})
  }
  send('response.completed',{response:{id,status:'completed',output,...(usage && {usage})}})
  res.end()
}
