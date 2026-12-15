import { stat, unlink } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { basename, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Storage } from '@google-cloud/storage'
import pg from 'pg'
import { AuthError, TokenStore, type Credentials } from './auth.ts'
import { loadProject } from './config.ts'
import { GitHub, repoSlug } from './github.ts'
import { runHook } from './hooks.ts'
import { createReviewModel, reviewBatch } from './review.ts'
import { Watcher, type WaitingPr } from './watch.ts'

const retryMs = 60_000

type Status = {
  phase: string
  repo?: string
  query?: string
  prs: { number: number; title: string }[]
  waiting: WaitingPr[]
  recent: { id: number; number: number; title: string; url: string; state: string; at: number; comments: number }[]
  lastPollAt?: number
  nextPollAt?: number
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required for serve`)
  return value
}

function bootstrapCredentials(raw: string): Credentials {
  let value: Partial<Credentials> | undefined
  try {
    value = JSON.parse(raw)
  } catch {
    throw new AuthError('ChatGPT bootstrap credentials must be JSON')
  }
  if (!value?.access || typeof value.access !== 'string' ||
      !value.refresh || typeof value.refresh !== 'string' ||
      !value.accountId || typeof value.accountId !== 'string' ||
      typeof value.expires !== 'number' || !Number.isSafeInteger(value.expires)) {
    throw new AuthError('ChatGPT bootstrap credentials are missing fields')
  }
  return { access: value.access, refresh: value.refresh, accountId: value.accountId, expires: value.expires }
}

async function loadTokenStore(client: pg.Client, bootstrap: string, signal: AbortSignal): Promise<TokenStore> {
  // A seed is replaced only by a more recently issued login. Running
  // revisions may still have an older Secret Manager version in their env.
  const seed = bootstrapCredentials(bootstrap)
  await client.query(`
    CREATE TABLE IF NOT EXISTS reviewer_oauth (
      singleton boolean PRIMARY KEY CHECK (singleton),
      seed_expires bigint NOT NULL,
      credentials jsonb NOT NULL
    )
  `)
  await client.query(`
    INSERT INTO reviewer_oauth VALUES (true, $1, $2)
    ON CONFLICT (singleton) DO UPDATE SET
      seed_expires = EXCLUDED.seed_expires, credentials = EXCLUDED.credentials
    WHERE EXCLUDED.seed_expires > reviewer_oauth.seed_expires
  `, [seed.expires, seed])
  const storage = {
    load: async () => {
      const result = await client.query<{ credentials: Credentials }>(
        'SELECT credentials FROM reviewer_oauth WHERE singleton',
      )
      return result.rows[0]?.credentials
    },
    save: async (credentials: Credentials) => {
      await client.query('UPDATE reviewer_oauth SET credentials = $1 WHERE singleton', [credentials])
    },
  }
  return new TokenStore((await storage.load())!, storage, signal)
}

type Report = (phase: string, error?: unknown) => void

async function runWithLock(
  connectionString: string,
  task: (client: pg.Client, signal: AbortSignal) => Promise<void>,
  report: Report,
  signal: AbortSignal,
  stopping: AbortSignal,
): Promise<void> {
  const halt = AbortSignal.any([signal, stopping])
  while (!halt.aborted) {
    const client = new pg.Client({
      connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true,
    })
    const lost = new AbortController()
    const stop = AbortSignal.any([signal, lost.signal])
    // Waits also wake on a soft stop; the watcher itself drains on `stopping`.
    const waitStop = AbortSignal.any([stop, stopping])
    client.on('error', error => lost.abort(error))
    client.on('end', () => lost.abort(new Error('Coordination connection closed')))
    let heartbeat: NodeJS.Timeout | undefined
    let phase = 'waiting for database'
    try {
      report(phase)
      await client.connect()
      phase = 'waiting for previous revision'
      report(phase)
      while (!waitStop.aborted) {
        const result = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock(1380931397, 1) AS acquired',
        )
        if (result.rows[0]?.acquired) break
        await sleep(5000, undefined, { signal: waitStop })
      }
      waitStop.throwIfAborted()
      heartbeat = setInterval(() => {
        void client.query('SELECT 1').catch(error => lost.abort(error))
      }, 5000)
      await task(client, stop)
      if (lost.signal.aborted) throw lost.signal.reason
    } catch (error) {
      if (halt.aborted) return
      phase = lost.signal.aborted ? 'database connection lost' : phase
      report(phase, error)
    } finally {
      clearInterval(heartbeat)
      await client.end().catch(() => {})
    }
    await sleep(retryMs, undefined, { signal: halt }).catch(() => {})
  }
}

export async function serve(log: (line: string) => void, signal: AbortSignal, stopping: AbortSignal): Promise<void> {
  const connectionString = required('DATABASE_URL')
  const bootstrap = required('ROWEBOTIC_CHATGPT_AUTH')
  const expectedLogin = required('ROWEBOTIC_GITHUB_LOGIN')
  const root = resolve(process.env.ROWEBOTIC_ROOT ?? process.cwd())
  const projectDir = process.env.ROWEBOTIC_CONFIG
  const setup = process.env.ROWEBOTIC_SETUP
  // These values are used only in this process.
  delete process.env.DATABASE_URL
  delete process.env.ROWEBOTIC_CHATGPT_AUTH

  const status: Status = { phase: 'starting', prs: [], waiting: [], recent: [] }
  const rawLog = log
  const githubToken = process.env.GH_TOKEN
  log = line => rawLog(githubToken ? line.replaceAll(githubToken, '[redacted]') : line)
  const report: Report = (phase, error) => {
    status.phase = phase
    status.waiting = []
    status.prs = []
    status.nextPollAt = undefined
    if (error) {
      status.nextPollAt = Date.now() + retryMs
      log(`${phase}: ${error instanceof Error ? error.message : String(error)}`)
    } else {
      log(phase)
    }
  }
  const archive = startArchive(required('BUCKET_NAME'), log)
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    } else if (req.url === '/health') {
      res.writeHead(200).end('ok')
    } else if (req.url === '/') {
      dashboard(res, status)
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0', ok)
  })
  log('Dashboard listening')

  try {
    await runWithLock(connectionString, async (client, stop) => {
      let tokens: TokenStore | undefined
      const halt = AbortSignal.any([stop, stopping])
      while (!halt.aborted) {
        let failure = 'startup failed'
        try {
          report('preparing checkout')
          if (setup) {
            const code = await runHook(setup, [], process.cwd(), AbortSignal.any([stop, AbortSignal.timeout(15 * 60_000)]))
            if (code !== 0) throw new Error(`Setup exited with ${code ?? 'a signal'}`)
          }
          const project = await loadProject(root, projectDir ? resolve(projectDir) : undefined)
          if (!project.search) throw new Error('settings.json needs a watch search query')
          failure = 'GitHub authentication failed'
          const github = new GitHub({ cwd: root, signal: stop })
          const login = await github.login()
          if (login.toLowerCase() !== expectedLogin.toLowerCase()) {
            throw new AuthError(`GitHub logged in as ${login}; expected ${expectedLogin}`)
          }
          const repo = await github.repo()
          failure = 'ChatGPT authentication failed'
          tokens ??= await loadTokenStore(client, bootstrap, stop)
          await tokens.accessToken()
          const model = await createReviewModel(tokens)
          status.repo = repoSlug(repo)
          const watcher = new Watcher({
            github, repo, login, search: project.search, idleDelay: project.idleDelay, log, signal: stop, stopping,
            onSearch: query => { status.query = query },
            onWaiting: prs => { status.waiting = prs },
            onReviewed: (pr, review, comments) => {
              const row = { id: review.id, number: pr.number, title: pr.title, url: review.html_url,
                state: review.state, at: Date.parse(review.submitted_at!), comments }
              status.recent = [row, ...status.recent.filter(prev => prev.id !== row.id)]
                .sort((a, b) => b.at - a.at).slice(0, 25)
            },
            onStatus: ({ phase, at, nextPollAt }) => {
              if (phase !== 'retrying' || status.phase !== 'preparation failed') status.phase = phase
              if (phase === 'polling') status.lastPollAt = at
              status.nextPollAt = nextPollAt
              status.prs = []
            },
            loadProject: async () => project,
            model,
            reviewBatch: async (prs, batchSignal, resources) => {
              status.prs = prs.map(pr => ({
                number: pr.number, title: pr.title,
              }))
              return reviewBatch({
                root, prs, ...resources, strictPrepare: true, print: log,
                signal: batchSignal, stopping, onTranscript: archive.track,
                onStage: phase => { status.phase = phase },
              })
            },
          })
          await watcher.run()
          return
        } catch (error) {
          if (halt.aborted) return
          report(failure, error)
          await sleep(retryMs, undefined, { signal: halt }).catch(() => {})
        }
      }
    }, report, signal, stopping)
  } finally {
    server.close()
    await archive.close()
  }
}

function startArchive(bucketName: string, log: (line: string) => void) {
  const bucket = new Storage({ retryOptions: { autoRetry: false }, timeout: 4000 }).bucket(bucketName)
  const files = new Map<string, { uploadedSize: number; finished: boolean }>()
  let flushing: Promise<void> | undefined

  function flush(): Promise<void> {
    flushing ??= Promise.all([...files].map(async ([path, file]) => {
      try {
        const { size } = await stat(path)
        if (size !== file.uploadedSize) {
          await bucket.upload(path, {
            destination: `transcripts/${basename(path)}`,
            resumable: false,
            metadata: { contentType: 'application/x-ndjson' },
          })
          file.uploadedSize = size
        }
        if (file.finished && size === (await stat(path)).size) {
          await unlink(path)
          files.delete(path)
        }
      } catch {
        log(`Could not archive transcript ${basename(path)}; will retry`)
      }
    })).then(() => {}).finally(() => { flushing = undefined })
    return flushing
  }

  const timer = setInterval(() => { void flush() }, 30_000)
  timer.unref()
  return {
    track(path: string, finished: boolean) {
      const file = files.get(path)
      if (file) file.finished = finished
      else files.set(path, { uploadedSize: 0, finished })
      if (finished) void flush()
    },
    async close() {
      clearInterval(timer)
      await Promise.race([
        (async () => { await flushing; await flush() })(),
        sleep(5000, undefined, { ref: false }),
      ])
    },
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]!)
}

function dashboard(res: ServerResponse, status: Status) {
  const date = (value?: number) => value === undefined ? '—' : new Date(value).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
  const link = (pr: { number: number; title?: string }, url = `https://github.com/${status.repo}/pull/${pr.number}`) =>
    `<a href="${escapeHtml(url)}">#${pr.number}${pr.title ? ' ' + escapeHtml(pr.title) : ''}</a>`
  const active = status.prs.map(pr => `<li>${link(pr)}</li>`).join('')
  const waiting = status.waiting.map(pr =>
    `<li>${link(pr)} · ${pr.reason} · eligible after ${date(pr.at)}</li>`).join('')
  const recent = status.recent.map(pr => `<tr><td>${link(pr, pr.url)}</td>
    <td>${escapeHtml(pr.state.toLowerCase().replaceAll('_', ' '))}</td><td>${pr.comments}</td><td>${date(pr.at)}</td></tr>`).join('')
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="15"><title>Rowebotic Review</title>
<style>
  :root { color-scheme: light dark }
  body { max-width: 76rem; margin: 3rem auto; padding: 0 1.25rem; font: .9rem / 1.55 Menlo, Monaco, monospace }
  h1 { margin-bottom: 1.5rem; line-height: 1.15 }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .35rem 1rem }
  dd { margin: 0 }
  code { font: inherit; overflow-wrap: anywhere }
  section { margin-top: 2rem }
  .history { overflow-x: auto }
  table { width: 100%; border-collapse: collapse }
  th, td { text-align: left; vertical-align: top; padding: .4rem .65rem .4rem 0; border-bottom: 1px solid GrayText }
  td:last-child { white-space: nowrap }
