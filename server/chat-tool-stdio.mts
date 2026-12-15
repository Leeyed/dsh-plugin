import { createInterface } from 'node:readline'
import { chatToolTokenKey, chatToolUrl } from './cli-launch.mjs'

// ACP stdio transport for the plugin's private MCP endpoint, not a model endpoint.
const token = process.env[chatToolTokenKey]
const url = process.env.DSH_DIRECT_CHAT_MCP_URL
if (url && token) {
  const endpoint = chatToolUrl({url,token})
  const control = new AbortController()
  const input = createInterface({input:process.stdin,crlfDelay:Infinity})
  input.once('close', () => control.abort())
  for await (const line of input) {
    try {
      const response = await fetch(endpoint,{method:'POST',redirect:'error',signal:control.signal,
        headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:line})
      if (!response.ok) break
      if (response.status !== 202) process.stdout.write(JSON.stringify(await response.json())+'\n')
    } catch { break }
  }
}
