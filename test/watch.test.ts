import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ModelCaller } from '../src/agent.ts'
import { STALE_PENDING_MS, type PullRequest, type Review } from '../src/github.ts'
import { AuthError } from '../src/auth.ts'
import { UsageLimitError } from '../src/model.ts'
import { IDLE_MS, INTERVAL_MS, RECENT_MS, searchQuery, type WaitingPr, Watcher } from '../src/watch.ts'

const NOW = Date.parse('2026-11-05T12:00:00Z')

type FakePr = { sha: string; committedAt: number; reviews: Review[]; pendingAt?: number; canary?: boolean }

function fake(prs: Record<number, FakePr>, order: number[], provider?: ModelCaller) {
  const controller = new AbortController()
  const stopping = new AbortController()
  const sleeps: number[] = []
  const sleepSignals: AbortSignal[] = []
  let onSleep = () => controller.abort()
  const searches: string[] = []
  const reviewed: number[] = []
  const reviewCalls: string[] = []
  let waiting: WaitingPr[] = []
  const completed: { number: number; state: string; comments: number }[] = []
  const logs: string[] = []
  let now = NOW
  const github = {
    search: async (_repo: unknown, query: string) => {
      searches.push(query)
      return order
    },
    pullRequest: async (_repo: unknown, number: number) => ({
      number, labels: prs[number]!.canary ? [{ name: 'TRIAL' }] : [], head: { ref: `branch-${number}`, sha: prs[number]!.sha },
    }) as PullRequest,
    headCommittedAt: async (_repo: unknown, sha: string) => Object.values(prs).find(pr => pr.sha === sha)!.committedAt,
    reviewsBy: async (_repo: unknown, number: number) => {
      reviewCalls.push(`reviews ${number}`)
      return prs[number]!.reviews
    },
    pendingReview: async (_repo: unknown, number: number) => {
      const at = prs[number]!.pendingAt
      return at === undefined ? undefined : { id: 2, body: '', lastActivityAt: at, commentCount: 1 }
    },
  }
  const submit = (number: number, body = '**🤖 Rowebotic Review ✨**\n\nNo issues found.') => {
    prs[number]!.reviews.push({ id: 1, user: { login: 'me' }, state: 'COMMENTED', body, submitted_at: new Date(now).toISOString(), commit_id: prs[number]!.sha, html_url: '' })
  }
  let onReview: (number: number, model: ModelCaller) => Promise<void> | void = number => submit(number)
  const watcher = new Watcher({
    github,
    repo: { owner: 'o', name: 'r' },
    login: 'me',
    search: 'label:x draft:false',
    loadProject: async () => ({ root: '.', canaryLabel: 'trial', search: undefined, docs: new Map(), instructions: '', concerns: [], prepare: undefined }),
    model: provider ?? (async () => { throw new Error('unexpected model call') }),
    reviewBatch: async (selected, _signal, { model }) => Promise.allSettled(selected.map(async pr => {
      reviewed.push(pr.number)
      await onReview(pr.number, model)
      return { headSha: pr.head.sha, commentCount: 0 }
    })),
    onWaiting: prs => { waiting = prs },
    onReviewed: (pr, review, comments) => completed.push({ number: pr.number, state: review.state, comments }),
    log: text => logs.push(text),
    signal: controller.signal,
    stopping: stopping.signal,
    now: () => now,
    sleep: async (ms, signal) => { sleeps.push(ms); sleepSignals.push(signal); onSleep() },
  })
  return {
    watcher,
    github,
    get waiting() { return waiting },
    completed,
    sleeps,
    sleepSignals,
    setOnSleep: (fn: () => void) => (onSleep = fn),
    controller,
    stopping,
    searches,
    reviewed,
    reviewCalls,
    logs,
    setNow: (t: number) => (now = t),
    setOnReview: (fn: typeof onReview) => (onReview = fn),
    submit,
  }
}

const recent = NOW - 60_000

describe('searchQuery', () => {
  it('adds the updated cutoff and oldest-created order', () => {
    assert.equal(searchQuery('label:x', NOW), 'label:x updated:>=2026-10-31T12:00:00.000Z sort:created-asc')
  })
})

