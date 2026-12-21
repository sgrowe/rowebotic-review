// MCP clients: jj and psql over stdio, GitHub over streamable HTTP.
// One of each per run, shared by all agents.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const execFileAsync = promisify(execFile)

export type JsonSchema = {
  type?: string | string[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  enum?: unknown[]
  description?: string
  [key: string]: unknown
}

export type McpTool = {
  server: string
  name: string
  description: string
  inputSchema: JsonSchema
}

export class McpServer {
  readonly name: string
  readonly client: Client
  readonly tools: McpTool[]
  readonly instructions: string | undefined

  constructor(name: string, client: Client, tools: McpTool[], instructions: string | undefined) {
    this.name = name
    this.client = client
    this.tools = tools
    this.instructions = instructions
  }

  /** Call a tool and return its text content. `isError` results throw. */
  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    return (await this.callBlocks(tool, args, signal)).join('\n')
  }

  /** Call a tool and return each content block as text. `isError` results throw. */
  async callBlocks(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string[]> {
    const result = await this.client.callTool({ name: tool, arguments: args }, undefined, {
      signal,
      // Large diffs and searches can be slow; the agent timeout bounds the rest.
      timeout: 10 * 60 * 1000,
      resetTimeoutOnProgress: true,
    })
    const blocks = mcpResultBlocks(result)
    if (result.isError) throw new McpToolError(blocks.join('\n') || `${tool} failed`)
    return blocks
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => {})
  }
}

export class McpToolError extends Error {
  override name = 'McpToolError'
}

type McpResult = { content?: unknown; structuredContent?: unknown; [key: string]: unknown }

/** Each content block as text: text blocks as is, others as JSON. Falls back to the structured content. */
export function mcpResultBlocks(result: McpResult): string[] {
  const parts: string[] = []
  for (const block of (result.content as { type: string; text?: string }[] | undefined) ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else parts.push(JSON.stringify(block))
  }
  if (parts.length === 0 && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent))
  return parts
}

export function mcpResultText(result: McpResult): string {
  return mcpResultBlocks(result).join('\n')
}

export async function connect(name: string, transport: StdioClientTransport | StreamableHTTPClientTransport, only?: Set<string>) {
  const client = new Client({ name: 'rowebotic-review', version: '0.1.0' })
  try {
    await client.connect(transport)
    const tools: McpTool[] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools({ cursor })
      for (const tool of page.tools) {
        if (only && !only.has(tool.name)) continue
        tools.push({
          server: name,
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema as JsonSchema,
        })
      }
      cursor = page.nextCursor
    } while (cursor)
    return new McpServer(name, client, tools, client.getInstructions())
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
}

export async function startStdio(name: string, command: string, cwd: string): Promise<McpServer> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  return connect(name, new StdioClientTransport({ command, args: [], cwd, env, stderr: 'inherit' }))
}

export const githubTools = ['pull_request_read', 'pull_request_review_write', 'add_comment_to_pending_review'] as const

export async function startGitHub(): Promise<McpServer> {
  const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', 'github.com'])
  const transport = new StreamableHTTPClientTransport(new URL('https://api.githubcopilot.com/mcp/'), {
    requestInit: { headers: { Authorization: `Bearer ${stdout.trim()}` } },
  })
  return connect('github', transport, new Set(githubTools))
}

export type McpServers = { jj: McpServer; psql: McpServer; github: McpServer }

export async function startServerGroup(starters: { [K in keyof McpServers]: () => Promise<McpServers[K]> }): Promise<McpServers> {
  const [jj, psql, github] = await Promise.allSettled([
    starters.jj(),
    starters.psql(),
    starters.github(),
  ])
  if (jj.status === 'fulfilled' && psql.status === 'fulfilled' && github.status === 'fulfilled') {
    return { jj: jj.value, psql: psql.value, github: github.value }
  }
  await Promise.all([jj, psql, github].map(result => result.status === 'fulfilled' ? result.value.close() : undefined))
  const failure = [jj, psql, github].find(result => result.status === 'rejected') as PromiseRejectedResult
  throw failure.reason
}

export async function startServers(cwd: string): Promise<McpServers> {
  return startServerGroup({
    jj: () => startStdio('jj', 'jj-read-only-mcp', cwd),
    psql: () => startStdio('psql', 'psql-schema-mcp', cwd),
    github: startGitHub,
  })
}

export async function closeServers(servers: Partial<McpServers>): Promise<void> {
  await Promise.all(Object.values(servers).map(server => server?.close()))
}
