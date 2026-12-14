import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readOwnedAgyJson } from './agy-config-auth.mjs'
import { plainObject, standaloneAgyCommand, type NativeDefinition } from './session-mcp-definitions.mjs'

export type AgyStdioServer = { name: string; command: string; args: []; env: [] }

function inventory(file: string) {
  const uid = process.geteuid!()
  const config = dirname(file)
  for (const path of [dirname(config),config]) {
    const entry = lstatSync(path)
    if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022) || realpathSync(path) !== path) return
  }
  const raw = readOwnedAgyJson(file,uid,1024*1024,true)
  if (!plainObject(raw) || Object.keys(raw).some(key => key !== 'mcpServers')) return
  if (!Object.hasOwn(raw,'mcpServers')) return {}
  if (plainObject(raw.mcpServers)) return raw.mcpServers
}

function executable(command: string) {
  try {
    const file = lstatSync(command)
    if (!file.isFile() || (file.uid !== 0 && file.uid !== process.geteuid!()) || (file.mode & 0o022)) return false
    accessSync(command,constants.X_OK)
    return true
  } catch { return false }
}

// ACP adds rather than replaces servers. Even a disabled or malformed account
// entry owns its name. Unreadable inventories must not change native discovery.
export function portableAgyMcp(nativeFile: string, accountFile: string) {
  const servers = new Map<string,NativeDefinition & { command: string }>()
  if (process.platform !== 'linux' || nativeFile === accountFile) return servers
  try {
    const native = inventory(nativeFile)
    if (!native || !Object.keys(native).length) return servers
    const account = inventory(accountFile)
    if (!account) return servers
    const reserved = new Set(Object.keys(account).map(name => name.toLowerCase()))
    const seen = new Set<string>()
    for (const name of Object.keys(native)) {
      const key = name.toLowerCase()
      if (seen.has(key)) reserved.add(key)
      seen.add(key)
    }
    for (const [name,definition] of Object.entries(native)) {
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name) || reserved.has(name.toLowerCase()) || !plainObject(definition)) continue
      const command = standaloneAgyCommand(definition)
      if (command && executable(command)) servers.set(name,{...definition,command})
    }
  } catch { servers.clear() }
  return servers
}

export function agyDefaultMcpServers(nativeGemini: string, accountGemini: string): AgyStdioServer[] {
  const path = (root: string) => join(root,'config','mcp_config.json')
  const servers = portableAgyMcp(path(nativeGemini),path(accountGemini))
  return Array.from(servers, ([name,{command}]) => ({ name, command, args: [], env: [] }))
}