describe('Watcher', () => {
  it('reviews eligible PRs together in search order, then skips reviewed heads', async () => {
    const t = fake({ 1: { sha: 'a1', committedAt: recent, reviews: [] }, 2: { sha: 'b1', committedAt: recent, reviews: [] } }, [1, 2])
    assert.equal(await t.watcher.reviewBatch(), true)
        assert.deepEqual(t.reviewed, [1, 2])
    assert.equal(await t.watcher.reviewBatch(), false)
    assert.match(t.searches[0]!, /^label:x draft:false updated:>=/)
  })

  it('re-reviews a new head with inline replies from the operator', async () => {
    const prs = { 1: { sha: 'a1', committedAt: NOW - 180_000, reviews: [] as Review[] } }
    const t = fake(prs, [1])
    t.submit(1)
    prs[1].sha = 'a2'
    t.submit(1, '')
    t.submit(1, '')

    assert.equal(await t.watcher.reviewBatch(), true)
    assert.deepEqual(t.reviewed, [1])
    assert.equal(await t.watcher.reviewBatch(), false)
  })

  it('skips heads older than 5 days before fetching reviews, logging once per head', async () => {
    const t = fake({ 1: { sha: 'old', committedAt: NOW - RECENT_MS - 1, reviews: [] } }, [1])
    assert.equal(await t.watcher.reviewBatch(), false)
    assert.equal(await t.watcher.reviewBatch(), false)
    assert.deepEqual(t.reviewCalls, [])
    assert.equal(t.logs.filter(l => l.includes('older than 5 days')).length, 1)
  })

  const pending: Review = { id: 2, user: { login: 'me' }, state: 'PENDING', body: '', submitted_at: null, commit_id: 'a1', html_url: '' }

  it('fails on a recently updated pending review and cools that PR down while others continue', async () => {
    const t = fake({
      1: { sha: 'a1', committedAt: recent, reviews: [pending], pendingAt: NOW - STALE_PENDING_MS + 60_000 },
      2: { sha: 'b1', committedAt: recent, reviews: [] },
    }, [1, 2])
    assert.equal(await t.watcher.reviewBatch(), true)
    assert.ok(t.logs.some(line => line.includes('PR #1: a pending review was updated 14 min ago')))
    assert.equal(t.watcher.nextReviewAt.get(1), NOW + INTERVAL_MS)
    assert.deepEqual(t.reviewed, [2])
  })

  it('selects a PR whose pending review has been idle for 15 minutes', async () => {
    const t = fake({ 1: { sha: 'a1', committedAt: recent, reviews: [pending], pendingAt: NOW - STALE_PENDING_MS } }, [1])
    assert.equal(await t.watcher.reviewBatch(), true)
    assert.deepEqual(t.reviewed, [1])
  })

  it('cools down a failed review and a head with only an unrelated review', async () => {
    const t = fake({ 1: { sha: 'a1', committedAt: recent, reviews: [] } }, [1])
    t.setOnReview(() => {
      throw new Error('model failed')
    })
    assert.equal(await t.watcher.reviewBatch(), true)
    assert.equal(t.watcher.nextReviewAt.get(1), NOW + INTERVAL_MS)
    assert.equal(await t.watcher.reviewBatch(), false)
    t.setOnReview(number => t.submit(number, 'Manual review'))
    t.setNow(NOW + INTERVAL_MS + 1)
    assert.equal(await t.watcher.reviewBatch(), true)
    assert.match(t.logs.at(-1)!, /no submitted Rowebotic review/)
  })

  it('accepts a review of the old head when new commits arrived during the run', async () => {
    const prs = { 1: { sha: 'a1', committedAt: recent, reviews: [] as Review[] } }
    const t = fake(prs, [1])
    t.setOnReview(number => {
      t.submit(number)
      prs[1].sha = 'a2'
    })
    assert.equal(await t.watcher.reviewBatch(), true)
    assert.match(t.logs.at(-1)!, /new commits arrived/)
  })

  it('propagates usage limits so the loop can sleep until the reset', async () => {
    const t = fake({ 1: { sha: 'a1', committedAt: recent, reviews: [] } }, [1])
    t.setOnReview(() => {
      throw new UsageLimitError('limit', NOW + 1000)
    })
    await assert.rejects(t.watcher.reviewBatch(), UsageLimitError)
    assert.equal(t.watcher.nextReviewAt.get(1), undefined)
  })
})

