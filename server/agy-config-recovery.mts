import { createHash } from 'node:crypto'
import { constants, writeFileSync, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, readdir, readFile, readlink, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

// A PID is only meaningful in the same boot and PID namespace. The empty marker
// binds both owners to the original private directories without storing paths.
const markerPattern = /^\.dc-agy-v1-([1-9]\d{0,9})-([1-9]\d{0,9})-[a-f\d]{64}$/
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
type Entry = { name: string; identity: string; children?: Entry[] }

function identity(info: BigIntStats) {
  if (Number(info.uid) !== process.getuid?.()) throw Error()
  const id = `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.mode}`
  if (info.isDirectory() && (info.mode & 0o7022n) === 0n) return id
  if ((!info.isFile() && !info.isSymbolicLink()) || info.nlink !== 1n) throw Error()
  return `${id}:${info.ctimeNs}:${info.size}`
}

const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`
async function mountId(handle: FileHandle) {
  const id = /^mnt_id:\s*(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8'))?.[1]
  if (!id) throw Error()
  return id
}

// Only metadata is hashed. Do not follow policy links, read MCP contents, or
// enumerate across mounts. Bound inspection even for a damaged private tree.
async function snapshot(directory: string, handle: FileHandle, signal?: AbortSignal) {
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
  const namespace = await readlink('/proc/self/ns/pid')
  if (!/^[a-f\d-]{36}$/.test(boot) || !/^pid:\[\d+\]$/.test(namespace)) throw Error()
  const mount = await mountId(handle)
  const rootInfo = await handle.stat({ bigint: true })
  if ((rootInfo.mode & 0o7777n) !== 0o700n) throw Error()
  const root = identity(rootInfo)
  if (root !== identity(await lstat(directory, { bigint: true }))) throw Error()
  let remaining = 4112
  async function visit(parent: FileHandle, name: string, depth: number): Promise<Entry> {
    signal?.throwIfAborted()
    if (--remaining < 0 || depth > 20 || name.includes('\ufffd')) throw Error()
    const path = join(fdPath(parent), name)
    const info = await lstat(path, { bigint: true })
    const id = identity(info)
    if (depth === 1 && name === '.migrated' && (!info.isFile() || info.size !== 0n)) throw Error()
    if (!info.isDirectory()) return { name, identity: id }
    const folder = await open(path, dirFlags)
    try {
      if (await mountId(folder) !== mount || identity(await folder.stat({ bigint: true })) !== id) throw Error()
      const children: Entry[] = []
      for await (const item of await opendir(fdPath(folder))) children.push(await visit(folder, item.name, depth + 1))
      children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      return { name, identity: id, children }
    } finally { await folder.close() }
  }
  const tree = await visit(handle, 'config', 0)
  if (!tree.children) throw Error()
  // AGY creates these two empty entries after startup. A project with any
  // contents, a nonempty migration marker or a link is not disposable.
  const installed = tree.children.filter(item => item.name !== '.migrated' && !(item.name === 'projects' && item.children?.length === 0))
  const key = createHash('sha256').update(JSON.stringify([boot, namespace, directory, root, tree.identity, installed])).digest('hex')
  return { key, tree, mount }
}

function marker(key: string, host: number, child: number) {
  const digest = createHash('sha256').update(`${key}:${host}:${child}`).digest('hex')
  return `.dc-agy-v1-${host}-${child}-${digest}`
}

export async function prepareAgyRecovery(directory: string, signal?: AbortSignal) {
  const handle = await open(directory, dirFlags)
  let key: string
  try { key = (await snapshot(directory, handle, signal)).key }
  finally { await handle.close() }
  return (pid: number | undefined) => {
    if (!pid) return
    try {
      writeFileSync(join(directory, marker(key, process.pid, pid)), '', { flag: 'wx', mode: 0o600 })
    } catch { /* Recovery is optional; normal disposal still follows child exit. */ }
  }
}

function gone(pid: number) {
  try { process.kill(pid, 0); return false }
  catch (error) { return error instanceof Error && 'code' in error && error.code === 'ESRCH' }
}

async function removeVerified(parent: FileHandle, entry: Entry, mount: string) {
  const path = join(fdPath(parent), entry.name)
  if (identity(await lstat(path, { bigint: true })) !== entry.identity) throw Error()
  if (!entry.children) return unlink(path)
  const folder = await open(path, dirFlags)
  try {
    if (await mountId(folder) !== mount || identity(await folder.stat({ bigint: true })) !== entry.identity) throw Error()
    for (const child of entry.children) await removeVerified(folder, child, mount)
  } finally { await folder.close() }
  await rmdir(path)
}

async function recover(directory: string, signal?: AbortSignal) {
  const handle = await open(directory, dirFlags)
  try {
    const root = fdPath(handle)
    const names = await readdir(root)
    if (names.length !== 2 || !names.includes('config')) return
    const name = names.find(item => markerPattern.test(item))
    if (!name) return
    const [, owner, cli] = markerPattern.exec(name)!
    const host = Number(owner), child = Number(cli)
    if (!gone(host) || !gone(child)) return
    const file = join(root, name)
    const info = await lstat(file)
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.size || (info.mode & 0o7777) !== 0o600) return
    const { key, tree, mount } = await snapshot(directory, handle, signal)
    if (name !== marker(key, host, child)) return
    await removeVerified(handle, tree, mount)
    await unlink(file)
    await rmdir(directory)
  } finally { await handle.close() }
}

export async function recoverAgyConfigurations(parent: string, signal?: AbortSignal) {
  const entries = await readdir(parent).catch(() => [])
  for (const name of entries) {
    signal?.throwIfAborted()
    if (!/^agy-config-[a-zA-Z0-9]{6}$/.test(name)) continue
    // Unverified entries and races with another collector must not block launch.
    await recover(join(parent, name), signal).catch(() => {})
  }
  signal?.throwIfAborted()
}
