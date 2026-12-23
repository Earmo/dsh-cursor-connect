import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { createMessage, createToolResultMessage, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { withAbortSignal } from '../src/abortable.ts'
import { createCursorAdapter } from '../src/adapter.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { createCursorShim, type CursorShim } from '../src/shim.ts'
import { hasDshMetrics, openDshStopHost } from './dsh-stop-host-fixture.ts'
import { createSdkCallFixture, type SdkAction } from './sdk-call-correlation-fixture.ts'

// 模拟由宿主各生产者扩展的来源。提醒和真实输入可以具有完全相同的正文。
declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'time-context': { kind: 'time-context' }
    'runtime-context': { kind: 'runtime-context' }
    'tool-jobs': { kind: 'tool-jobs' }
    'compact-checkpoint': { kind: 'compact-checkpoint' }
  }
}

const model = { id: 'default', name: 'Default', contextTokens: 200_000 }
const route = { provider: 'cursor', model: model.id }
const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
const ids = { agent_id: 'offline-agent', run_id: 'offline-run' }
const answer: SdkAction = {
  kind: 'message', message: { type: 'assistant', ...ids, message: { role: 'assistant', content: [{ type: 'text', text: '核对完成' }] } },
}
const read: SdkAction = { kind: 'tools', rpcIds: [1] }
const user = createMessage({ role: 'user', content: [{ type: 'text', text: '核对文件' }], source: { kind: 'user' } })
const reminder = '<system-reminder>当前时间已更新</system-reminder>'
const notice = createMessage({ role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: reminder }] })
const opened: CursorShim[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(shim => shim.close()))
})

async function setup(prepared: boolean, actions: SdkAction[], inputTokens = 60_000) {
  const usage = { inputTokens, outputTokens: 50, cacheReadTokens: inputTokens - 10_000, cacheWriteTokens: 0, totalTokens: inputTokens + 50, reasoningTokens: 20 }
  const fixture = createSdkCallFixture([[
    ...actions, answer, { kind: 'message', message: { type: 'usage', ...ids, usage } },
  ], [answer]], { waitUsage: usage })
  const shim = createCursorShim({
    resolveApiKey: async () => 'crsr_example_offline',
    runtime: createCursorSdkRuntime(fixture.load),
    contextTokens: () => model.contextTokens,
  })
  opened.push(shim)
  await shim.ready
  const adapter = createCursorAdapter({ shim, models: () => [model] })
  const target = prepared ? await adapter.prepareCall(route.provider, route.model) : adapter
  const request = async (messages: RequestMessage[]): Promise<StreamChunk[]> => {
    const chunks: StreamChunk[] = []
    for await (const chunk of target.stream({ ...route, tools, messages })) chunks.push(chunk)
    return chunks
  }
  return { request, fixture, adapter }
}

function exchange(chunks: StreamChunk[], text: string): RequestMessage[] {
  const [call] = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
  if (call === undefined) throw new Error('未收到工具调用')
  return [
    createMessage({ role: 'assistant', content: [call], source: { kind: 'model', ...route } }),
    createToolResultMessage({ callId: call.id, content: [{ type: 'text', text }], isError: false }),
  ]
}

