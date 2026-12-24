/** 分别验证 SDK 内部关联、跨步骤用量与未知时序，不预配宿主结算编号。 */
import { Context } from '@deepseek-ai/cordis'
import { createMessage, createToolResultMessage, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { InteractionUpdate } from '@cursor/sdk'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withAbortSignal } from '../src/abortable.ts'
import { createCursorAdapter } from '../src/adapter.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { createCursorShim, type CursorShim } from '../src/shim.ts'
import type { TranscriptMessage } from '../src/transcript.ts'
import { hasDshMetrics, openDshStopHost } from './dsh-stop-host-fixture.ts'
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

describe('SDK 运行计量和工具回交', () => {
  const opened: CursorShim[] = []
  afterEach(async () => { await Promise.all(opened.splice(0).map(shim => shim.close())) })

  async function open(scripts: readonly (readonly SdkAction[])[], options?: Parameters<typeof createSdkCallFixture>[1]) {
    const fixture = createSdkCallFixture(scripts, options)
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key', runtime: createCursorSdkRuntime(fixture.load), contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    return { fixture, shim }
  }

  it('普通流尚无用量时，工具回交先报告已完成的调用，重复事件和整轮汇总不再累加', async () => {
    const first = completed('model-a')
    const { shim } = await open([[
      delta(first), delta(first), { kind: 'tools', rpcIds: [1, 2] },
      delta(first), delta(completed('model-b', 0)), answer,
      { kind: 'message', message: { type: 'usage', agent_id: 'sdk-agent', run_id: 'sdk-run', usage: {
        inputTokens: 200, outputTokens: 40, cacheReadTokens: 120, cacheWriteTokens: 0, totalTokens: 240, reasoningTokens: 7,
      } } },
    ]])
    const messages: TranscriptMessage[] = [{ role: 'user', content: 'read twice' }]
    const frames = await chat(shim, messages)
    const calls = callsOf(frames)
    expect(calls).toHaveLength(2)
    const expected = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } }
    expect(frames.flatMap(frame => frame.usage ?? [])).toEqual([{
      ...expected, completion_tokens_details: { reasoning_tokens: 7 },
    }])
    messages.push(
      { role: 'assistant', tool_calls: calls.map(call => ({ ...call, type: 'function' })) },
      ...calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: 'ok' })),
    )
    const final = await chat(shim, messages)
    expect(final.flatMap(frame => frame.usage ?? [])).toEqual([{
      ...expected, completion_tokens_details: { reasoning_tokens: 0 },
    }])
  })

  it.skipIf(!hasDshMetrics()).each([
    { name: 'read', steps: 1, late: false },
    { name: 'pwsh', steps: 15, late: false },
    { name: 'pwsh', steps: 15, late: true },
  ])('DSH 在第 $steps 次 $name 审批时统计速率、用量和上下文，工具返回后才有样本 $late', async ({ name, steps, late }) => {
    const actions: SdkAction[] = []
    const sample = (index: number): SdkAction => delta({
      type: 'model-call-completed', modelCallId: `model-${index}`,
      usage: { inputTokens: 20_000 + index * 100, outputTokens: 120, cacheReadTokens: 10_000, cacheWriteTokens: 0 },
    })
    const totals = (count: number) => ({
      inputTokens: count * 20_000 + count * (count + 1) * 50, outputTokens: count * 120,
      cacheReadTokens: count * 10_000, cacheWriteTokens: 0,
    })
    for (let index = 1; index <= steps; index++) {
      const handoff: SdkAction = name === 'read' ? { kind: 'tools', rpcIds: [index] } : { kind: 'callback', name: 'dsh__pwsh' }
      if (late) actions.push(handoff, sample(index))
      else actions.push(answer, sample(index), handoff)
    }
    const sum = totals(steps + 1)
    const waitUsage = { ...sum, totalTokens: sum.inputTokens + sum.outputTokens }
    actions.push(answer, sample(steps + 1), delta({ type: 'turn-ended', usage: sum }), {
      kind: 'message', message: { type: 'usage', agent_id: 'sdk-agent', run_id: 'sdk-run', usage: waitUsage },
    })
    const { fixture, shim } = await open([actions], { waitUsage })
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, { ...tool.function, name }, { tokenMeter: true, pauseAtCall: steps })
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++)
    try {
      const deadline = AbortSignal.timeout(10_000)
      const pending = await withAbortSignal(deadline, () => host.start(brandString<Branded<'SessionId'>>('live-usage'), 'read notes'))
      const { session } = pending.agent
      const { meter } = host
      if (!meter) throw new Error('DSH metrics are unavailable')
      const verify = (count: number, pressureTokens: number, omittedPrompt = 0) => {
        const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = totals(count)
        const omittedCache = omittedPrompt === 0 ? 0 : 10_000
        const omittedOutput = omittedPrompt === 0 ? 0 : 120
        const stats = meter.sessionStats(session)
        if (!isRecord(stats)) throw new Error('DSH session stats are unavailable')
        expect(stats.decodeTokens).toBe(outputTokens - omittedOutput)
        expect(stats.decodeMs).toBeGreaterThan(0)
        expect(meter.tokenUsage(session)).toStrictEqual({
          uncachedInputTokens: inputTokens - cacheReadTokens - (omittedPrompt - omittedCache),
          cacheReadTokens: cacheReadTokens - omittedCache, cacheWriteTokens, outputTokens: outputTokens - omittedOutput,
        })
        expect(meter.contextPressure(session)).toMatchObject({ contextWindow: 200_000, pressureTokens })
      }
      await withAbortSignal(deadline, () => pending.requested)
      expect(fixture.replies).toHaveLength(steps - 1)
      const reported = late ? steps - 1 : steps
      verify(reported, 20_000 + reported * 100)
      pending.approve()
      await withAbortSignal(deadline, () => pending.agent.whenIdle())
      // 用量迟到时，最后一个工具请求与最终答复归到同一段。原生底栏仅累计末次分项。
      const promptTokens = 20_000 + (steps + 1) * 100
      verify(steps + 1, promptTokens, late ? promptTokens - 100 : 0)
      expect(fixture.sendCount).toBe(1)
      const events = session.snapshotEvents()
      if (late) {
        const final = events.filter(event => event.type === 'assistant/message').at(-1)
        expect(final?.data).toMatchObject({
          usage: {
            inputTokens: promptTokens - 10_000, cacheReadTokens: 10_000, outputTokens: 120,
            totalTokens: waitUsage.totalTokens - totals(reported).inputTokens - totals(reported).outputTokens,
          },
        })
      }
      expect(meter.measure(session)).toMatchObject({ baseline: { kind: 'usage', tokens: promptTokens + 120 } })
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      const turn = meter.deriveTurnTokenUsage(events.slice(events.findIndex(event => event.type === 'turn/start')))
      if (late) expect(turn).toBeUndefined()
      else expect(turn).toMatchObject({ totalTokens: waitUsage.totalTokens, cacheReadTokens: sum.cacheReadTokens })
    } finally {
      clock.mockRestore()
      await host.close()
    }
  })

  it.each([false, true])('SDK 汇总重复回调时只计一次，保留明确的整轮总数 %s', async explicit => {
    const call = completed('model-a')
    const sum = { inputTokens: 200, outputTokens: 40, cacheReadTokens: 120, cacheWriteTokens: 0, reasoningTokens: 14 }
    const { shim } = await open([[
      delta(call), { kind: 'tools', rpcIds: [1] }, delta(call), answer,
      delta(explicit ? { type: 'turn-ended', usage: sum } : { type: 'turn-ended' }),
    ]], { waitUsage: { ...sum, totalTokens: 240 } })
    const user = { role: 'user', content: 'read notes' }
    const first = await chat(shim, [user])
    const [callA] = callsOf(first)
    if (callA === undefined) throw new Error('missing tool call')
    const next = await chat(shim, [
      user, { role: 'assistant', tool_calls: [{ ...callA, type: 'function' }] },
      { role: 'tool', tool_call_id: callA.id, content: 'ok' },
    ])
    const usage = {
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 7 },
    }
    expect(first.flatMap(frame => frame.usage ?? [])).toEqual([usage])
    expect(next.flatMap(frame => frame.usage ?? [])).toEqual(explicit ? [usage] : [])
  })

  it('同次发送的多轮汇总替换各自明细，保留覆盖完整输出的推理量', async () => {
    const first = completed('model-a')
    const second = completed('model-b', 3)
    const finalTurn = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0 }
    const { shim } = await open([[
      delta(first), delta({ type: 'turn-ended', usage: { ...first.usage, inputTokens: 120 } }), usage(120, 20),
      delta(second), delta({ type: 'turn-ended', usage: finalTurn }), usage(), answer,
    ]])
    const frames = await chat(shim, [{ role: 'user', content: 'multiple turns' }])
    expect(frames.flatMap(frame => frame.usage ?? [])).toEqual([{
      prompt_tokens: 220, completion_tokens: 40, total_tokens: 260,
      prompt_tokens_details: { cached_tokens: 120 }, completion_tokens_details: { reasoning_tokens: 10 },
    }])
  })

  it('同一个 agent 中复用模型调用 ID 的新发送独立计数', async () => {
    const fixture = createSdkCallFixture([[delta(completed('same', 2))], [delta(completed('same', 4))]])
    const agent = await createCursorSdkRuntime(fixture.load).createLocalAgent({ apiKey: 'crsr_example_key', model: { id: 'default' } })
    try {
      for (const reasoningTokens of [2, 4]) {
        const run = await agent.send('offline')
        expect(await collect(run.stream())).toEqual([])
        await run.wait()
        expect(run.modelUsage?.()).toEqual({ ...completed('same', reasoningTokens).usage, totalTokens: 120 })
      }
    } finally {
      agent.close()
    }
  })

  it('SDK 未提供整轮用量时，不把部分推理量当作整轮明细', async () => {
    const partial = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0 }
    const { shim } = await open([[
      delta(completed('model-a')), delta({ type: 'model-call-completed', modelCallId: 'model-b', usage: partial }), answer,
    ]], { waitUsage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 120, cacheWriteTokens: 0, totalTokens: 240, reasoningTokens: 7 } })
    const frames = await chat(shim, [{ role: 'user', content: 'reasoning' }])
    expect(frames.flatMap(frame => frame.usage ?? [])).toEqual([{
      prompt_tokens: 200, completion_tokens: 40, total_tokens: 240, prompt_tokens_details: { cached_tokens: 120 },
    }])
  })

  it('缓存读取和写入有交集时保留模型输入和读取，不把缓存写入另加一次', async () => {
    const sample = { inputTokens: 2038, outputTokens: 38, cacheReadTokens: 2032, cacheWriteTokens: 9 }
    const { shim } = await open([[
      delta({ type: 'model-call-completed', modelCallId: 'model-a', usage: sample }), answer,
    ]])
    const frames = await chat(shim, [{ role: 'user', content: 'read cached data' }])
    expect(frames.flatMap(frame => frame.usage ?? [])).toEqual([{
      prompt_tokens: 2038, completion_tokens: 38, total_tokens: 2076, prompt_tokens_details: { cached_tokens: 2032 },
    }])
  })

  it('回调缺少可靠计数或模型标识时不猜测用量，相同 ID 的有效事件仍可计入', async () => {
    const sample = completed('model-a')
    const { shim } = await open([[
      delta({ type: 'token-delta', tokens: 500 }), delta(completed(' ')),
      ...[{ inputTokens: -1 }, { outputTokens: 1.5 }, { inputTokens: Number.MAX_SAFE_INTEGER },
        { cacheReadTokens: 101 }, { cacheWriteTokens: Number.NaN }].map(invalid => delta({ ...sample, usage: { ...sample.usage, ...invalid } })),
      { kind: 'tools', rpcIds: [1] }, delta(sample), answer,
    ]])
    const user = { role: 'user', content: 'test usage' }
    const first = await chat(shim, [user])
    expect(first.flatMap(frame => frame.usage ?? [])).toEqual([])
    const [call] = callsOf(first)
    if (!call) throw new Error('missing tool call')
    const final = await chat(shim, [
      user, { role: 'assistant', tool_calls: [{ ...call, type: 'function' }] },
      { role: 'tool', tool_call_id: call.id, content: 'ok' },
    ])
    expect(final.flatMap(frame => frame.usage ?? [])).toMatchObject([{ prompt_tokens: 100, completion_tokens: 20 }])
  })

  it('运行时订阅逐调用用量，普通流不重复发送快照或转发工具 ID', async () => {
    const fixture = createSdkCallFixture([[delta(completed('model-a')), toolMessage('sdk-tool-a'), usage()]])
    const agent = await createCursorSdkRuntime(fixture.load).createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    try {
      const run = await agent.send('offline')
      expect(await collect(run.stream())).toEqual([{
        type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: 120 },
      }])
      expect(run.modelUsage?.()).toEqual({ ...completed('model-a').usage, totalTokens: 120 })
      expect(fixture.offeredUpdates).toEqual([completed('model-a')])
      expect(fixture.subscriptions).toEqual([true])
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
    expect(fixture.subscriptions).toEqual([true])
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
    expect(fixture.subscriptions).toEqual([true, true])
    expect(frames.flatMap(frame => frame.usage === undefined ? [] : [frame.usage])).toEqual([{
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 7 },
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
      expect(run.modelUsage?.()).toBeUndefined()
    } finally {
      first.close()
    }
    const rebuilt = await runtime.createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    try {
      const run = await rebuilt.send('rebuilt')
      expect(await collect(run.stream())).toEqual([{
        type: 'usage', usage: { inputTokens: 108, outputTokens: 24, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: 132 },
      }])
      expect(run.modelUsage?.()).toEqual({ ...completed('rebuilt-model').usage, totalTokens: 120 })
      expect(fixture.offeredUpdates).toEqual([completed('cancelled-model'), completed('rebuilt-model')])
      expect(fixture.subscriptions).toEqual([true, true])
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
    expect(fixture.subscriptions).toEqual([true, true])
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

  it.skipIf(!hasDshMetrics())('原版 DSH 按末次调用计算上下文和压缩，回合详情保留全部调用的总数', async () => {
    const first = { inputTokens: 15_000, outputTokens: 300, cacheReadTokens: 13_000, cacheWriteTokens: 0, reasoningTokens: 160 }
    const last = { inputTokens: 8_000, outputTokens: 80, cacheReadTokens: 6_000, cacheWriteTokens: 0, reasoningTokens: 30 }
    const sum = { inputTokens: 23_000, outputTokens: 380, cacheReadTokens: 19_000, cacheWriteTokens: 0, reasoningTokens: 190 }
    const { shim } = await open([[
      delta({ type: 'model-call-completed', modelCallId: 'first', usage: first }),
      delta({ type: 'model-call-completed', modelCallId: 'last', usage: last }),
      answer, delta({ type: 'turn-ended', usage: sum }),
    ]], { waitUsage: { ...sum, totalTokens: 23_380 } })
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, tool.function, { tokenMeter: true })
    try {
      const { meter } = host
      if (!meter) throw new Error('DSH metrics are unavailable')
      const { agent } = await host.start(brandString<Branded<'SessionId'>>('last-model-usage'), 'offline')
      await withAbortSignal(AbortSignal.timeout(10_000), () => agent.whenIdle())
      const events = agent.session.snapshotEvents()
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      expect(meter.contextPressure(agent.session)).toMatchObject({ contextWindow: 200_000, pressureTokens: 8_000 })
      expect(meter.measure(agent.session)).toMatchObject({ baseline: { kind: 'usage', tokens: 8_080 } })
      expect(meter.tokenUsage(agent.session)).toStrictEqual({
        uncachedInputTokens: 2_000, cacheReadTokens: 6_000, cacheWriteTokens: 0, outputTokens: 80,
      })
      const turn = meter.deriveTurnTokenUsage(events.slice(events.findIndex(event => event.type === 'turn/start')))
      expect(turn).toMatchObject({ totalTokens: 23_380, outputTokens: 80, reasoningTokens: 30 })
    } finally {
      await host.close()
    }
  })

  it.each(['direct', 'prepared'] as const)('多次调用只用末次分项和完整总数，重复事件不会替换末次样本（%s）', async mode => {
    const earlier = completed('call-first')
    const latest = { ...completed('call-last'), usage: {
      inputTokens: 160, outputTokens: 12, cacheReadTokens: 90, cacheWriteTokens: 0, reasoningTokens: 3,
    } }
    const sum = { inputTokens: 260, outputTokens: 32, cacheReadTokens: 150, cacheWriteTokens: 0, reasoningTokens: 10 }
    const { shim } = await open([[
      delta(earlier), delta(latest), delta(earlier), answer, delta({ type: 'turn-ended', usage: sum }),
      { kind: 'message', message: { type: 'usage', agent_id: 'sdk-agent', run_id: 'sdk-run', usage: { ...sum, totalTokens: 292 } } },
    ]], { waitUsage: { ...sum, totalTokens: 292 } })
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const request = {
      provider: 'cursor', model: 'default',
      messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } })],
    }
    const chunks = await collect(mode === 'direct'
      ? adapter.stream(request)
      : (await adapter.prepareCall('cursor', 'default')).stream(request))
    expect(chunks.filter(chunk => chunk.type === 'usage')).toStrictEqual([{
      type: 'usage', usage: {
        inputTokens: 70, cacheReadTokens: 90, outputTokens: 12, reasoningTokens: 3, totalTokens: 292,
      },
    }])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('工具回交时消费窗口样本，后续响应不沿用，回环 SSE 不附带宿主字段', async () => {
    const script: SdkAction[] = [
      delta(completed('first')), delta(completed('second')), { kind: 'tools', rpcIds: [1] },
      delta(completed('second')), delta(completed('third')), answer,
    ]
    const { shim } = await open([script, script])
    const user = { role: 'user', content: 'read data' }
    const initial = await chat(shim, [user], 'http-client')
    expect(initial.flatMap(frame => frame.usage ?? [])).toStrictEqual([{
      prompt_tokens: 200, completion_tokens: 40, total_tokens: 240,
      prompt_tokens_details: { cached_tokens: 120 }, completion_tokens_details: { reasoning_tokens: 14 },
    }])
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const request = { provider: 'cursor', model: 'default', tools: [tool.function] }
    const input = createMessage({ role: 'user', content: [{ type: 'text', text: 'read via adapter' }], source: { kind: 'user' } })
    const first = await collect(adapter.stream({ ...request, messages: [input] }))
    expect(first.filter(chunk => chunk.type === 'usage')).toStrictEqual([{
      type: 'usage', usage: { inputTokens: 40, cacheReadTokens: 60, outputTokens: 20, reasoningTokens: 7, totalTokens: 240 },
    }])
    const [call] = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    if (call === undefined) throw new Error('missing tool call')
    const assistant = createMessage({
      role: 'assistant', content: [call], source: { kind: 'model', provider: 'cursor', model: 'default' },
    })
    const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'ok' }], isError: false })
    const second = await collect(adapter.stream({ ...request, messages: [input, assistant, result] }))
    expect(second.filter(chunk => chunk.type === 'usage')).toStrictEqual([{
      type: 'usage', usage: { inputTokens: 40, cacheReadTokens: 60, outputTokens: 20, reasoningTokens: 7, totalTokens: 120 },
    }])
  })

  it.each([undefined, 0])('末次调用无缓存且推理量为 %s 时，不带入前次明细', async reasoningTokens => {
    const last = {
      inputTokens: 8, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
      ...reasoningTokens === undefined ? {} : { reasoningTokens },
    }
    const { shim } = await open([[
      delta(completed('first')), delta({ type: 'model-call-completed', modelCallId: 'last', usage: last }), answer,
      delta({ type: 'turn-ended', usage: { ...last, inputTokens: 108, outputTokens: 23, cacheReadTokens: 60, reasoningTokens: 7 } }),
    ]])
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const chunks = await collect(adapter.stream({
      provider: 'cursor', model: 'default',
      messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } })],
    }))
    expect(chunks.filter(chunk => chunk.type === 'usage')).toStrictEqual([{
      type: 'usage', usage: { inputTokens: 8, outputTokens: 3, totalTokens: 131, ...reasoningTokens === undefined ? {} : { reasoningTokens } },
    }])
  })

  it('只有汇总、只收到一次调用或逐次明细对不上汇总时保留原分项', async () => {
    for (const updates of [[], [delta(completed('a'))], [delta(completed('a')), delta(completed('b'))]]) {
      const { shim } = await open([[...updates, usage(260, 42), answer]])
      const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
      const chunks = await collect(adapter.stream({
        provider: 'cursor', model: 'default',
        messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } })],
      }))
      const reported = chunks.filter(chunk => chunk.type === 'usage')
      // 缓存读取仍沿用累计快照中的最大已知值，包括普通流迟到的较小快照。
      const cacheReadTokens = updates.length === 2 ? 120 : 60
      expect(reported).toMatchObject([{
        usage: { inputTokens: 260 - cacheReadTokens, cacheReadTokens, outputTokens: 42, totalTokens: 302 },
      }])
      expect(reported[0]?.usage).not.toHaveProperty('contextUsage')
    }
  })

  it('DSH LlmRuntime 收到含推理明细的单份用量，不暴露 SDK 标识', async () => {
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
        type: 'usage', usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 60, totalTokens: 120, reasoningTokens: 7 },
      }])
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(fixture.subscriptions).toEqual([true])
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