it('takes at most five eligible PRs, then picks up the remainder', async () => {
  const prs = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i + 1, { sha: `sha${i}`, committedAt: recent, reviews: [] }]))
  const t = fake(prs, Object.keys(prs).map(Number))
  await t.watcher.reviewBatch()
  assert.deepEqual(t.reviewed, [1,2,3,4,5])
  await t.watcher.reviewBatch()
  assert.deepEqual(t.reviewed, [1,2,3,4,5,6,7])
})

it('debounces only previously reviewed PRs and includes the two-minute boundary', async () => {
  const prs = { 1: { sha: 'a', committedAt: recent, reviews: [] as Review[] }, 2: { sha: 'b', committedAt: recent, reviews: [] as Review[] } }
  const t = fake(prs, [1,2])
  t.submit(1)
  prs[1].sha = 'new'
  t.submit(2, 'Manual review')
  prs[2].sha = 'new-b'
  await t.watcher.reviewBatch()
  assert.deepEqual(t.reviewed, [2])
  assert.deepEqual(t.waiting.map(({ number, reason, at }) => ({ number, reason, at })), [
    { number: 1, reason: 'Debouncing', at: NOW + 60_000 },
  ])
  assert.deepEqual(t.completed, [{ number: 2, state: 'COMMENTED', comments: 0 }])
  t.setNow(NOW + 60_000)
  await t.watcher.reviewBatch()
  assert.deepEqual(t.reviewed, [2,1])
  assert.deepEqual(t.waiting, [])
  assert.equal(t.watcher.nextReviewAt.size, 0)
})

it('recovers the dashboard entry after a transient verification failure', async () => {
  const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] } }, [1])
  const lookup = t.github.reviewsBy
  t.setOnReview(number => {
    t.submit(number)
    t.github.reviewsBy = async () => { throw new Error('temporarily unavailable') }
  })
  await t.watcher.reviewBatch()
  assert.deepEqual(t.completed, [])
  t.github.reviewsBy = lookup
  t.setNow(NOW + INTERVAL_MS)
  await t.watcher.reviewBatch()
  assert.deepEqual(t.reviewed, [1])
  assert.deepEqual(t.completed, [{ number: 1, state: 'COMMENTED', comments: 0 }])
})

it('keeps a known wait beyond the batch selection cutoff', async () => {
  const order = [6]
  const prs = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [i + 1, { sha: `sha${i}`, committedAt: recent, reviews: [] as Review[] }]))
  const t = fake(prs, order)
  t.submit(6)
  prs[6]!.sha = 'updated'
  await t.watcher.reviewBatch()
  order.unshift(1, 2, 3, 4, 5)
  await t.watcher.reviewBatch()
  assert.deepEqual(t.waiting.map(wait => wait.number), [6])
  assert.deepEqual(t.reviewed, [1, 2, 3, 4, 5])
})

it('waits for peers before surfacing a usage limit', async () => {
  const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] }, 2: { sha: 'b', committedAt: recent, reviews: [] } }, [1,2])
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  t.setOnReview(async number => {
    if (number === 1) throw new UsageLimitError('limit', NOW + 1000)
    started()
    await gate
    t.submit(number)
  })
  let settled = false
  const pending = t.watcher.reviewBatch().finally(() => { settled = true })
  await ready
  assert.equal(settled, false)
  assert.deepEqual(t.reviewed, [1,2])
  release()
  await assert.rejects(pending, UsageLimitError)
  assert.ok(t.logs.some(line => line.includes('PR #2: current head has been reviewed')))
})

