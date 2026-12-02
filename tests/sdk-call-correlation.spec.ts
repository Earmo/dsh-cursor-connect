/** 工单 26：SDK 内部关联、当前传输缺口与未知时序分别验证，不预配宿主结算编号。 */
import { Context } from '@deepseek-ai/cordis'
import { createMessage, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { InteractionUpdate } from '@cursor/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { createCursorAdapter } from '../src/adapter.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { createCursorShim, type CursorShim } from '../src/shim.ts'
import type { TranscriptMessage } from '../src/transcript.ts'
import { sendLoopback } from './loopback-request.ts'
import { createSdkCallFixture, inspectSdkAssociation, type SdkAction } from './sdk-call-correlation-fixture.ts'

function completed(modelCallId: string, reasoningTokens = 7): Extract<InteractionUpdate, { type: 'model-call-completed' }> {
  return {
    type: 'model-call-completed', modelCallId,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens },
  }
}

function started(callId: string, modelCallId: string): InteractionUpdate {
  return {
    type: 'tool-call-started', callId, modelCallId,
    toolCall: { type: 'mcp', args: { providerIdentifier: 'dsh', toolName: 'dsh__read', args: { path: 'same.txt' } } },
  }
}

function delta(update: InteractionUpdate): SdkAction {
  return { kind: 'delta', update }
}

function usage(inputTokens = 100, outputTokens = 20): SdkAction {
  return {
    kind: 'message',
    message: {
      type: 'usage', agent_id: 'sdk-agent', run_id: 'sdk-run',
      usage: { inputTokens, outputTokens, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: inputTokens + outputTokens },
    },
  }
}

function toolMessage(callId: string): SdkAction {
  return {
    kind: 'message',
    message: { type: 'tool_call', agent_id: 'sdk-agent', run_id: 'sdk-run', call_id: callId, name: 'dsh__read', status: 'running', args: { path: 'same.txt' } },
  }
}

const answer: SdkAction = {
  kind: 'message',
  message: { type: 'assistant', agent_id: 'sdk-agent', run_id: 'sdk-run', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of stream) values.push(value)
  return values
}

/** 从假 SDK 的公开回调接收原始事件；此观察者不会接入生产运行时。 */
async function observeSdk(updates: readonly InteractionUpdate[]): Promise<InteractionUpdate[]> {
  const fixture = createSdkCallFixture([updates.map(delta)])
  const received: InteractionUpdate[] = []
  const run = await fixture.directAgent.send('offline', { onDelta: ({ update }) => { received.push(update) } })
  await collect(run.stream())
  expect(fixture.subscriptions).toEqual([true])
  return received
}

