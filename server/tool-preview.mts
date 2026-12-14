import { copyExcerpt, textPrefix } from './preview-text.mjs'

const maxDiffHunks = 12
const maxDiffSideChars = 8 * 1024
export const maxReadLines = 200
const maxReadLineChars = 500
export const maxSearchPaths = 100
export const maxSearchMatches = 100
const maxToolErrorChars = 2048

type Fields<Key extends string> = Partial<Record<Key, unknown>>
type Location = { path: string; line?: number }
type SearchMatch = { lineNumber: number; line: string }

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value)
}

export function toolLocations(locations: unknown): Location[] {
  const seen = new Set<string>()
  const result: Location[] = []
  const entries: unknown[] = Array.isArray(locations) ? locations : []
  for (const entry of entries) {
    const location = entry as Fields<'path' | 'uri' | 'line'> | null | undefined
    const path = location?.path ?? location?.uri
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) continue
    const line = isSafeInteger(location?.line) && location.line > 0 ? location.line : undefined
    const key = JSON.stringify([path, line])
    if (seen.has(key)) continue
    seen.add(key)
    result.push(line === undefined ? { path } : { path, line })
  }
  return result
}

export function toolDiffs(diffs: unknown) {
  if (!Array.isArray(diffs) || !diffs.length) return undefined
  const result: { path: string; oldText: string | null; newText: string }[] = []
  for (const entry of diffs as unknown[]) {
    if (result.length >= maxDiffHunks) break
    const hunk = entry as Fields<'path' | 'oldText' | 'newText'> | null | undefined
    const path = hunk?.path
    if (typeof path !== 'string' || !path.trim() || path.includes('\0') || !hunk) continue
    if (hunk.oldText !== null && hunk.oldText !== undefined && typeof hunk.oldText !== 'string') continue
    if (typeof hunk.newText !== 'string') continue
    result.push({
      path,
      oldText: hunk.oldText == null ? null : textPrefix(hunk.oldText, maxDiffSideChars),
      newText: textPrefix(hunk.newText, maxDiffSideChars),
    })
  }
  return result.length ? result : undefined
}

// Short lines split out of a large result also need detaching, but not when
// revalidating an already bounded preview during transcript compaction.
function linePrefix(text: string, limit: number, split: boolean) {
  return split && text.length <= limit ? copyExcerpt(text) : textPrefix(text, limit)
}

export function toolRead(raw: unknown, split = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const read = raw as Fields<'lines' | 'totalLines' | 'label' | 'lang'>
  if (!Array.isArray(read.lines) || !isSafeInteger(read.totalLines) || read.totalLines < 0) return undefined
  const label = typeof read.label === 'string' && read.label.trim() ? textPrefix(read.label.trim(), 512) : undefined
  const lang = typeof read.lang === 'string' && read.lang.trim() ? textPrefix(read.lang.trim(), 48) : undefined
  const lines: { number: number; text: string }[] = []
  for (const entry of read.lines as unknown[]) {
    if (lines.length >= maxReadLines) break
    const row = entry as Fields<'number' | 'text'> | null | undefined
    if (!isSafeInteger(row?.number) || row.number < 1 || typeof row?.text !== 'string') continue
    lines.push({ number: row.number, text: linePrefix(row.text, maxReadLineChars, split) })
  }
  const totalLines = Math.max(read.totalLines, lines.at(-1)?.number ?? 0)
  return {
    ...(label ? { label } : {}),
    lines,
    totalLines,
    ...(lang ? { lang } : {}),
  }
}

export function toolSearch(raw: unknown, split = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const search = raw as Fields<'kind' | 'paths' | 'files' | 'total' | 'truncated'>
  if (search.kind === 'paths' && Array.isArray(search.paths)) {
    const paths: string[] = []
    for (const item of search.paths as unknown[]) {
      if (paths.length >= maxSearchPaths) break
      if (typeof item === 'string' && item && !item.includes('\0')) paths.push(linePrefix(item, 512, split))
    }
    const truncated = Boolean(search.truncated) || search.paths.length > paths.length
    const total = isSafeInteger(search.total) && search.total >= paths.length ? search.total : search.paths.length
    return { kind: 'paths' as const, paths, total, truncated }
  }
  if (search.kind === 'matches' && Array.isArray(search.files)) {
    const groups = search.files as (Fields<'path' | 'matches'> | null | undefined)[]
    const files: { path: string; matches: SearchMatch[] }[] = []
    let kept = 0
    let hitCap = false
    for (const group of groups) {
      if (kept >= maxSearchMatches) {
        hitCap = true
        break
      }
      if (typeof group?.path !== 'string' || !group.path || !Array.isArray(group.matches)) continue
      const matches: SearchMatch[] = []
      for (const entry of group.matches as unknown[]) {
        if (kept >= maxSearchMatches) {
          hitCap = true
          break
        }
        const match = entry as Fields<'lineNumber' | 'line'> | null | undefined
        if (!isSafeInteger(match?.lineNumber) || match.lineNumber < 1 || typeof match?.line !== 'string') continue
        matches.push({ lineNumber: match.lineNumber, line: linePrefix(match.line, maxReadLineChars, split) })
        kept++
      }
      if (matches.length) files.push({ path: linePrefix(group.path, 512, split), matches })
    }
    const rawTotal = groups.reduce((sum, group) => sum + (Array.isArray(group?.matches) ? group.matches.length : 0), 0)
    const truncated = Boolean(search.truncated) || hitCap
    const total = isSafeInteger(search.total) && search.total >= kept ? search.total : Math.max(kept, rawTotal)
    return { kind: 'matches' as const, files, total, truncated }
  }
  return undefined
}

export function toolErrorText(error: unknown) {
  if (typeof error !== 'string') return undefined
  const cleaned = error.replace(/<\/?tool_use_error>/gi, '').trim()
  return cleaned ? linePrefix(cleaned, maxToolErrorChars, cleaned.length !== error.length) : undefined
}

export function activity<Kind, Extra extends object = object>(kind: Kind, locations: unknown = [], extra?: Extra) {
  const paths = toolLocations(locations)
  return { kind, ...(paths.length ? { locations: paths } : {}), ...extra }
}