describe('model cooldowns', () => {
  const securityRequest = { security: true, instructions: '', tools: [], textFormat: {}, promptCacheKey: '', sessionId: '', input: [] }

  it('blocks later calls to a denied model within the same batch', async () => {
    let calls = 0
    const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] }, 2: { sha: 'b', committedAt: recent, reviews: [] } }, [1, 2], async () => {
      calls++
      throw new UsageLimitError('security', undefined, 'gpt-6-sol')
    })
    const first = Promise.withResolvers<void>()
    t.setOnReview(async (n, model) => {
      if (n === 2) await first.promise
      try {
        await model(securityRequest, t.controller.signal, undefined)
      } finally {
        first.resolve()
      }
    })
    await t.watcher.reviewBatch()
    assert.equal(calls, 1)
    assert.deepEqual(t.waiting.map(w => w.at), [NOW + 3_600_000, NOW + 3_600_000])
  })

  it('does not renew an expired denial when a later selected PR returns the cached error', async () => {
    const order = [1]
    const expiry = NOW + 3_600_000
    const prs = Object.fromEntries([1, 2, 3].map(n => [n, { sha: String(n), committedAt: recent, reviews: [] }]))
    const t = fake(prs, order, async () => {
      throw new UsageLimitError('new limit', expiry + 300_000, 'gpt-6-sol')
    })
    t.setOnReview(() => { throw new UsageLimitError('initial denial', undefined, 'gpt-6-sol') })
    await t.watcher.reviewBatch()
    order.splice(0, 1, 2, 3)
    t.setNow(expiry - 1)
    const cached = Promise.withResolvers<void>()
    t.setOnReview(async (n, model) => {
      if (n === 2) {
        await cached.promise
        t.setNow(expiry)
      }
      try {
        await model(securityRequest, t.controller.signal, undefined)
      } finally {
        cached.resolve()
      }
    })
    await t.watcher.reviewBatch()
    assert.deepEqual(t.waiting.map(w => w.at), [expiry + 360_000, expiry + 360_000])
  })

  it('holds both canary and ordinary PRs when Astra has no known reset time', async () => {
    const order = [1, 2, 3, 4, 5, 6, 7]
    const prs = Object.fromEntries(order.map(n => [n, { sha: String(n), committedAt: recent, reviews: [], canary: n === 1 || n === 6 }]))
    const t = fake(prs, order)
    t.setOnReview(n => {
      if (n === 1) throw new UsageLimitError('usage_not_included', undefined, 'gpt-6.3-astra')
      t.submit(n)
    })
    await t.watcher.run()
    assert.deepEqual(t.reviewed, [1, 2, 3, 4, 5])
    assert.deepEqual(t.sleeps, [IDLE_MS])
    assert.deepEqual(t.waiting.map(w => [w.number, w.reason, w.at]), [
      [1, 'Model quota', NOW + 3_600_000], [6, 'Model quota', NOW + 3_600_000], [7, 'Model quota', NOW + 3_600_000],
    ])
  })

  it('respects the latest Astra reset even when a PR gains the canary label', async () => {
    const prs = {
      1: { sha: 'a', committedAt: recent, reviews: [], canary: false },
      2: { sha: 'b', committedAt: recent, reviews: [], canary: false },
      3: { sha: 'c', committedAt: recent, reviews: [], canary: true },
    }
    const t = fake(prs, [1, 2, 3])
    t.setOnReview(n => {
      if (n === 3) t.submit(n)
      else throw new UsageLimitError('limited', NOW + n * 1000, 'gpt-6.3-astra')
    })
    await t.watcher.reviewBatch()
    assert.deepEqual(t.waiting.map(w => w.at), [NOW + 62_000, NOW + 62_000])
    t.setOnReview(n => t.submit(n))
    prs[1].canary = true
    t.setNow(NOW + 61_999)
    await t.watcher.reviewBatch()
    assert.deepEqual(t.reviewed, [1, 2, 3])
    t.setNow(NOW + 62_000)
    await t.watcher.reviewBatch()
    assert.deepEqual(t.reviewed, [1, 2, 3, 1, 2])
    assert.deepEqual(t.waiting, [])
  })

  it('keeps the global wait independent of a longer model wait in the same batch', async () => {
    const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [], canary: true }, 2: { sha: 'b', committedAt: recent, reviews: [] } }, [1, 2])
    t.setOnReview(n => {
      if (n === 1) throw new UsageLimitError('missing entitlement', undefined, 'gpt-6.3-astra')
      throw new UsageLimitError('account', NOW + 1000)
    })
    await t.watcher.run()
    assert.deepEqual(t.sleeps, [61_000])
    assert.equal(t.waiting[0]?.at, NOW + 3_600_000)
  })

  it('holds heads needing Daybreak without retrying the provider or extending the wait', async () => {
    const order = [1]
    const prs = {
      1: { sha: 'a', committedAt: recent, reviews: [], canary: true },
      2: { sha: 'b', committedAt: recent, reviews: [] },
      3: { sha: 'c', committedAt: recent, reviews: [], canary: true },
    }
    const t = fake(prs, order)
    t.setOnReview(() => { throw new UsageLimitError('security', undefined, 'gpt-6-sol') })
    await t.watcher.reviewBatch()
    t.setNow(NOW + 120_000)
    order.push(2, 3)
    t.setOnReview(async (n, model) => {
      if (n === 2) {
        await model(securityRequest, t.controller.signal, undefined)
      }
      t.submit(n)
    })
    await t.watcher.reviewBatch()
    assert.deepEqual(t.reviewed, [1, 2, 3])
    assert.deepEqual(t.waiting.map(w => [w.number, w.at]), [[1, NOW + 3_600_000], [2, NOW + 3_600_000]])
    prs[1].sha = 'new'
    await t.watcher.reviewBatch()
    assert.deepEqual(t.reviewed, [1, 2, 3, 1])
    t.setNow(NOW + 3_600_000)
    t.setOnReview(n => t.submit(n))
    await t.watcher.reviewBatch()
    assert.deepEqual(t.reviewed, [1, 2, 3, 1, 2])
  })
})