describe('SDK 事件内的显式关联（不代表已关联 DSH）', () => {
  it.each(['早到', '迟到', '乱序并重复'] as const)('逐调用用量%s时可按显式 ID 关联同批多个工具', async (order) => {
    const calls = [started('sdk-tool-a', 'model-a'), started('sdk-tool-b', 'model-a')] as const
    const update = completed('model-a')
    const events = order === '早到' ? [update, ...calls]
      : order === '迟到' ? [...calls, update] : [calls[1], update, calls[0], update]
    const received = await observeSdk(events)
    expect(inspectSdkAssociation(received, 'sdk-tool-a')).toEqual({ kind: 'unique', modelCallId: 'model-a' })
    expect(inspectSdkAssociation(received, 'sdk-tool-b')).toEqual({ kind: 'unique', modelCallId: 'model-a' })
  })

  it('多次工具回交及同一步骤重试使用不同 ID 时，迟到用量仍可定位 SDK 调用', async () => {
    const received = await observeSdk([
      { type: 'step-started', stepId: 1 },
      started('attempt-a', 'model-a'),
      started('attempt-b', 'model-b'),
      { type: 'step-completed', stepId: 1, stepDurationMs: 1 },
      { type: 'step-started', stepId: 2 },
      started('next-step', 'model-c'),
      completed('model-c'), completed('model-b'), completed('model-a'),
    ])
    expect(['attempt-a', 'attempt-b', 'next-step'].map(id => inspectSdkAssociation(received, id))).toEqual([
      { kind: 'unique', modelCallId: 'model-a' },
      { kind: 'unique', modelCallId: 'model-b' },
      { kind: 'unique', modelCallId: 'model-c' },
    ])
  })

  it('同一步骤重试复用工具 ID 却指向两个模型调用时，不能唯一关联', async () => {
    const received = await observeSdk([
      { type: 'step-started', stepId: 1 },
      started('reused-tool', 'attempt-a'), completed('attempt-a'),
      started('reused-tool', 'attempt-b'), completed('attempt-b'),
    ])
    expect(inspectSdkAssociation(received, 'reused-tool')).toEqual({ kind: 'ambiguous' })
  })

  it.each([
    { name: '工具 ID 为空', events: [started('', 'model-a'), completed('model-a')], id: '' },
    { name: '模型 ID 为空', events: [started('tool-a', ''), completed('')], id: 'tool-a' },
    { name: '工具事件缺失', events: [completed('model-a')], id: 'tool-a' },
    { name: '逐调用用量缺失', events: [started('tool-a', 'model-a')], id: 'tool-a' },
    { name: '只有 turn 汇总', events: [{ type: 'turn-ended', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0 } }], id: 'tool-a' },
  ] satisfies ReadonlyArray<{ name: string, events: InteractionUpdate[], id: string }>)('$name时证据不足，不推算归属', async ({ events, id }) => {
    expect(inspectSdkAssociation(await observeSdk(events), id)).toEqual({ kind: 'insufficient' })
  })

  it('两会话复用相同字符串 ID 时仅在各自事件范围关联，混合后产生冲突', async () => {
    const a = await observeSdk([started('same-id', 'model-a'), completed('model-a')])
    const b = await observeSdk([started('same-id', 'model-b'), completed('model-b')])
    expect(inspectSdkAssociation(a, 'same-id')).toEqual({ kind: 'unique', modelCallId: 'model-a' })
    expect(inspectSdkAssociation(b, 'same-id')).toEqual({ kind: 'unique', modelCallId: 'model-b' })
    expect(inspectSdkAssociation([...a, ...b], 'same-id')).toEqual({ kind: 'ambiguous' })
  })
})

