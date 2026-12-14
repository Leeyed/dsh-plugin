import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// DSH renders a `single` slot with only its lowest-priority occupant, so a plugin
// registration there replaces DSH's own control even when the component renders
// null. These cells must stay unoccupied by this plugin's client bundle.
const SHIPPED_SINGLE_SLOTS = [
  'conversation.hero.agentPreset', // the agent-preset chip on the new-session screen
] as const

test('the client bundle leaves DSH single-cell controls to the host', async () => {
  const bundle = await readFile(new URL('../ui/client.js', import.meta.url), 'utf8')
  for (const slot of SHIPPED_SINGLE_SLOTS) {
    assert.equal(
      bundle.includes(`name: "${slot}"`),
      false,
      `ui/client.js registers into the single slot "${slot}", which hides DSH's own control; use a list slot instead`,
    )
  }
})