</style>
</head><body><main><h1>Rowebotic Review</h1>
<dl><dt>Status</dt><dd>${escapeHtml(status.phase)}</dd>
<dt>Last poll</dt><dd>${date(status.lastPollAt)}</dd>
<dt>Next poll</dt><dd>${date(status.nextPollAt)}</dd></dl>
${active ? `<section><h2>Active batch</h2><ul>${active}</ul></section>` : ''}
<section><h2>Waiting PRs</h2>${waiting ? `<ul>${waiting}</ul>` : '<p>No waiting PRs observed.</p>'}</section>
<section><h2>Recent reviews</h2>${recent ? `<div class="history"><table><thead><tr><th>Pull request</th><th>Verdict</th><th>Comments</th><th>Submitted</th></tr></thead>
<tbody>${recent}</tbody></table></div>` : '<p>No completed reviews since startup.</p>'}</section>
${status.query ? `<section><h2>Review criteria</h2>
${status.query.includes('label:rowebotic-review') ? '<p>To request a review, add the <strong>rowebotic-review</strong> label to your PR.</p>' : ''}
<p>Open PRs in ${escapeHtml(status.repo!)} matching the watcher’s GitHub search</p>
<code>${escapeHtml(status.query)}</code></section>` : ''}
</main></body></html>`)
}
