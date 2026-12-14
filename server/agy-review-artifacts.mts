import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { lastAgyUserInputAt, listAgyReviewArtifacts } from './agy-artifacts.mjs'
import { agyDataDirectory, agyIdeDataDirectory } from './agy-session-history.mjs'
import { nativeUuid } from './native-history.mjs'
import { lastMessageRole, type SessionRecord } from './session-storage.mjs'
import { inside } from './workspace-contained.mjs'

type ReviewRecord = Pick<SessionRecord, 'engine' | 'remoteId' | 'agyHistoryProfileId' | 'lastUserPromptAt' | 'agyReviewDismissedAt'> & {
  messages?: readonly { role?: string }[]
}
type ReviewProvider = {
  reviewArtifacts?: typeof listAgyReviewArtifacts
  lastUserInputAt?: typeof lastAgyUserInputAt
}

export function createAgyReviewArtifacts<R extends ReviewRecord, P extends object>({
  store, getProvider, historyHome,
}: {
  store: string
  getProvider: (engine: string) => (P & ReviewProvider) | undefined
  historyHome: (record: R, provider: P | undefined) => string | undefined
}) {
  function reviewArtifacts(record: R) {
    const provider = getProvider('agy')
    if (record.engine !== 'agy' || !record.remoteId || !nativeUuid.test(record.remoteId) || !provider?.reviewArtifacts) return []
    try {
      const home = historyHome(record, provider)
      for (const root of new Set([agyDataDirectory(home), agyIdeDataDirectory(home)])) {
        const brain = join(root, 'brain', record.remoteId)
        const artifacts = provider.reviewArtifacts(brain)
        if (!artifacts.length) continue
        const cutoff = Math.max(
          Number(record.lastUserPromptAt) || 0,
          Number(record.agyReviewDismissedAt) || 0,
          provider.lastUserInputAt?.(brain) || 0,
        )
        const lastRole = lastMessageRole(record)
        return artifacts.map(item => ({ ...item, pending: lastRole !== 'user' && item.updatedAt > cutoff }))
      }
    } catch { /* The account or its native history may have been removed. */ }
    return []
  }

  function agyArtifact(record: R, requestedPath: string | null) {
    if (record.engine !== 'agy') return
    let absolute = requestedPath
    let exact = true
    if (requestedPath?.startsWith('file://')) {
      try {
        absolute = fileURLToPath(requestedPath)
        // Accept equivalent escaping, but not URL normalization that removed path segments or a query/fragment.
        exact = decodeURIComponent(requestedPath) === decodeURIComponent(pathToFileURL(absolute).href)
      } catch { absolute = null }
    }
    if (exact && absolute && isAbsolute(absolute)) {
      const review = reviewArtifacts(record).find(item => item.path === absolute)
      if (review) return { requestedPath: review.path, allowedRoots: [dirname(review.path)] }
    }
    if (!record.agyHistoryProfileId) return
    if (!record.remoteId || !nativeUuid.test(record.remoteId)) return { requestedPath, allowedRoots: [] }
    const home = historyHome(record, getProvider(record.engine))
    const brain = join(agyDataDirectory(home), 'brain', record.remoteId)
    if (!lstatSync(brain, { throwIfNoEntry: false })?.isDirectory()) return { requestedPath, allowedRoots: [] }
    const canonical = realpathSync(brain)
    // Rebase only this conversation's aliases. Workspace access checks still apply to the resulting path.
    if (absolute && isAbsolute(absolute)) {
      const [runtimeId, account, folder, id, ...path] = relative(join(store, 'agy-sessions'), absolute).split(sep)
      if (nativeUuid.test(runtimeId) && account?.startsWith('account-') && folder === 'brain' && id === record.remoteId) {
        requestedPath = join(canonical, ...path)
      } else if (inside(brain, absolute)) {
        requestedPath = join(canonical, relative(brain, absolute))
      }
    }
    return { requestedPath, allowedRoots: [canonical] }
  }

  return { reviewArtifacts, agyArtifact }
}
