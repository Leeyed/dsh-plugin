import { createHash } from 'node:crypto'
import { hostService, nativeEnvValue, type EnvironmentServices, type HostContext } from './dsh-native-host.mjs'
import type { NativeEngine, NativeRoute, ResolvedNativeRoute } from './dsh-native-route-types.mjs'
import { senseNovaOrigin } from './dsh-native-selection.mjs'

type Awaitable<T> = T | Promise<T>
export type CredentialServices = EnvironmentServices & {
  credentials: { resolve(ref: string): Awaitable<{ value?: unknown } | undefined> }
  deepseekAccount: { resolveToken(baseURL: string): Awaitable<unknown> }
}
const claudeBearerOrigins = new Set([senseNovaOrigin, 'https://openrouter.ai', 'https://ai-gateway.vercel.sh', 'https://opencode.ai'])

export async function authorizedKey(ctx: HostContext<CredentialServices>, route: NativeRoute) {
  let value: unknown
  if (route.kind === 'account') {
    if (!route.baseURL) return
    value = await hostService(ctx, 'deepseekAccount')?.resolveToken(route.baseURL)
  } else {
    if (!route.ref) return
    const credentials = hostService(ctx, 'credentials')
    value = credentials ? (await credentials.resolve(route.ref))?.value : nativeEnvValue(ctx, route.ref)
  }
  const key = typeof value === 'string' ? value.trim() : undefined
  return key && !/[^\x21-\x7e]/.test(key) ? key : undefined
}

function usesClaudeBearer(route: ResolvedNativeRoute) {
  if (route.authStyle) return route.authStyle === 'bearer'
  try { return route.kind === 'pi' && claudeBearerOrigins.has(new URL(route.baseURL).origin) }
  catch { return false }
}

export function nativeAuthHeaders(headers: Headers, route: ResolvedNativeRoute, engine: NativeEngine, key: string) {
  if (engine === 'claude' && !headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01')
  if (route.kind === 'account') headers.set('x-dsh-auth-token', key)
  else if (engine === 'codex' || (engine === 'claude' && usesClaudeBearer(route))) headers.set('authorization', `Bearer ${key}`)
  else if (engine === 'agy') headers.set('x-goog-api-key', key)
  else headers.set('x-api-key', key)
  return headers
}

export const keyFingerprint = (key: string) => createHash('sha256').update(key).digest('hex')
export function nativeApiKey(route: NativeRoute, engine: NativeEngine, key: string) {
  if (route.requiresVertexApiKey && (key === 'gcp-vertex-credentials' || /^<[^>]+>$/u.test(key) || key.startsWith('auth_tokens/'))) return false
  return !(route.kind === 'pi' && engine === 'claude' && key.includes('sk-ant-oat'))
}

export async function nativeDshProbeAuth(ctx: HostContext<CredentialServices>, route: ResolvedNativeRoute, engine: NativeEngine) {
  const key = await authorizedKey(ctx, route)
  if (!key || !nativeApiKey(route, engine, key)) return
  const headers = nativeAuthHeaders(new Headers(route.headers), route, engine, key)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return { headers, authFingerprint: keyFingerprint(key) }
}
