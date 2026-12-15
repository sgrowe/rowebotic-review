// Watcher: review matching PRs in non-overlapping batches, using GitHub review history as
// the only durable state.

import { setTimeout as sleep } from 'node:timers/promises'
import type { ModelCaller } from './agent.ts'
import { AuthError } from './auth.ts'
import type { ProjectConfig } from './config.ts'
import { type GitHub, hasRoweboticReview, isSubmittedRoweboticReview, pendingReviewBlocker, type Review, type Repo, type PullRequest } from './github.ts'
import { modelSettings, UsageLimitError } from './model.ts'
import { reviewRouting } from './review.ts'

export const INTERVAL_MS = 3 * 60 * 1000
export const IDLE_MS = 90_000
export const DEBOUNCE_MS = 120_000
export const MAX_BATCH_SIZE = 5
export const RECENT_MS = 5 * 24 * 60 * 60 * 1000
const UNKNOWN_RESET_WAIT_MS = 60 * 60 * 1000

function quotaWait(error: UsageLimitError, now: number): number {
  return error.resetsAt === undefined ? UNKNOWN_RESET_WAIT_MS : Math.max(0, error.resetsAt - now) + 60_000
}

export function searchQuery(base: string, now: number): string {
  return `${base} updated:>=${new Date(now - RECENT_MS).toISOString()} sort:created-asc`
}

export type WaitingPr = { number: number; title?: string; reason: 'Debouncing' | 'Retrying' | 'Model quota'; at: number }

export type WatchDeps = {
  github: Pick<GitHub, 'search' | 'pullRequest' | 'headCommittedAt' | 'reviewsBy' | 'pendingReview'>
  repo: Repo
  login: string
  search: string
  loadProject: () => Promise<ProjectConfig>
  model: ModelCaller
  reviewBatch: (prs: PullRequest[], signal: AbortSignal, resources: { project: ProjectConfig; model: ModelCaller }) => Promise<PromiseSettledResult<{ headSha: string; commentCount: number }>[]>
  log: (text: string) => void
  signal: AbortSignal
  /** Soft stop: start no new searches or batches, but let a running batch finish. */
  stopping?: AbortSignal
  idleDelay?: (now: number) => number
  onSearch?: (query: string) => void
  onWaiting?: (prs: WaitingPr[]) => void
  onReviewed?: (pr: PullRequest, review: Review, commentCount: number) => void
  onStatus?: (status: { phase: 'polling' | 'idle' | 'quota wait' | 'retrying'; at: number; nextPollAt?: number }) => void
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>
}

export class Watcher {
  readonly nextReviewAt = new Map<number, number>()
  readonly #waiting = new Map<number, WaitingPr>()
  readonly #unconfirmed = new Map<number, { pr: PullRequest; comments: number }>()
  readonly #staleHeads = new Map<number, string>()
  readonly #modelLimits = new Map<string, { at: number; error: UsageLimitError }>()
  readonly #recordedLimits = new WeakSet<UsageLimitError>()
  // Optional reviewers are only known after the orchestrator requests them.
  readonly #blockedReviewer = new Map<number, { sha: string; model: string }>()
  readonly #deps: WatchDeps
  readonly #now: () => number
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<unknown>

  constructor(deps: WatchDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
    this.#sleep = deps.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }))
  }

