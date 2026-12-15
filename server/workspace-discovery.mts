import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, parse, relative } from 'node:path'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import { persistedMap } from './session-view-state.mjs'
import { inside } from './workspace-contained.mjs'

type Options = {
  directory: string; home?: string; signal: AbortSignal; warn(message: string): void
  registry?: { list?(): readonly {path:string}[] | undefined; create?(path:string): unknown }
}
export type WorkspaceCandidate = { cwd: string; archived?: boolean; readOnly?: boolean; workspaceDiscovery?: false }
const manifests = ['package.json','pyproject.toml','Cargo.toml','go.mod','pom.xml','build.gradle','build.gradle.kts','CMakeLists.txt','Package.swift','composer.json']
const fingerprint = (cwd: string) => createHash('sha256').update(normalizeCwdKey(cwd)).digest('hex')

// Inspect the exact working directory only. Neither its basename nor a repository
// somewhere above it proves that a scratch conversation represents a project.
async function projectRoot(cwd: string, home: string, excluded: readonly string[]) {
  if (!isAbsolute(cwd) || cwd.startsWith('\\\\') || cwd.startsWith('//')) return
  const internal = (path:string) => {
    if (path === parse(path).root || excluded.some(root=>inside(root,path))) return true
    if (!inside(home,path)) return inside(tmpdir(),path)
    const local = relative(home,path)
    return !local || local.startsWith('.')
  }
  if (internal(cwd)) return
  const path = await realpath(cwd).catch(() => undefined)
  if (!path || internal(path)) return
  const marker = (name:string) => lstat(join(path,name)).catch(()=>undefined)
  const git = await marker('.git')
  if (git?.isDirectory() || git?.isFile()) return path
  if ((await Promise.all(manifests.map(marker))).some(file=>file?.isFile())) return path
}

export function workspaceDiscovery({directory,home=homedir(),signal,registry,warn}: Options) {
  const excluded = [process.env.DSH_HOME, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR,
    process.env.ANTIGRAVITY_GEMINI_DIR].filter((path): path is string => !!path && isAbsolute(path))
  const pending = new Set<string>()
  const checked = new Map<string,number>()
  let running: Promise<void> | undefined
  let seen: ReturnType<typeof persistedMap<true>> | undefined
  function disable() {
    seen = undefined
    warn('Direct Chat workspace discovery disabled: cannot preserve registration history.')
  }
  function remember(paths: string[]) {
    if (!seen || signal.aborted) return
    try { seen.update(paths.map(fingerprint), () => true) } catch { disable() }
  }
  if (registry?.create && registry.list) {
    try {
      seen = persistedMap(directory,'workspace-discovery.json',(value): value is true => value === true)
      remember((registry.list() ?? []).map(item=>item.path))
    } catch { disable() }
  }

  async function scan() {
    for (const cwd of pending) {
      if (!seen || signal.aborted) return
      const path = await projectRoot(cwd,home,excluded)
      if (!pending.delete(cwd)) continue
      if (!path) { checked.set(cwd, Date.now()+60_000); continue }
      const key = fingerprint(path)
      if (!seen || signal.aborted || seen.view.has(key) || !registry?.create) continue
      // Reserve before crossing the host write boundary. A deletion or restart
      // after the host commits must never cause a second automatic registration.
      remember([path])
      if (!seen) return
      try {
        if (!await registry.create(path)) throw new Error('No workspace returned')
      } catch {
        warn('Direct Chat could not register a discovered project.')
        if (!signal.aborted && !registry.list?.()?.some(item=>fingerprint(item.path)===key)) seen.update([key],()=>undefined)
      }
    }
  }
  function schedule(rows: readonly WorkspaceCandidate[]) {
    if (!seen || signal.aborted) return
    try {
      remember((registry?.list?.() ?? []).map(item=>item.path))
      const candidates = new Set(rows.filter(r=>!r.archived && !r.readOnly && r.workspaceDiscovery!==false && r.cwd).map(r=>r.cwd))
      for (const cwd of pending) if (!candidates.has(cwd)) pending.delete(cwd)
      for (const cwd of checked.keys()) if (!candidates.has(cwd)) checked.delete(cwd)
      for (const cwd of candidates) {
        if (!seen?.view.has(fingerprint(cwd)) && (checked.get(cwd) ?? 0) <= Date.now()) pending.add(cwd)
      }
      startScan()
    } catch { disable() }
  }
  function startScan() {
    if (running || !seen || signal.aborted || !pending.size) return
    running = scan().catch(disable).finally(()=>{
      running=undefined
      startScan()
    })
  }
  return { schedule, remember, drain: async () => { while (running) await running } }
}
