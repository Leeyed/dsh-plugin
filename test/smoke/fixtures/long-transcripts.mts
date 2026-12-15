import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const scenarios = [
  { engine: 'codex', turns: 566, outputSize: 0, composerVersion: 3 },
  { engine: 'codex', turns: 566, outputSize: 12000, composerVersion: 3 },
  { engine: 'claude', turns: 566, outputSize: 12000, composerVersion: 2 },
  { engine: 'agy', turns: 566, outputSize: 12000, composerVersion: 2 },
] as const

export const outputMarker = (engine: string, turn: number, tool: number) => `fixture-output-${engine}-${turn}-${tool}`

export async function seedLongTranscripts(dsh: string, cwd: string) {
  const fixtures = []
  // The two Codex records differ in output size, not message or tool count.
  for (const { engine, turns, outputSize, composerVersion } of scenarios) {
    const id = randomUUID()
    const messages = Array.from({ length: turns }, (_, i) => {
      const tools = Array.from({ length: 4 }, (_, j) => engine === 'codex' && i === turns - 2 && j === 3
        ? { kind:'search', title:'Web search: fixture web query', toolCallId:`call-${i}-${j}`, status:'completed' } : ({
        kind: 'execute', title: 'fixture', toolCallId: `call-${i}-${j}`, status: 'completed',
        execution: { command: `fixture-command-${j}`, exitCode: 0,
          output: outputSize ? `${outputMarker(engine, i, j)}\n${'x'.repeat(outputSize)}` : '' },
      }))
      return [
        { role: 'user', text: `Question ${i}` },
        { role: 'assistant', text: engine === 'agy' && i === turns - 3 ? ' ' : `Answer ${i}`,
          tools, steps: tools.map(tool => ({ kind: 'tool', tool })) },
      ]
    }).flat()
    const data = JSON.stringify({ id, cwd, engine, title: `Fixture ${engine} ${outputSize}`, messages,
      composerCapabilitiesVersion: composerVersion,
      ...(engine === 'claude' && { metrics:{contextUsed:120, contextSize:1000000} }) })
    await writeFile(join(dsh, 'direct-chat', `${id}.json`), data, { flag: 'wx' })
    fixtures.push({ id, engine, turns, large: outputSize > 0, recordBytes: Buffer.byteLength(data) })
  }
  return fixtures
}