describe('当前生产转换与回环的关联缺口', () => {
  const opened: CursorShim[] = []
  afterEach(async () => { await Promise.all(opened.splice(0).map(shim => shim.close())) })

  async function open(scripts: readonly (readonly SdkAction[])[]) {
    const fixture = createSdkCallFixture(scripts)
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key', runtime: createCursorSdkRuntime(fixture.load), contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    return { fixture, shim }
  }

  it('当前运行时没有订阅逐调用回调，原始工具事件也未转发 ID', async () => {
    const fixture = createSdkCallFixture([[delta(completed('model-a')), toolMessage('sdk-tool-a'), usage()]])
    const agent = await createCursorSdkRuntime(fixture.load).createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    try {
      const run = await agent.send('offline')
      expect(await collect(run.stream())).toEqual([{
        type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: 120 },
      }])
      expect(fixture.offeredUpdates).toEqual([completed('model-a')])
      expect(fixture.subscriptions).toEqual([false])
    } finally {
      agent.close()
    }
  })

  it('两次回交中相同工具参数不提供 SDK 到桥接 ID 的唯一键，迟到明细不出现在 SSE', async () => {
    // 同段两个模型调用的模拟用量各为 50/10，合计与普通流的 100/20 一致。
    const firstModel = { ...completed('model-a', 3), usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 3 } }
    const otherModel = { ...firstModel, modelCallId: 'model-extra' }
    const { fixture, shim } = await open([[
      delta(started('sdk-tool-a', 'model-a')), delta(started('sdk-tool-b', 'model-extra')),
      toolMessage('sdk-tool-a'), toolMessage('sdk-tool-b'), usage(), { kind: 'tools', rpcIds: [3, 4] },
      delta(firstModel), delta(otherModel), delta(firstModel),
      delta(started('sdk-tool-c', 'model-b')), toolMessage('sdk-tool-c'),
      usage(108, 24), { kind: 'tools', rpcIds: [3] },
      delta(firstModel), answer,
    ]])
    const messages: TranscriptMessage[] = [{ role: 'user', content: 'read twice' }]
    const bridgeIds: string[] = []
    for (const [count, expected] of [
      [2, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } }],
      [1, { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12, prompt_tokens_details: { cached_tokens: 0 } }],
    ] as const) {
      const frames = await chat(shim, messages)
      const calls = callsOf(frames)
      expect(calls).toHaveLength(count)
      expect(frames.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([expected])
      for (const call of calls) {
        expect(call.id).toMatch(/^call_[a-f0-9]{24}$/)
        expect(call.function).toEqual({ name: 'read', arguments: '{"path":"same.txt"}' })
        bridgeIds.push(call.id)
      }
      messages.push(
        { role: 'assistant', tool_calls: calls.map(call => ({ ...call, type: 'function' })) },
        ...calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: 'ok' })),
      )
    }
    const final = await chat(shim, messages)
    expect(final.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([])
    expect(new Set(bridgeIds).size).toBe(3)
    expect(fixture.sendCount).toBe(1)
    expect(fixture.replies).toEqual([3, 4, 3].map(id => ({
      jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }], isError: false },
    })))
    expect(final).toContainEqual(expect.objectContaining({ choices: [expect.objectContaining({ finish_reason: 'stop' })] }))
    expect(JSON.stringify(final)).toContain('done')
    expect(fixture.subscriptions).toEqual([false])
    expect(inspectSdkAssociation(fixture.offeredUpdates, 'sdk-tool-a')).toEqual({ kind: 'unique', modelCallId: 'model-a' })
    expect(inspectSdkAssociation(fixture.offeredUpdates, 'sdk-tool-b')).toEqual({ kind: 'unique', modelCallId: 'model-extra' })
    for (const id of bridgeIds) {
      expect(inspectSdkAssociation(fixture.offeredUpdates, id)).toEqual({ kind: 'insufficient' })
    }
  })

  it('首字节前认证重试产生第二次 SDK send，两个调用标识均未成为公开用量标识', async () => {
    const { fixture, shim } = await open([
      [delta(completed('failed-model')), { kind: 'error' }],
      [delta(completed('retry-model')), usage(), answer],
    ])
    const frames = await chat(shim, [{ role: 'user', content: 'retry' }])
    expect(fixture.sendCount).toBe(2)
    expect(fixture.subscriptions).toEqual([false, false])
    expect(frames.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([{
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 },
    }])
    expect(JSON.stringify(frames)).not.toContain('failed-model')
    expect(JSON.stringify(frames)).not.toContain('retry-model')
  })

  it('取消后旧运行仍产生模拟迟到事件时，两条运行流保持独立但都缺少关联标识', async () => {
    const fixture = createSdkCallFixture([
      [usage(), delta(completed('cancelled-model')), usage()],
      [delta(completed('rebuilt-model')), usage(108, 24)],
    ], { emitAfterCancel: true })
    const runtime = createCursorSdkRuntime(fixture.load)
    const first = await runtime.createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    try {
      const run = await first.send('first')
      const stream = run.stream()[Symbol.asyncIterator]()
      expect((await stream.next()).done).toBe(false)
      await run.cancel()
      expect((await stream.next()).value).toEqual({
        type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: 120 },
      })
      expect((await stream.next()).done).toBe(true)
    } finally {
      first.close()
    }
    const rebuilt = await runtime.createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    try {
      const run = await rebuilt.send('rebuilt')
      expect(await collect(run.stream())).toEqual([{
        type: 'usage', usage: { inputTokens: 108, outputTokens: 24, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: 132 },
      }])
      expect(fixture.offeredUpdates).toEqual([completed('cancelled-model'), completed('rebuilt-model')])
      expect(fixture.subscriptions).toEqual([false, false])
      expect(fixture.cancelCount).toBe(1)
    } finally {
      rebuilt.close()
    }
  })

  it('同一 shim 的两会话交错回交，相同 SDK ID 和 RPC 编号不会合并工具结果', async () => {
    const secondModel = completed('model-b')
    const secondUsage = { ...secondModel, usage: { ...secondModel.usage, inputTokens: 200, outputTokens: 30 } }
    const { fixture, shim } = await open([
      [delta(started('same-sdk-id', 'model-a')), toolMessage('same-sdk-id'), usage(), { kind: 'tools', rpcIds: [3] }, delta(completed('model-a')), answer],
      [delta(started('same-sdk-id', 'model-b')), toolMessage('same-sdk-id'), usage(200, 30), { kind: 'tools', rpcIds: [3] }, delta(secondUsage), answer],
    ])
    const a: TranscriptMessage[] = [{ role: 'user', content: 'same prompt' }]
    const b: TranscriptMessage[] = [{ role: 'user', content: 'same prompt' }]
    const firstA = await chat(shim, a, 'session-a')
    const firstB = await chat(shim, b, 'session-b')
    expect(firstA.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([{
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 },
    }])
    expect(firstB.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([{
      prompt_tokens: 200, completion_tokens: 30, total_tokens: 230, prompt_tokens_details: { cached_tokens: 60 },
    }])
    const [callA] = callsOf(firstA)
    const [callB] = callsOf(firstB)
    if (callA === undefined || callB === undefined) throw new Error('missing interleaved tool calls')
    expect(callA.id).not.toBe(callB.id)
    for (const [messages, call, sessionId, text] of [[b, callB, 'session-b', 'result-B'], [a, callA, 'session-a', 'result-A']] as const) {
      messages.push(
        { role: 'assistant', tool_calls: [{ ...call, type: 'function' }] },
        { role: 'tool', tool_call_id: call.id, content: text },
      )
      const final = await chat(shim, messages, sessionId)
      expect(JSON.stringify(final)).toContain('done')
      expect(final.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([])
    }
    expect(fixture.sendCount).toBe(2)
    expect(fixture.replies).toEqual(['result-B', 'result-A'].map(text => ({
      jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text }], isError: false },
    })))
    expect(fixture.subscriptions).toEqual([false, false])
  })

  it('只有 Run.wait 累计用量时不能把推理 7 分配到两个已知模型调用', async () => {
    const fixture = createSdkCallFixture([[
      delta(started('sdk-a', 'model-a')), delta(started('sdk-b', 'model-b')),
      toolMessage('sdk-a'), toolMessage('sdk-b'),
    ]], {
      waitUsage: { inputTokens: 100, outputTokens: 24, totalTokens: 124, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 7 },
    })
    const agent = await createCursorSdkRuntime(fixture.load).createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    try {
      const run = await agent.send('offline totals')
      expect(await collect(run.stream())).toEqual([])
      expect(await run.wait()).toEqual({
        status: 'finished', usage: { inputTokens: 100, outputTokens: 24, totalTokens: 124, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 7 },
      })
      expect(fixture.offeredUpdates).toEqual([started('sdk-a', 'model-a'), started('sdk-b', 'model-b')])
      expect(inspectSdkAssociation(fixture.offeredUpdates, 'sdk-a')).toEqual({ kind: 'insufficient' })
      expect(inspectSdkAssociation(fixture.offeredUpdates, 'sdk-b')).toEqual({ kind: 'insufficient' })
    } finally {
      agent.close()
    }
  })

  it('DSH LlmRuntime 只收到无原结算序号的普通用量，逐调用明细未抵达此边界', async () => {
    const { fixture, shim } = await open([[delta(completed('model-a')), usage(), answer]])
    const ctx = new Context()
    let dispose: (() => void) | undefined
    try {
      const llm = new LlmRuntime(ctx)
      dispose = llm.registerAdapter(['cursor'], createCursorAdapter({
        shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
      }))
      const prepared = await llm.prepareCall({ provider: 'cursor', model: 'default' })
      const chunks = await collect(prepared.stream({
        ...prepared.config,
        messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } })],
      }))
      expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual([{
        type: 'usage', usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 60, totalTokens: 120 },
      }])
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(fixture.subscriptions).toEqual([false])
    } finally {
      try {
        dispose?.()
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })
})

