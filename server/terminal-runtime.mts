import { createRequire } from 'node:module'

// The plugin may ship xterm while only the host provides the native PTY.
export function terminalRuntime(...modules: string[]) {
  const roots = [process.argv[1], new URL('../index.mjs', import.meta.url), '/usr/lib/node_modules/@deepseek-ai/dsh/package.json']
  for (const root of roots) {
    if (!root) continue
    try {
      const candidate = createRequire(root)
      // Under strict package layouts node-pty belongs to the subprocess provider.
      if (modules.length === 1 && modules[0] === 'node-pty') {
        try {
          const local = createRequire(candidate.resolve('@deepseek-ai/dsh-subprocess-local'))
          local.resolve('node-pty')
          return local
        } catch {}
      }
      for (const name of modules) candidate.resolve(name)
      return candidate
    } catch {}
  }
  throw new Error('DSH terminal runtime is unavailable')
}