  #confirmReview(number: number, reviews: Review[]) {
    const run = this.#unconfirmed.get(number)
    if (!run) return
    const review = reviews.findLast(review => review.commit_id === run.pr.head.sha && isSubmittedRoweboticReview(review))
    if (review) {
      this.#deps.onReviewed?.(run.pr, review, run.comments)
      this.#unconfirmed.delete(number)
    }
  }

  readonly #callModel: ModelCaller = async (req, signal, onRetry) => {
    const limit = this.#modelLimits.get(modelSettings(req).model)
    if (limit && limit.at > this.#now()) throw limit.error
    try {
      return await this.#deps.model(req, signal, onRetry)
    } catch (error) {
      // Other PRs can request this model before the batch settles.
      if (error instanceof UsageLimitError && error.model) this.#recordModelLimit(error.model, error)
      throw error
    }
  }

  #recordModelLimit(model: string, error: UsageLimitError) {
    const previous = this.#modelLimits.get(model)
    // Batch results can replay a cached denial even after a new limit has replaced it.
    if (previous && this.#recordedLimits.has(error)) return
    this.#recordedLimits.add(error)
    const now = this.#now()
    const at = now + quotaWait(error, now)
    if (!previous || at > previous.at) {
      this.#modelLimits.set(model, { at, error })
      this.#deps.log(`Pausing ${model} until ${new Date(at).toLocaleString()}: ${error.message}`)
    }
  }

  /** Select and finish one batch before allowing another search. */
  async reviewBatch(): Promise<boolean> {
    const { github, repo, login, log, signal, stopping } = this.#deps
    if (stopping?.aborted) return false
    const cutoff = this.#now() - RECENT_MS
    const query = searchQuery(this.#deps.search, this.#now())
    this.#deps.onSearch?.(query)
    const numbers = await github.search(repo, query)
    const candidates = new Set(numbers)
    for (const [number, wait] of this.#waiting) {
      if (!candidates.has(number) || wait.at <= this.#now()) this.#waiting.delete(number)
    }
    for (const number of this.#unconfirmed.keys()) {
      if (!candidates.has(number)) this.#unconfirmed.delete(number)
    }
    for (const [model, limit] of this.#modelLimits) {
      if (limit.at <= this.#now()) this.#modelLimits.delete(model)
    }
    for (const [number, { model }] of this.#blockedReviewer) {
      if (!candidates.has(number) || !this.#modelLimits.has(model)) this.#blockedReviewer.delete(number)
    }
    let project: ProjectConfig | undefined
    const primaryModel = (pr: PullRequest) => modelSettings(reviewRouting(repo, pr, project?.canaryLabel).orchestrator).model
    const selected: PullRequest[] = []
    const retry = (number: number, error: unknown, title?: string) => {
      log(`PR #${number}: ${error instanceof Error ? error.message : String(error)}. Retrying in 3 minutes.`)
      const at = this.#now() + INTERVAL_MS
      this.nextReviewAt.set(number, at)
      this.#waiting.set(number, { number, title, reason: 'Retrying', at })
    }
    for (const number of candidates) {
      signal.throwIfAborted()
      if (stopping?.aborted) return false
      const retryAt = this.nextReviewAt.get(number)
      if (retryAt !== undefined && retryAt > this.#now()) {
        if (!this.#waiting.has(number)) this.#waiting.set(number, { number, reason: 'Retrying', at: retryAt })
        continue
      }
      this.#waiting.delete(number)
      let pr: PullRequest
      try {
        pr = await github.pullRequest(repo, number)
        const committedAt = await github.headCommittedAt(repo, pr.head.sha)
        if (committedAt < cutoff) {
          if (this.#staleHeads.get(number) !== pr.head.sha) {
            this.#staleHeads.set(number, pr.head.sha)
            log(`PR #${number}: head commit is older than 5 days; skipping.`)
          }
          continue
        }
        const reviews = await github.reviewsBy(repo, number, login)
        this.#confirmReview(number, reviews)
        if (hasRoweboticReview(pr.head.sha, reviews)) continue
        if (reviews.some(review => review.state === 'PENDING')) {
          // A stale one is flushed by the review run before it posts.
          const blocker = pendingReviewBlocker(await github.pendingReview(repo, number), this.#now())
          if (blocker) throw new Error(blocker)
        }
        const previouslyReviewed = reviews.some(isSubmittedRoweboticReview)
        if (previouslyReviewed && committedAt > this.#now() - DEBOUNCE_MS) {
          this.#waiting.set(number, { number, title: pr.title, reason: 'Debouncing', at: committedAt + DEBOUNCE_MS })
          continue
        }
      } catch (error) {
        if (signal.aborted || error instanceof UsageLimitError || error instanceof AuthError) throw error
        retry(number, error)
        continue
      }
      project ??= await this.#deps.loadProject()
      const blocked = this.#blockedReviewer.get(number)
      if (blocked && blocked.sha !== pr.head.sha) this.#blockedReviewer.delete(number)
      const at = Math.max(
        this.#modelLimits.get(primaryModel(pr))?.at ?? 0,
        blocked?.sha === pr.head.sha ? this.#modelLimits.get(blocked.model)?.at ?? 0 : 0,
      )
      if (at > this.#now()) {
        this.#waiting.set(number, { number, title: pr.title, reason: 'Model quota', at })
        continue
      }
      selected.push(pr)
      if (selected.length === MAX_BATCH_SIZE) break
    }
    this.#deps.onWaiting?.([...this.#waiting.values()])
    if (!project || !selected.length || stopping?.aborted) return false
    for (const pr of selected) log(`PR #${pr.number}: reviewing ${pr.head.ref} at ${pr.head.sha.slice(0, 7)}.`)
    const results = await this.#deps.reviewBatch(selected, signal, { project, model: this.#callModel })
    signal.throwIfAborted()
    // Stopping: the process is about to exit, and the next revision re-checks every PR.
    if (stopping?.aborted) return true
    const deferred = new Map<PullRequest, string>()
    const fatal: (UsageLimitError | AuthError)[] = []
    for (const [index, pr] of selected.entries()) {
      try {
        const result = results[index]
        if (!result) throw new Error('missing batch result')
        if (result.status === 'rejected') throw result.reason
        if (result.value.headSha !== pr.head.sha) throw new Error('review returned a different head than selected')
        if (this.#deps.onReviewed) this.#unconfirmed.set(pr.number, { pr, comments: result.value.commentCount })
        const current = await github.pullRequest(repo, pr.number)
        const submitted = await github.reviewsBy(repo, pr.number, login)
        if (!hasRoweboticReview(pr.head.sha, submitted)) {
          throw new Error('no submitted Rowebotic review found for the reviewed head; see the output above')
        }
        this.#confirmReview(pr.number, submitted)
        if (hasRoweboticReview(current.head.sha, submitted)) {
          log(`PR #${pr.number}: current head has been reviewed.`)
        } else {
          log(`PR #${pr.number}: new commits arrived; eligibility will be checked next batch.`)
        }
        this.nextReviewAt.delete(pr.number)
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof UsageLimitError && error.model) {
          this.#recordModelLimit(error.model, error)
          deferred.set(pr, error.model)
        } else if (error instanceof UsageLimitError || error instanceof AuthError) fatal.push(error)
        else retry(pr.number, error, pr.title)
      }
    }
    // Use the latest reset observed for each model across the whole batch.
    for (const [pr, model] of deferred) {
      if (model !== primaryModel(pr)) this.#blockedReviewer.set(pr.number, { sha: pr.head.sha, model })
      this.#waiting.set(pr.number, { number: pr.number, title: pr.title, reason: 'Model quota', at: this.#modelLimits.get(model)!.at })
    }
    this.#deps.onWaiting?.([...this.#waiting.values()])
    const auth = fatal.find(error => error instanceof AuthError)
    if (auth) throw auth
    const limits = fatal.filter((error): error is UsageLimitError => error instanceof UsageLimitError)
    if (limits.length) {
      // Convert unknown reset times to the existing one-hour fallback; run adds one minute.
      const reset = Math.max(...limits.map(error => error.resetsAt ?? this.#now() + UNKNOWN_RESET_WAIT_MS - 60_000))
      throw new UsageLimitError(limits[0]!.message, reset)
    }
    return true
  }

  async run(): Promise<void> {
    const { log, signal, stopping, onStatus } = this.#deps
    const halt = stopping ? AbortSignal.any([signal, stopping]) : signal
    log(`Watching ${this.#deps.repo.owner}/${this.#deps.repo.name} as ${this.#deps.login}: ${this.#deps.search}`)
    while (!halt.aborted) {
      const pollStarted = this.#now()
      onStatus?.({ phase: 'polling', at: pollStarted })
      let phase: 'idle' | 'retrying' = 'idle'
      let message = 'No PRs ready.'
      try {
        if (await this.reviewBatch()) continue
        if (halt.aborted) return
      } catch (error) {
        if (halt.aborted) return
        if (error instanceof AuthError) throw error
        if (error instanceof UsageLimitError) {
          const wait = quotaWait(error, this.#now())
          const nextPollAt = this.#now() + wait
          onStatus?.({ phase: 'quota wait', at: this.#now(), nextPollAt })
          log(`Usage limit reached: ${error.message}. Sleeping until ${new Date(nextPollAt).toLocaleString()}.`)
          await this.#sleep(wait, halt).catch(() => {})
          continue
        }
        phase = 'retrying'
        message = `Batch check failed: ${error instanceof Error ? error.message : String(error)}.`
      }
      const now = this.#now()
      const wait = this.#deps.idleDelay?.(now) ?? IDLE_MS
      onStatus?.({ phase, at: now, nextPollAt: now + wait })
      log(`${message} Checking again in ${Math.ceil(wait / 1000)} seconds.`)
      await this.#sleep(wait, halt).catch(() => {})
    }
  }
}