const tool = { type: 'function', function: { name: 'read', description: 'Read test data', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

async function chat(shim: CursorShim, messages: readonly TranscriptMessage[], sessionId = 'offline-correlation'): Promise<Record<string, unknown>[]> {
  const response = await sendLoopback(shim.port, {
    method: 'POST', path: '/v1/chat/completions',
    headers: { authorization: `Bearer ${shim.secret}`, 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ stream: true, model: 'default', tools: [tool], messages }),
  })
  expect(response.status).toBe(200)
  return response.body.split('\n').flatMap((line) => {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') return []
    const value: unknown = JSON.parse(line.slice(6))
    return isRecord(value) ? [value] : []
  })
}

function callsOf(frames: readonly Record<string, unknown>[]): Array<{ id: string, function: { name: string, arguments: string } }> {
  return frames.flatMap((frame) => {
    if (!Array.isArray(frame.choices)) return []
    return frame.choices.flatMap((choice: unknown) => {
      if (!isRecord(choice) || !isRecord(choice.delta) || !Array.isArray(choice.delta.tool_calls)) return []
      return choice.delta.tool_calls.flatMap((call: unknown) => {
        if (!isRecord(call) || typeof call.id !== 'string' || !isRecord(call.function)
          || typeof call.function.name !== 'string' || typeof call.function.arguments !== 'string') return []
        return [{ id: call.id, function: { name: call.function.name, arguments: call.function.arguments } }]
      })
    })
  })
}
