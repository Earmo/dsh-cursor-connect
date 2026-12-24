import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime, MessageId, type GenerateOptions, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { createCursorAdapter } from '../src/adapter.ts'
import { createCursorShim } from '../src/shim.ts'
import { sendLoopback } from './loopback-request.ts'

const route = { provider: 'cursor', model: 'default' }
const parameters = { type: 'object', properties: { query: { type: 'string' } } }
const search = { name: 'mcp_search_tools', description: 'Search tools.', parameters }
const describeTool = { name: 'mcp_describe_tool', description: 'Describe a tool.', parameters }
const execute = Object.freeze({
  name: 'mcp_execute_tool', description: 'Execute a tool.',
  parameters: {
    type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name', 'arguments'],
  },
})
const direct = { name: 'mcp__sample__public', description: 'Public tool.', parameters }
const deferred = { name: 'mcp__sample__lookup', description: 'Hidden tool.', parameters, deferLoading: true } satisfies ToolSchema
const invocation = { name: deferred.name, arguments: { query: 'example' } }

type Entry = 'llm' | 'llm-prepared' | 'direct' | 'prepared'

async function rpc(url: URL, id: number, method: string, params?: object): Promise<unknown> {
  const response = await sendLoopback(Number(url.port), {
    method: 'POST', path: url.pathname, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  if (response.status !== 200) throw new Error(`MCP HTTP ${response.status}`)
  return JSON.parse(response.body)
}

/** 从假 agent 实际收到的 MCP 地址读回清单，经过 pi-ai 和回环 HTTP 的真实序列化。 */
async function request(entry: Entry, input: Pick<GenerateOptions, 'tools' | 'toolHistory'>, invoke = false) {
  let listed: unknown
  let blocked: unknown
  const shim = createCursorShim({
    resolveApiKey: async () => 'crsr_example_offline',
    contextTokens: () => 200_000,
    runtime: {
      async listCatalog() { return [] },
      async createLocalAgent({ mcpServers }) {
        const endpoint = mcpServers?.dsh?.url
        if (endpoint === undefined) throw new Error('缺少本轮 MCP 地址')
        const url = new URL(endpoint)

        return {
          async send() {
            return {
              async *stream() {
                listed = await rpc(url, 1, 'tools/list')
                if (invoke) {
                  blocked = await rpc(url, 2, 'tools/call', { name: `dsh__${deferred.name}`, arguments: invocation.arguments })
                  await rpc(url, 3, 'tools/call', { name: 'dsh__mcp_execute_tool', arguments: invocation })
                }
                yield { type: 'assistant' as const, text: 'ok' }
              },
              async cancel() {},
              async wait() { return { status: 'finished' } },
            }
          },
          close() {},
        }
      },
    },
  })
  await shim.ready
  const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
  const llm = new LlmRuntime(new Context())
  const dispose = llm.registerAdapter(['cursor'], adapter)
  try {
    const options: GenerateOptions = { ...route, ...input, messages: [{ role: 'user', content: [{ type: 'text', text: '查询示例' }] }] }
    const entries = {
      llm: () => llm,
      'llm-prepared': () => llm.prepareCall(route),
      direct: () => adapter,
      prepared: () => adapter.prepareCall(route.provider, route.model),
    }
    const target = await entries[entry]()
    const chunks: StreamChunk[] = []
    for await (const chunk of target.stream(Object.freeze(options))) {
      chunks.push(chunk)
    }
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: invoke ? 'tool-calls' : 'stop' } })
    return { listed, blocked, chunks }
  } finally {
    dispose()
    await shim.close()
  }
}

describe('Cursor 本轮工具可见性', () => {
  it.each(['llm', 'llm-prepared'] as const)('%s 已移除延迟标记时按原始声明隐藏工具，公开入口原样交回调用', async entry => {
    const tools = [search, describeTool, execute, deferred, direct]
    const { listed, blocked, chunks } = await request(entry, { tools, toolHistory: { tools, updates: [] } }, true)
    expect(blocked).toMatchObject({ result: { isError: true, content: [{ text: 'unknown tool' }] } })
    expect(listed).toMatchObject({ result: { tools: [
      { name: 'dsh__mcp_search_tools' }, { name: 'dsh__mcp_describe_tool' },
      {
        name: 'dsh__mcp_execute_tool', inputSchema: execute.parameters,
        description: expect.stringMatching(/Execute a tool\.[\s\S]*mcp_search_tools[\s\S]*mcp_describe_tool[\s\S]*job ID/i),
      },
      { name: 'dsh__mcp__sample__public', description: direct.description, inputSchema: parameters },
    ] } })
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls).toMatchObject([{ name: 'mcp_execute_tool', arguments: JSON.stringify(invocation) }])
  })

  it('按最新声明处理新增和重新公开的工具，历史中已移除的工具不再提供', async () => {
    const restored = { ...direct, deferLoading: true } satisfies ToolSchema
    const tools = [direct, deferred, execute]
    const { listed } = await request('llm-prepared', {
      tools,
      toolHistory: {
        tools: [search, describeTool, restored, execute],
        updates: [
          { messageId: MessageId('addition'), additions: [deferred] },
          { messageId: MessageId('restored'), additions: [direct] },
        ],
      },
    })
    expect(listed).toMatchObject({ result: { tools: [
      { name: 'dsh__mcp__sample__public' },
      { name: 'dsh__mcp_execute_tool', description: expect.not.stringMatching(/mcp_search_tools|mcp_describe_tool/) },
    ] } })
  })

  it.each(['direct', 'prepared'] as const)('%s 没有历史时使用本轮标记，保留可直调工具', async entry => {
    const { listed } = await request(entry, { tools: [deferred, direct, execute] })
    expect(listed).toMatchObject({ result: { tools: [
      { name: 'dsh__mcp__sample__public' }, { name: 'dsh__mcp_execute_tool', description: expect.stringMatching(/job ID/i) },
    ] } })
  })

  it('只有延迟工具时清单为空，不添加宿主没有声明的执行入口', async () => {
    const tools = [deferred]
    const { listed } = await request('llm', { tools, toolHistory: { tools, updates: [] } })
    expect(listed).toMatchObject({ result: { tools: [] } })
  })

  it('只隐藏了非 MCP 工具时不改写公开入口说明', async () => {
    const tools = [{ ...deferred, name: 'other' }, execute]
    const { listed } = await request('llm', { tools, toolHistory: { tools, updates: [] } })
    expect(listed).toMatchObject({ result: { tools: [{ name: 'dsh__mcp_execute_tool', description: execute.description }] } })
  })

  it('旧宿主未提供延迟标记或历史时保持原有工具和执行说明', async () => {
    const { listed } = await request('llm', { tools: [direct, execute] })
    expect(listed).toMatchObject({ result: { tools: [
      { name: 'dsh__mcp__sample__public' }, { name: 'dsh__mcp_execute_tool', description: execute.description },
    ] } })
  })
})
