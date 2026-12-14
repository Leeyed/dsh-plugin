import type { ForgeDiffFile, ForgeDiffHunk, ForgeLocalDiff } from '@deepseek-ai/dsh-experimental-client-ui-forge/types'
import { localDiffScopes } from './forge-review-drafts.mts'

export type LocalDiffScope = typeof localDiffScopes[number]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isLineCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isHunk(value: unknown): value is ForgeDiffHunk {
  return isRecord(value) && isLineCount(value.oldStart) && isLineCount(value.oldLines) &&
    isLineCount(value.newStart) && isLineCount(value.newLines) && Array.isArray(value.lines) &&
    value.lines.every((line: unknown) => typeof line === 'string')
}

function isFile(value: unknown): value is ForgeDiffFile {
  return isRecord(value) && typeof value.path === 'string' &&
    (value.previousPath === null || typeof value.previousPath === 'string') &&
    (value.status === 'added' || value.status === 'deleted' || value.status === 'modified' || value.status === 'renamed') &&
    typeof value.binary === 'boolean' && typeof value.oversized === 'boolean' && typeof value.untracked === 'boolean' &&
    isLineCount(value.additions) && isLineCount(value.deletions) && Array.isArray(value.hunks) && value.hunks.every(isHunk) &&
    (value.layer === 'interface' || value.layer === 'implementation' || value.layer === 'test') && typeof value.digest === 'string'
}

function isLocalDiff(value: unknown): value is ForgeLocalDiff {
  return isRecord(value) && (value.base === null || typeof value.base === 'string') &&
    isLineCount(value.omitted) && Array.isArray(value.files) && value.files.every(isFile)
}

export function changesStatus(error: unknown) {
  return isRecord(error) && typeof error.status === 'number' ? error.status : undefined
}

async function readChanges(id: string, action: 'diff' | 'diff-text', parameters: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`/api/direct-chat/sessions/${encodeURIComponent(id)}/${action}?${new URLSearchParams(parameters)}`, {
    signal, credentials: 'same-origin',
  })
  if (!response.ok) throw Object.assign(new Error('Could not read workspace changes'), { status: response.status })
  return response.json()
}

export async function readForgeDiff(id: string, scope: LocalDiffScope, signal: AbortSignal) {
  const value = await readChanges(id, 'diff', { scope }, signal)
  if (!isLocalDiff(value)) throw new Error('Invalid workspace changes')
  return value
}

export async function readForgeDiffText(id: string, scope: LocalDiffScope, file: Pick<ForgeDiffFile, 'path' | 'digest'>, signal: AbortSignal) {
  const value = await readChanges(id, 'diff-text', { scope, path: file.path, digest: file.digest }, signal)
  if (value === null) throw new Error('Invalid workspace diff context')
  return isRecord(value) && typeof value.text === 'string' ? value.text : undefined
}
