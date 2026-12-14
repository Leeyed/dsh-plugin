import { access, constants, lstat, mkdir, open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

const maxEntries = 4096
const maxBytes = 64 * 1024 * 1024
const maxDepth = 16
const privateName = /^(?:\.|auth\.json$|credentials\.json$|antigravity-oauth-token$|acp-auth-state\.json$|id_(?:rsa|dsa|ecdsa|ed25519)$)|\.(?:key|pem|p12|pfx)$/i

export function skillConflict(reason: string) {
  return Object.assign(new Error(`Cannot install selected AGY skills: ${reason}`), { status: 409, code: 'agy_config_unavailable' })
}

// AGY checks the real path of each read. Keep the selected package inside the
// private config without linking back to mutable shared files.
export async function installAgySkills(selected: [string, string][], root: string, signal?: AbortSignal) {
  let remaining = maxBytes, entries = maxEntries
  const buffer = Buffer.alloc(64 * 1024)

  async function copyFile(input: FileHandle, target: string, size: number, executable: boolean) {
    if (size > remaining) throw skillConflict('combined size exceeds 64 MiB')
    remaining -= size
    const output = await open(target, 'wx', executable ? 0o700 : 0o600)
    try {
      while (size > 0) {
        signal?.throwIfAborted()
        const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size))
        if (!bytesRead) throw skillConflict('file changed during installation')
        await output.writeFile(buffer.subarray(0, bytesRead))
        size -= bytesRead
      }
    } finally { await output.close() }
  }

  async function install(path: string, expected: string, target: string, depth: number) {
    signal?.throwIfAborted()
    if (--entries < 0 || depth > maxDepth) throw skillConflict('exceeded 4096 entries or 16 levels')
    const info = await lstat(path, { bigint: true })
    const directory = info.isDirectory()
    if (!directory && (!info.isFile() || info.nlink !== 1n)) throw skillConflict('links and special files are unsupported')
    const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0))
    try {
      // Resolve children relative to a pinned directory even if the original path is replaced.
      const descriptor = `/proc/self/fd/${input.fd}`
      const verify = async () => {
        const current = await input.stat({ bigint: true })
        if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeNs !== info.ctimeNs ||
            current.size !== info.size || await realpath(descriptor) !== expected) throw skillConflict('package changed during installation')
      }
      await verify()
      if (directory) {
        await mkdir(target, { mode: 0o700 })
        for await (const { name } of await opendir(descriptor)) {
          if (privateName.test(name) || name.includes('\ufffd')) throw skillConflict('hidden, private or invalid file name')
          if (name.toLowerCase() === 'skill.md' && (depth !== 0 || name !== 'SKILL.md')) throw skillConflict('unexpected skill manifest')
          await install(join(descriptor, name), join(expected, name), join(target, name), depth + 1)
        }
      } else {
        const executable = (info.mode & 0o111n) !== 0n && await access(descriptor, constants.X_OK).then(() => true, () => false)
        await copyFile(input, target, Number(info.size), executable)
      }
      await verify()
    } finally { await input.close() }
  }

  try {
    for (const [name, source] of selected) {
      const target = join(root, name)
      await install(source, source, target, 0)
      if (!(await lstat(join(target, 'SKILL.md'))).isFile()) throw skillConflict('expected a SKILL.md file')
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && 'code' in error && error.code === 'agy_config_unavailable') throw error
    throw skillConflict('could not read or install the complete package')
  }
}
