import { EMPTY_FILE_REVIEW, ReviewQueue, type FileReviewState } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/review-queue.ts'
import type { ReviewSource } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/review.ts'
import type { createForgeReviewDrafts } from './forge-review-drafts.mts'

type Drafts = ReturnType<typeof createForgeReviewDrafts>

export class ForgeChangesReview extends ReviewQueue {
  private readonly drafts: Drafts
  private readonly numericKeys = new Map<string, number>()
  private readonly draftKeys = new Map<number, string>()
  private readonly snapshots = new WeakMap<ReturnType<Drafts['fileComments']>, FileReviewState>()

  constructor(drafts: Drafts) {
    // Local draft storage owns every write; native queue initialization uses a separate key.
    super('dsh-direct-chat.forge-review-bridge')
    this.drafts = drafts
  }

  override readonly subscribe = (listener: () => void) => this.drafts.subscribe(listener)

  override fileComments(path: string, source: ReviewSource): FileReviewState {
    if (source.kind !== 'local') return EMPTY_FILE_REVIEW
    const local = this.drafts.fileComments(path, source)
    const cached = this.snapshots.get(local)
    if (cached) return cached
    const snapshot: FileReviewState = {
      ...local,
      threads: local.threads.map(thread => {
        let key = this.numericKeys.get(thread.key)
        if (key === undefined) {
          key = this.numericKeys.size + 1
          this.numericKeys.set(thread.key, key)
          this.draftKeys.set(key, thread.key)
        }
        return { ...thread, key }
      }),
    }
    this.snapshots.set(local, snapshot)
    return snapshot
  }

  override editThread(key: number, body: string | null): boolean {
    const id = this.draftKeys.get(key)
    return id !== undefined && this.drafts.editThread(id, body)
  }
}
