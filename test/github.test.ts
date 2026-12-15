import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { INTERRUPTED_REVIEW_BODY, lastReviewedHead, pendingReviewBlocker, pendingReviewFrom, type PendingReviewPage, type Review, STALE_PENDING_MS } from '../src/github.ts'

describe('lastReviewedHead', () => {
  const heading = '**🤖 Rowebotic Review ✨**'
  const complete: Review = {
    id: 1, user: { login: 'Operator' }, state: 'COMMENTED', submitted_at: '2026-12-15T10:00:00Z',
    commit_id: 'a'.repeat(40), html_url: '', body: `${heading}\n\nFound 2 issues; see comments below. Reviewed commit: aaaaaaa.`,
  }

  it('chooses the latest submission by the operator regardless of creation order', () => {
    const older = { ...complete, id: 2, submitted_at: '2026-12-15T09:00:00Z', commit_id: 'b'.repeat(40) }
    const approval = { ...older, state: 'APPROVED', submitted_at: '2026-12-15T11:00:00Z' }
    assert.equal(lastReviewedHead([complete, older], 'operator'), complete.commit_id)
    assert.equal(lastReviewedHead([approval, complete], 'operator'), approval.commit_id)
  })

  it('ignores incomplete, interrupted, unsubmitted, dismissed and other accounts’ reviews', () => {
    const later = { ...complete, submitted_at: '2026-12-15T11:00:00Z', commit_id: 'c'.repeat(40) }
    const ignored = [
      { ...later, body: `${later.body}\n\nReview incomplete: bugs failed — timeout.` },
      { ...later, body: `${heading}\n\nNo issues found in the completed checks.` },
      { ...later, body: INTERRUPTED_REVIEW_BODY },
      { ...later, body: `${later.body}\n\n${INTERRUPTED_REVIEW_BODY}\n` },
      { ...later, state: 'PENDING' }, { ...later, submitted_at: null }, { ...later, state: 'DISMISSED' },
      { ...later, user: { login: 'another' } }, { ...later, commit_id: '' },
    ]
    assert.equal(lastReviewedHead(ignored, 'operator'), undefined)
    assert.equal(lastReviewedHead([complete, ...ignored], 'operator'), complete.commit_id)
  })
})

function page(nodes: PendingReviewPage['data']['repository']['pullRequest']['reviews']['nodes']): PendingReviewPage {
  return { data: { repository: { pullRequest: { reviews: { nodes } } } } }
}

describe('pending reviews', () => {
  it('reads the latest activity across the review and its comments', () => {
    const pending = pendingReviewFrom(page([{
      databaseId: 7,
      body: '',
      createdAt: '2026-11-23T11:40:00Z',
      updatedAt: '2026-11-23T11:41:00Z',
      comments: { totalCount: 2, nodes: [{ updatedAt: '2026-11-23T11:43:23Z' }, { updatedAt: '2026-11-23T11:42:00Z' }] },
    }]))
    assert.deepEqual(pending, { id: 7, body: '', lastActivityAt: Date.parse('2026-11-23T11:43:23Z'), commentCount: 2 })
    assert.equal(pendingReviewFrom(page([])), undefined)
  })

  it('blocks until the pending review has been idle for 15 minutes', () => {
    const at = Date.parse('2026-11-23T11:43:23Z')
    const pending = { id: 7, body: '', lastActivityAt: at, commentCount: 0 }
    assert.equal(pendingReviewBlocker(undefined, at), undefined)
    assert.match(pendingReviewBlocker(pending, at + 5 * 60_000)!, /updated 5 min ago; waiting until it has been idle for 15 min/)
    assert.equal(pendingReviewBlocker(pending, at + STALE_PENDING_MS), undefined)
  })
})