describe('长任务中的工具续答', () => {
  it.each([false, true])('累计输入超过窗口时保留已完成答复和用量，预备调用 %s', async prepared => {
    const { request, fixture } = await setup(prepared, [read], 240_000)
    const first = await request([user])
    expect(first.some(chunk => chunk.type === 'usage')).toBe(false)
    const reply = await request([user, ...exchange(first, '正文')])
    expect(reply.filter(chunk => chunk.type === 'usage')).toEqual([{
      type: 'usage', usage: { inputTokens: 10_000, cacheReadTokens: 230_000, outputTokens: 50, totalTokens: 240_050, reasoningTokens: 20 },
    }])
    expect(reply.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')).toBe('核对完成')
    expect(reply.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(fixture.sendCount).toBe(1)
  })

  it.each([false, true])('连续工具结果后的宿主提醒随原运行各交回一次，预备调用 %s', async prepared => {
    const { request, fixture } = await setup(prepared, [read, read])
    const prior = [
      user, ...exchange(await request([user]), '文件一'),
      createMessage({ role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '新的运行环境' }] }),
      notice,
    ]
    const second = await request(prior)
    expect(fixture.sendCount).toBe(1)
    const last = await request([
      ...prior, ...exchange(second, '文件二'),
      createMessage({ role: 'user', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: '后台任务已完成' }] }),
    ])
    expect(last.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(fixture.replies).toMatchObject([
      { result: { content: [{ text: '文件一' }, { text: '新的运行环境' }, { text: reminder }] } },
      { result: { content: [{ text: '文件二' }, { text: '后台任务已完成' }] } },
    ])
    expect(fixture.sendCount).toBe(1)
    expect(fixture.cancelCount).toBe(0)
  })

  it('并行工具仅附加一次提醒，失败结果和成功结果互不影响', async () => {
    const { request, fixture } = await setup(true, [{ kind: 'tools', rpcIds: [1, 2] }])
    const first = await request([user])
    const calls = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls).toHaveLength(2)
    const reply = await request([
      user, createMessage({ role: 'assistant', content: calls, source: { kind: 'model', ...route } }),
      ...calls.map((call, index) => createToolResultMessage({
        callId: call.id, content: [{ type: 'text', text: `结果${index}` }], isError: index === 0,
      })), notice,
    ])
    expect(reply.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fixture.replies).toEqual(expect.arrayContaining([
      expect.objectContaining({ result: { isError: true, content: [{ type: 'text', text: '结果0' }, { type: 'text', text: reminder }] } }),
      expect.objectContaining({ result: { isError: false, content: [{ type: 'text', text: '结果1' }] } }),
    ]))
    expect(fixture.sendCount).toBe(1)
  })

  it('并行结果不全时，宿主提醒不能让 pi-ai 合成的缺失结果结算为成功', async () => {
    const { request, fixture } = await setup(true, [{ kind: 'tools', rpcIds: [1, 2] }])
    const first = await request([user])
    const calls = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    const [one] = calls
    if (one === undefined || calls.length !== 2) throw new Error('未收到两个并行调用')
    await request([
      user, createMessage({ role: 'assistant', content: calls, source: { kind: 'model', ...route } }),
      createToolResultMessage({ callId: one.id, content: [{ type: 'text', text: '已返回' }], isError: false }), notice,
    ])
    expect(fixture.sendCount).toBe(2)
    expect(fixture.cancelCount).toBe(1)
    expect(JSON.stringify(fixture.replies)).not.toContain('No result provided')
  })

  it.skipIf(!hasDshMetrics({ timeContext: true }))('实装 DSH 每步注入时间，累计超窗的完成答复仍进入会话', async () => {
    const { adapter, fixture } = await setup(false, [read], 240_000)
    const tool = tools[0]
    if (tool === undefined) throw new Error('缺少测试工具')
    const host = await openDshStopHost(adapter, tool, { timeContext: true, tokenMeter: true })
    try {
      const deadline = AbortSignal.timeout(10_000)
      const pending = await withAbortSignal(deadline, () => host.start(brandString<Branded<'SessionId'>>('time-notice'), '核对文件'))
      await withAbortSignal(deadline, () => pending.requested)
      pending.approve()
      await withAbortSignal(deadline, () => pending.agent.whenIdle())
      const events = pending.agent.session.snapshotEvents()
      expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(0)
      expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
      expect(JSON.stringify(events.filter(event => event.type === 'assistant/message'))).toContain('核对完成')
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      expect(fixture.sendCount).toBe(1)
      expect(JSON.stringify(fixture.replies)).toContain('<system-reminder>')
      expect(host.meter?.tokenUsage(pending.agent.session)).toMatchObject({
        uncachedInputTokens: 10_000, outputTokens: 50, cacheReadTokens: 230_000,
      })
    } finally {
      await host.close()
    }
  })

  it.each(['user', 'compact-checkpoint'] as const)('工具后的 %s 即使写着提醒标签也仍然重建', async kind => {
    const { request, fixture } = await setup(true, [read])
    await request([
      user, ...exchange(await request([user]), '文件内容'),
      createMessage({ role: 'user', source: { kind }, content: [{ type: 'text', text: reminder }] }), notice,
    ])
    expect(fixture.sendCount).toBe(2)
    expect(fixture.cancelCount).toBe(1)
  })
})
