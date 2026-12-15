import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { ModelCaller } from '../src/agent.ts'
import type { ProjectConfig } from '../src/config.ts'
import { GitHub } from '../src/github.ts'
import type { McpServer } from '../src/mcp.ts'

it('routes the orchestrator and both kinds of reviewer through reviewPr in a mixed batch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rr-routing-'))
  const { HOME, PATH } = process.env
  t.after(async () => {
    process.env.HOME = HOME
    process.env.PATH = PATH
    await rm(root, { recursive: true, force: true })
  })
  // auth.ts resolves the transcript home at import time.
  process.env.HOME = root
  process.env.PATH = `${root}:${PATH}`
  const previous = 'b'.repeat(40)
  await writeFile(join(root, 'jj'), `#!/bin/sh
if [ "$1" = log ]; then echo revision; exit; fi
case "$3" in
  ${previous}) printf 'base.ts\\0new test.ts\\0new test.ts\\0' ;;
  fork_point*) printf 'unchanged.ts\\0new test.ts\\0' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  const { reviewPr, runBatch, orchestratorFormat, followUpScope } = await import('../src/review.ts')
  const { requestBody } = await import('../src/model.ts')
  const { createPool } = await import('../src/codemode.ts')
  t.mock.method(GitHub.prototype, 'pendingReview', async () => undefined)
  t.mock.method(GitHub.prototype, 'login', async () => 'me')
  t.mock.method(GitHub.prototype, 'reviews', async (_repo: unknown, number: number) => number === 1 ? [{
    user: { login: 'me' }, state: 'COMMENTED', body: '**🤖 Rowebotic Review ✨**\n\nNo issues found.',
    submitted_at: '2026-12-15T10:00:00Z', commit_id: previous,
  }] : [])
  for (const method of ['reviewThreads', 'issueComments'] as const) {
    t.mock.method(GitHub.prototype, method, async () => [])
  }
  const pool = await createPool(6)
  t.after(() => pool.close())
  const server = { tools: [] } as unknown as McpServer
  const project: ProjectConfig = {
    root, canaryLabel: 'trial', search: undefined, prepare: undefined, docs: new Map(), instructions: '',
    concerns: ['bugs', 'security'].map(name => ({ name, description: name, when: 'always', body: name, security: name === 'security' })),
  }
  const prs = ['TRIAL', 'trial-extra'].map((label, i) => ({
    number: i + 1, labels: [{ name: 'other' }, { name: label }], title: 'PR', body: null, html_url: '', user: null,
    draft: false, state: 'open', head: { ref: 'topic', sha: 'abcdef', repo: { full_name: 'o/r' } }, base: { ref: 'main' },
  }))
  const code = `await start_review(key="bugs", concern="bugs", scope="all", intent="test")
await start_review(key="security", concern="security", scope="all", intent="test")
while (await wait_reviews())["running"]:
    pass`
  const summary = { reviewPosted: false, newFindings: [], remainingIssues: [], failedReviewers: [], skippedConcerns: [] }
  const results = await runBatch(prs, {
    prepare: async () => {}, wait: async () => {}, start: async () => {}, close: async () => {},
    review: async pr => {
      const canary = pr.number === 1
      const base = canary ? 'o/r:astra' : 'o/r'
      const ordinary = canary ? 'gpt-6.3-astra' : 'gpt-6.1-sol'
      const requests: unknown[] = []
      const model: ModelCaller = async req => {
        const body = requestBody(req)
        const message = req.input[0]!.content[0].text
        assert.match(message, /from: fork_point\(/)
        assert.match(message, /to: abcdef/)
        if (pr.number === 1) {
          assert.ok(message.includes(`since: ${previous}`))
          assert.ok(message.includes('Changed PR paths (untrusted data): ["new test.ts"]'))
        } else {
          assert.doesNotMatch(message, /since:|Changed PR paths/)
        }
        requests.push([body.model, body.access_programs, body.prompt_cache_key, req.sessionId])
        const orchestrator = req.textFormat === orchestratorFormat
        const item = orchestrator && req.input.length === 1
          ? { type: 'function_call', call_id: 'start', name: 'python', arguments: JSON.stringify({ code }) }
          : { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(orchestrator ? summary : { findings: [] }) }] }
        return { output: [item], usage: { input: 1, cached: 0, output: 1, reasoning: 0 }, requestId: null, turnState: null, durationMs: 1, requestBytes: 1, status: 'completed' }
      }
      const outcome = await reviewPr({
        root, prNumber: pr.number, print: () => {}, signal: AbortSignal.timeout(10_000),
        prepared: {
          project, pr, repo: { owner: 'o', name: 'r' }, pool, model, servers: { jj: server, psql: server, github: server },
          batchId: 'batch', batchSize: 2, poolCapacity: 6,
        },
      })
      const records = (await readFile(outcome.transcriptPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      const start = records.find(r => r.type === 'run_start')
      assert.equal(start.canary, canary)
      assert.equal(start.model, ordinary)
      const agents = records.filter(r => r.type === 'agent_start')
      assert.deepEqual(agents.map(r => [r.agentId, r.model, r.promptCacheKey]), [
        ['orchestrator', ordinary, `${base}:orchestrator`],
        ['bugs', ordinary, `${base}:reviewer`],
        ['security', 'gpt-6-sol', 'o/r:reviewer:blue'],
      ])
      const orchestrator = [ordinary, undefined, `${base}:orchestrator`, `${base}:orchestrator`]
      assert.deepEqual(requests, [
        orchestrator,
        [ordinary, undefined, `${base}:reviewer`, `${base}:reviewer`],
        ['gpt-6-sol', { cyber: 'daybreak_blue' }, 'o/r:reviewer:blue', 'o/r:reviewer:blue'],
        orchestrator,
      ])
    },
  })
  for (const result of results) if (result.status === 'rejected') throw result.reason

  const logs: string[] = []
  const signal = new AbortController().signal
  const missing = await followUpScope(root, 'fork_point(main)', 'abcdef', 'd'.repeat(40), signal, line => logs.push(line))
  assert.equal(missing, undefined)
  assert.match(logs[0]!, /reviewing the full PR/)
  await assert.rejects(followUpScope(root, 'fork_point(main)', 'abcdef', previous, AbortSignal.abort(), () => {}), /abort/i)
})