it('sleeps 90 seconds after an empty scan', async () => {
  const t = fake({}, [])
  await t.watcher.run()
  assert.deepEqual(t.sleeps, [IDLE_MS])
})

it('does not search again until the whole batch has settled', async () => {
  const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] }, 2: { sha: 'b', committedAt: recent, reviews: [] } }, [1,2])
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  t.setOnReview(async number => {
    if (number === 2) { started(); await gate }
    t.submit(number)
  })
  const running = t.watcher.run()
  await ready
  assert.equal(t.searches.length, 1)
  release()
  await running
  assert.equal(t.searches.length, 2)
  assert.deepEqual(t.sleeps, [IDLE_MS])
})

it('gives authentication errors precedence over limits after processing peers', async () => {
  const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] }, 2: { sha: 'b', committedAt: recent, reviews: [] } }, [1,2])
  t.setOnReview(number => { throw number === 1 ? new UsageLimitError('limit', NOW + 1000) : new AuthError('expired') })
  await assert.rejects(t.watcher.reviewBatch(), AuthError)
  assert.deepEqual(t.reviewed, [1,2])
})

it('waits until the latest reset across batch usage errors', async () => {
  const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] }, 2: { sha: 'b', committedAt: recent, reviews: [] } }, [1,2])
  t.setOnReview(number => { throw new UsageLimitError('limit', NOW + number * 1000) })
  await t.watcher.run()
  assert.deepEqual(t.sleeps, [62_000])
})

describe('soft stop', () => {
  it('makes no search once stopping', async () => {
    const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] } }, [1])
    t.stopping.abort()
    await t.watcher.run()
    assert.deepEqual(t.searches, [])
    assert.deepEqual(t.reviewed, [])
  })

  it('wakes from an idle sleep and polls no more', async () => {
    const t = fake({}, [])
    let sleeps = 0
    t.setOnSleep(() => {
      t.stopping.abort()
      // Guard against a hang if the loop ignores stopping.
      if (++sleeps > 2) t.controller.abort()
    })
    await t.watcher.run()
    assert.equal(t.searches.length, 1)
    assert.equal(t.sleepSignals[0]!.aborted, true)
  })

  it('lets a running batch finish but skips the follow-up checks', async () => {
    const t = fake({ 1: { sha: 'a', committedAt: recent, reviews: [] } }, [1])
    t.setOnReview(number => {
      t.stopping.abort()
      t.submit(number)
    })
    await t.watcher.run()
    assert.deepEqual(t.reviewed, [1])
    assert.equal(t.searches.length, 1)
    assert.deepEqual(t.reviewCalls, ['reviews 1'])
  })
})
