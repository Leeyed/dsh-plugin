import assert from 'node:assert/strict'
import type { Server } from 'node:net'

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isPlaywrightModule(value: unknown): value is Pick<typeof import('playwright'), 'chromium'> {
  return isObject(value) && isObject(value.chromium) && typeof value.chromium.launch === 'function'
}

export function jsonObject(value: unknown): Record<string, unknown> {
  assert.ok(isObject(value), 'Expected a JSON object')
  return value
}

export function jsonRows(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value), 'Expected a JSON array')
  const rows: readonly unknown[] = value
  return rows.map(jsonObject)
}

export function jsonString(value: unknown): string {
  assert.ok(typeof value === 'string', 'Expected a JSON string')
  return value
}

export function listeningPort(server: Server): number {
  const address = server.address()
  assert.ok(address && typeof address === 'object', 'Expected a listening TCP server')
  return address.port
}
