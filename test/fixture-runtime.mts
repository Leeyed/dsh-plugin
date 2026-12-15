import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { PluginConfig } from '../server/plugin-host.mjs'

type Dispose = () => void | Promise<void>

export async function fixtureHome(t: TestContext, prefix: string) {
  const temp = await mkdtemp(join(tmpdir(), prefix))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  const cleanups: Dispose[] = []
  // Node runs after hooks in registration order. Close viewers and unload the
  // plugin before removing its SQLite files, which Windows locks while open.
  t.after(async () => {
    try {
      for (const stop of cleanups.reverse()) await stop()
    } finally {
      if (savedHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedHome
    }
    await rm(temp, { recursive: true, force: true })
  })
  return { temp, store: join(temp, 'direct-chat'), defer(stop: Dispose) { cleanups.push(stop) } }
}

type HttpFixture<Handler> = {
  effect(start: () => Dispose): void
  connection: { admit(req: Handler extends (req: infer Request, ...args: never[]) => unknown ? Request : never): {
    peer?: { principal: { kind: string } }; rejection?: number
  } }
  webServer: { register(route: { handler: Handler }): Dispose }
}

// Test hosts exercise only a subset of Node HTTP and DSH services. Keep those
// doubles local instead of widening the deployed plugin's host contract.
export async function fixturePlugin<Handler>(entry = new URL('../index.mjs', import.meta.url).href) {
  const plugin: { apply<Host extends HttpFixture<Handler>>(ctx: Host, config?: PluginConfig): void } = await import(entry)
  return plugin
}

/** Stage deployed modules first. Each fixture then installs its fake registry and native services. */
export async function copyFixtureRuntime(target: string): Promise<void> {
  await copyFile(new URL('../package.json', import.meta.url), join(target, 'package.json'))
  await copyFile(new URL('../index.mjs', import.meta.url), join(target, 'index.mjs'))
  for (const directory of ['engines', 'server', 'shared']) {
    const source = new URL(`../${directory}/`, import.meta.url)
    await mkdir(join(target, directory), { recursive: true })
    const entries = await readdir(source, { withFileTypes: true })
    await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith('.mjs')).map(entry =>
      copyFile(new URL(entry.name, source), join(target, directory, entry.name))))
  }
}
