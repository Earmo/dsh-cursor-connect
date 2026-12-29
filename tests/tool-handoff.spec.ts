import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { request as httpRequest, ServerResponse, type ClientRequest } from 'node:http'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { SDKCustomTool, SendOptions } from '@cursor/sdk'
import { AttachmentId, ImageVariantId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { createMessage, createToolResultMessage, ToolCallId, type GenerateOptions, type ToolCallBlock } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withAbortSignal } from '../src/abortable.ts'
import { createCursorAdapter } from '../src/adapter.ts'
import type { CursorChatRuntime, CursorLocalAgent, CursorPrompt, CursorRunHandle, CursorUsage } from '../src/chat-runtime.ts'
import { attachmentStoreFrom } from '../src/index.ts'
import { createMcpBridge, DEFAULT_PENDING_CALL_TIMEOUT_MS, LOCAL_TOOL_TIMEOUT_MS, SDK_MCP_TOOL_TIMEOUT_MS, type TimeoutClock } from '../src/mcp-bridge.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { DEFAULT_IDLE_RELEASE_MS } from '../src/session-pool.ts'
import { DEFAULT_CANCEL_DEADLINE_MS } from '../src/shim.ts'
import { createCursorShim, type CursorShim } from '../src/shim.ts'
import type { TranscriptMessage } from '../src/transcript.ts'
import { hasDshMetrics, openDshStopHost } from './dsh-stop-host-fixture.ts'
import { sendLoopback } from './loopback-request.ts'
import { createSdkCallFixture, type SdkAction } from './sdk-call-correlation-fixture.ts'

const readTool = {
  type: 'function',
  function: {
    name: 'read',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
}

function idleRuntime(): CursorChatRuntime {
  return {
    async listCatalog() { return [] },
    async createLocalAgent(): Promise<CursorLocalAgent> {
      const agent: CursorLocalAgent = {
        async send(): Promise<CursorRunHandle> {
          return {
            async *stream() {},
            async cancel() {},
            async wait() { return { status: 'finished' } },
          }
        },
        close() {},
      }
      return agent
    },
  }
}

describe('工具回交', () => {
  const opened: CursorShim[] = []

  afterEach(async () => {
    const closing = opened.splice(0)
    await Promise.all(closing.map(shim => shim.close()))
  })

  it('MCP 只接受 127.0.0.1 上的路径令牌', async () => {
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: idleRuntime(),
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const endpoint = new URL(shim.mcpUrl)
    expect(endpoint.hostname).toBe('127.0.0.1')
    expect(endpoint.port).not.toBe('')
    expect(endpoint.pathname.length).toBeGreaterThan(1)

    const wrong = await sendLoopback(Number(endpoint.port), {
      method: 'POST',
      path: '/not-the-token',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(wrong.status).toBe(401)

    const badHost = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: Number(endpoint.port),
        path: endpoint.pathname,
        method: 'POST',
        setHost: false,
        headers: {
          host: `localhost:${endpoint.port}`,
          'content-type': 'application/json',
        },
      }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      req.on('error', reject)
      req.end('{}')
    })
    expect(badHost).toBe(403)

    const listed = await sendLoopback(Number(endpoint.port), {
      method: 'POST',
      path: endpoint.pathname,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'seam', version: '0' } },
      }),
    })
    expect(listed.status).toBe(200)
    const body = JSON.parse(listed.body) as { result?: { serverInfo?: { name?: string } } }
    expect(body.result?.serverInfo?.name).toBe('dsh-cursor-connect')

    const echoed = await sendLoopback(Number(endpoint.port), {
      method: 'POST',
      path: endpoint.pathname,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: 'not-a-real-protocol' },
      }),
    })
    const echoedBody = JSON.parse(echoed.body) as { result?: { protocolVersion?: string } }
    expect(echoedBody.result?.protocolVersion).toBe('2025-03-26')
    expect(echoed.body).not.toContain('not-a-real-protocol')

    const wrongMethod = await sendLoopback(Number(endpoint.port), {
      method: 'GET',
      path: endpoint.pathname,
    })
    expect(wrongMethod.status).toBe(405)
  })

  it('调用清单外的工具时立刻返回错误，不把这一轮交回 DSH', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'missing', arguments: {} }],
      text: 'no such tool',
    }])
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'try' }],
    })
    expect(textOf(frames(response.body))).toBe('no such tool')
    expect(finishReason(frames(response.body).filter(isRecord))).toBe('stop')
    expect(recorded.created).toBe(1)
    expect(recorded.closed).toBe(0)
  })

  it.each([
    { summary: '未上报', changes: undefined },
    { summary: '重复上报', changes: {} },
    { summary: '补报已计入的缓存', changes: { cacheReadTokens: 75 } },
  ])('工具回交响应带上已知用量，结束汇总$summary时不重复报告', async ({ changes }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const usage: CursorUsage = {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 5, totalTokens: 120,
    }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
      usage: [usage],
      ...changes === undefined ? {} : { waitUsage: { ...usage, ...changes } },
      text: 'saw notes',
    }])
    opened.push(shim)

    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const toolFrames = frames(first.body).filter(isRecord)
    const call = toolCall(toolFrames)
    expect(call.function.name).toBe('read')
    expect(call.function.arguments).toBe('{"path":"notes.txt"}')
    expect(finishReason(toolFrames)).toBe('tool_calls')
    expect(toolFrames.at(-1)?.usage).toEqual({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 60 },
    })
    expect(recorded.listed).toEqual(['dsh__read'])
    expect(recorded.created).toBe(1)
    expect(recorded.closed).toBe(0)

    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: call.id, type: 'function', function: { name: 'read', arguments: call.function.arguments } }],
        },
        { role: 'tool', tool_call_id: call.id, name: 'read', content: 'hello notes' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('saw notes')
    const continuedFrames = frames(second.body).filter(isRecord)
    expect(finishReason(continuedFrames)).toBe('stop')
    expect(usageValues(continuedFrames)).toEqual([])
    expect(recorded.created).toBe(1)
    expect(recorded.closed).toBe(0)
    expect(recorded.prompts).toHaveLength(1)
  })

  it.each([
    { failure: '流抛错', fromWait: false, hasNewUsage: true, finish: '502 cursor upstream error' },
    { failure: '运行返回错误', fromWait: true, hasNewUsage: true, finish: '429 quota exceeded' },
    { failure: '运行返回错误且用量不变', fromWait: true, hasNewUsage: false, finish: '429 quota exceeded' },
  ])('续答写出部分正文后$failure，只报告尚未计量的用量', async ({ fromWait, hasNewUsage, finish }) => {
    const initial: CursorUsage = {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 5, totalTokens: 120,
    }
    const updated: CursorUsage = {
      inputTokens: 108, outputTokens: 24, cacheReadTokens: 63, cacheWriteTokens: 5, totalTokens: 132,
    }
    const continued = hasNewUsage ? updated : initial
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const upstreamMessage = 'example upstream failure'
    const shim = await openShim(recorded, [{
      toolBatches: [
        { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], usage: [initial] },
        { usage: fromWait ? [initial, initial] : [continued, continued] },
      ],
      text: 'partial answer',
      ...fromWait
        ? { waitError: { status: 429, message: upstreamMessage }, waitUsage: continued }
        : { streamErrorAfterText: upstreamMessage },
    }])
    opened.push(shim)

    const messages: TranscriptMessage[] = [{ role: 'user', content: 'read notes' }]
    const body = { stream: true, model: 'default', tools: [readTool], messages }
    const first = await chat(shim, body)
    const firstFrames = frames(first.body).filter(isRecord)
    expect(finishReason(firstFrames)).toBe('tool_calls')
    expect(usageValues(firstFrames)).toEqual([{
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 60 },
    }])
    const call = toolCall(firstFrames)
    messages.push(
      { role: 'assistant', tool_calls: [{ ...call, type: 'function' }] },
      { role: 'tool', tool_call_id: call.id, content: 'notes body' },
    )

    const second = await chat(shim, body)
    const secondFrames = frames(second.body)
    expect(second.status).toBe(200)
    expect(second.headers['content-type']).toBe('text/event-stream')
    expect(textOf(secondFrames)).toBe('partial answer')
    expect(second.body).not.toContain(upstreamMessage)
    expect(secondFrames.at(-1)).toBe('[DONE]')
    const expectedUsage = {
      prompt_tokens: 8, completion_tokens: 4, total_tokens: 12,
      prompt_tokens_details: { cached_tokens: 3 },
    }
    expect(secondFrames.at(-2)).toMatchObject({
      choices: [{ finish_reason: finish }],
      ...hasNewUsage ? { usage: expectedUsage } : {},
    })
    expect(usageValues(secondFrames)).toEqual(hasNewUsage ? [expectedUsage] : [])
  })

  it.skipIf(!hasDshMetrics())('工具等待期间不伪造用量，随后用真实样本更新 DSH 速度和上下文', async () => {
    const usage = { inputTokens: 40_000, outputTokens: 120, cacheReadTokens: 10_000, cacheWriteTokens: 0, totalTokens: 40_120 }
    const ids = { agent_id: 'offline-agent', run_id: 'offline-run' }
    const assistant = (text: string): SdkAction => ({
      kind: 'message', message: { type: 'assistant', ...ids, message: { role: 'assistant', content: [{ type: 'text', text }] } },
    })
    const fixture = createSdkCallFixture([[
      assistant('reading'), { kind: 'tools', rpcIds: [1] }, assistant('done'),
      { kind: 'message', message: { type: 'usage', ...ids, usage } },
    ]], { waitUsage: usage })
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      contextTokens: () => 200_000,
      runtime: createCursorSdkRuntime(fixture.load),
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, readTool.function, { tokenMeter: true })
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++)
    try {
      const { meter } = host
      if (meter === undefined) throw new Error('DSH metrics are unavailable')
      const deadline = AbortSignal.timeout(10_000)
      const pending = await withAbortSignal(deadline, () => host.start(brandString<Branded<'SessionId'>>('waiting-usage'), 'read notes'))
      const { session } = pending.agent
      await withAbortSignal(deadline, () => pending.requested)
      expect(meter.sessionStats(session)).toMatchObject({ decodeTokens: 0, decodeMs: 0 })
      expect(meter.contextPressure(session)).toEqual({ contextWindow: 200_000 })

      pending.approve()
      await withAbortSignal(deadline, () => pending.agent.whenIdle())
      const stats = meter.sessionStats(session)
      expect(stats).toMatchObject({ decodeTokens: 120 })
      expect(stats).toHaveProperty('decodeMs', expect.any(Number))
      if (typeof stats !== 'object' || stats === null || !('decodeMs' in stats)) throw new Error('missing decode time')
      expect(stats.decodeMs).toBeGreaterThan(0)
      expect(meter.contextPressure(session)).toMatchObject({ contextWindow: 200_000, pressureTokens: 40_000 })
      expect(meter.tokenUsage(session)).toStrictEqual({
        uncachedInputTokens: 30_000, outputTokens: 120, cacheReadTokens: 10_000, cacheWriteTokens: 0,
      })
      expect(fixture.sendCount).toBe(1)
    } finally {
      clock.mockRestore()
      await host.close()
    }
  })

  it.each([
    { hasText: false, detail: 'context_length_exceeded' },
    { hasText: true, detail: 'context_window_exceeded' },
    { hasText: false, detail: 'input exceeds the model context window' },
    { hasText: true, detail: 'maximum context window exceeded' },
  ])('Cursor 明确拒绝超长上下文时保留错误和真实计量（$detail）', async ({ hasText, detail }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      text: hasText ? '部分内容' : '',
      waitError: { status: 400, message: `${detail}: private fixture detail` },
      waitUsage: { inputTokens: 30, outputTokens: 2, totalTokens: 32, cacheReadTokens: 20, cacheWriteTokens: 0 },
    }])
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const chunks = await collectStream(adapter.stream({
      provider: 'cursor', model: 'default', messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
    }))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } })
    expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual([{
      type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 2, totalTokens: 32 },
    }])
    expect(JSON.stringify(chunks)).not.toContain('private fixture detail')
  })

  it('实际适配器转发错误续答的新增用量并保留失败状态', async () => {
    const initial: CursorUsage = {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120,
    }
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
      usage: [initial],
      text: 'partial answer',
      waitUsage: { ...initial, inputTokens: 108, outputTokens: 24, totalTokens: 132 },
      waitError: { status: 429, message: 'example upstream failure' },
    }])
    opened.push(shim)
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const request = { provider: 'cursor', model: 'default', tools: [readTool.function] }
    const prepared = await adapter.prepareCall(request.provider, request.model)
    const user = createMessage({
      role: 'user',
      content: [{ type: 'text', text: 'read notes' }],
      source: { kind: 'user' },
    })
    const first = await collectStream(prepared.stream({ ...request, messages: [user] }))
    expect(first.filter(chunk => chunk.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
    ])
    expect(first.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    const [call] = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    if (call === undefined) throw new Error('missing tool call')
    const assistant = createMessage({
      role: 'assistant',
      content: [call],
      source: { kind: 'model', provider: 'cursor', model: 'default' },
    })
    const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'notes body' }], isError: false })

    const second = await collectStream(prepared.stream({ ...request, messages: [user, assistant, result] }))
    expect(second.filter(chunk => chunk.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } },
    ])
    expect(second.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'QUOTA', message: expect.stringContaining('429 quota exceeded') } },
    })
  })

  it.skipIf(!hasDshMetrics()).each([
    {
      detail: '推理明细', correction: { reasoningTokens: 7 },
      finalCounts: { outputTokens: 24, totalTokens: 124 },
      nextUsage: { inputTokens: 0, outputTokens: 4, totalTokens: 4, reasoningTokens: 0 },
    },
    {
      detail: '缓存读取', correction: { cacheReadTokens: 75 },
      finalCounts: { outputTokens: 20, totalTokens: 120 },
      nextUsage: undefined,
    },
  ])('DSH 宿主计量复现工具回交后迟到的$detail未补记', async ({ correction, finalCounts, nextUsage }) => {
    const initial: CursorUsage = {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0, totalTokens: 120,
    }
    const revised = { ...initial, ...correction }
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      toolBatches: [
        { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], usage: [initial] },
        { usage: [revised, revised] },
      ],
      text: 'notes read',
      waitUsage: { ...revised, ...finalCounts },
    }], { timeoutClock: manualClock() })
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, readTool.function, { tokenMeter: true })
    try {
      const { meter } = host
      if (meter === undefined) throw new Error('DSH token meter is unavailable')
      const deadline = AbortSignal.timeout(10_000)
      const id = brandString<Branded<'SessionId'>>('late-usage')
      const pending = await withAbortSignal(deadline, () => host.start(id, 'read notes'))
      const { session } = pending.agent
      // 审批请求只会在首段 SSE 已结束、助手用量入账后发出。
      await withAbortSignal(deadline, () => pending.requested)
      expect(meter.tokenUsage(session)).toStrictEqual({
        uncachedInputTokens: 40, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0,
      })

      pending.approve()
      await withAbortSignal(deadline, () => pending.agent.whenIdle())
      expect(recorded.prompts).toHaveLength(1)
      const events = session.snapshotEvents()
      const replies = events.filter(event => event.type === 'assistant/message')
      expect(replies).toHaveLength(2)
      expect(replies[0]?.data).toHaveProperty('usage', {
        inputTokens: 40, outputTokens: 20, cacheReadTokens: 60, totalTokens: 120,
      })
      if (nextUsage === undefined) {
        expect(replies[1]?.data).not.toHaveProperty('usage')
        expect(meter.contextPressure(session)).toMatchObject({ contextWindow: 200_000, pressureTokens: 100 })
      } else {
        expect(replies[1]?.data).toHaveProperty('usage', nextUsage)
      }
      // 工单 18 跟踪修订原调用的宿主接口。当前重复快照不会增加计量。
      expect(meter.tokenUsage(session)).toStrictEqual({
        uncachedInputTokens: 40, outputTokens: finalCounts.outputTokens, cacheReadTokens: 60, cacheWriteTokens: 0,
      })
      const turnStart = events.findIndex(event => event.type === 'turn/start')
      const turnEnd = events.findIndex(event => event.type === 'turn/end')
      expect(turnStart).toBeGreaterThanOrEqual(0)
      expect(turnEnd).toBeGreaterThan(turnStart)
      const turnUsage = meter.deriveTurnTokenUsage(events.slice(turnStart, turnEnd + 1))
      if (nextUsage === undefined) {
        // 宿主只在每次请求都有样本时提供精确的整轮明细。
        expect(turnUsage).toBeUndefined()
      } else {
        expect(turnUsage).toMatchObject({ uncachedInputTokens: 40, ...finalCounts })
        expect(turnUsage).not.toHaveProperty('reasoningTokens')
        expect(turnUsage).not.toHaveProperty('cacheReadTokens')
      }
    } finally {
      await host.close()
    }
  })

  it('多次工具回交与最后的汇总用量只报告累计快照的增量', async () => {
    const initial: CursorUsage = {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 5, totalTokens: 120,
      reasoningTokens: 7,
    }
    const continued: CursorUsage = {
      inputTokens: 105, outputTokens: 28, cacheReadTokens: 75, cacheWriteTokens: 7, totalTokens: 133,
      reasoningTokens: 9,
    }
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      toolBatches: [
        { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], usage: [initial] },
        { calls: [{ name: 'read', arguments: { path: 'b.txt' } }], usage: [initial, continued, continued, initial] },
      ],
      text: 'read both files',
      waitUsage: { inputTokens: 120, outputTokens: 35, cacheReadTokens: 75, cacheWriteTokens: 8, totalTokens: 155 },
    }])
    opened.push(shim)

    const messages: TranscriptMessage[] = [{ role: 'user', content: 'read a and b' }]
    const body = { stream: true, model: 'default', tools: [readTool], messages }
    for (const expected of [
      {
        prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 7 },
      },
      {
        prompt_tokens: 5, completion_tokens: 8, total_tokens: 13,
        prompt_tokens_details: { cached_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 2 },
      },
    ]) {
      const response = await chat(shim, body)
      const chunks = frames(response.body).filter(isRecord)
      expect(finishReason(chunks)).toBe('tool_calls')
      expect(usageValues(chunks)).toEqual([expected])
      const call = toolCall(chunks)
      messages.push(
        { role: 'assistant', tool_calls: [{ ...call, type: 'function' }] },
        { role: 'tool', tool_call_id: call.id, content: 'file body' },
      )
    }

    const final = await chat(shim, body)
    const chunks = frames(final.body).filter(isRecord)
    expect(textOf(chunks)).toBe('read both files')
    expect(finishReason(chunks)).toBe('stop')
    expect(usageValues(chunks)).toEqual([{
      prompt_tokens: 15, completion_tokens: 7, total_tokens: 22,
      prompt_tokens_details: { cached_tokens: 10 },
    }])
    expect(recorded.created).toBe(1)
    expect(recorded.prompts).toHaveLength(1)
  })

  it.each([
    {
      scenario: '重报旧快照后缺失', firstReasoning: 7, finalReasoning: undefined, finalOutput: 24,
      expected: { completion_tokens: 4, total_tokens: 12 },
    },
    {
      scenario: '新增输出明确没有推理', firstReasoning: 7, finalReasoning: 7, finalOutput: 24,
      expected: { completion_tokens: 4, total_tokens: 12, completion_tokens_details: { reasoning_tokens: 0 } },
    },
    {
      scenario: '推理明细在输出已报告后到达', firstReasoning: undefined, finalReasoning: 7, finalOutput: 20,
      expected: { completion_tokens: 0, total_tokens: 8 },
    },
    {
      scenario: '前段迟到的零且本段没有新增输出', firstReasoning: undefined, previousOutputReasoning: 0, finalReasoning: undefined, finalOutput: 20,
      expected: { completion_tokens: 0, total_tokens: 8 },
    },
    {
      scenario: '同一续答补齐前段基线', firstReasoning: undefined, previousOutputReasoning: 7, finalReasoning: 9, finalOutput: 24,
      expected: { completion_tokens: 4, total_tokens: 12, completion_tokens_details: { reasoning_tokens: 2 } },
    },
    {
      scenario: '续答只收到前段的修订', firstReasoning: 7, previousOutputReasoning: 8, finalReasoning: undefined, finalOutput: 24,
      expected: { completion_tokens: 4, total_tokens: 12 },
    },
  ])('正常续答的推理计数保持真实归属（$scenario）', async ({
    firstReasoning, previousOutputReasoning, finalReasoning, finalOutput, expected,
  }) => {
    const initial: CursorUsage = {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120,
      ...firstReasoning === undefined ? {} : { reasoningTokens: firstReasoning },
    }
    const priorOutput = previousOutputReasoning === undefined
      ? initial
      : { ...initial, reasoningTokens: previousOutputReasoning }
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      toolBatches: [
        { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], usage: [initial] },
        { usage: [priorOutput] },
      ],
      text: 'notes read',
      waitUsage: {
        inputTokens: 108, outputTokens: finalOutput, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 108 + finalOutput,
        ...finalReasoning === undefined ? {} : { reasoningTokens: finalReasoning },
      },
    }])
    opened.push(shim)

    const user = { role: 'user', content: 'read notes' }
    const body = { stream: true, model: 'default', tools: [readTool] }
    const firstResponse = await chat(shim, { ...body, messages: [user] })
    const first = frames(firstResponse.body).filter(isRecord)
    expect(finishReason(first)).toBe('tool_calls')
    const call = toolCall(first)
    const secondResponse = await chat(shim, {
      ...body,
      messages: [
        user,
        { role: 'assistant', tool_calls: [{ ...call, type: 'function' }] },
        { role: 'tool', tool_call_id: call.id, content: 'notes body' },
      ],
    })
    const second = frames(secondResponse.body).filter(isRecord)
    expect(finishReason(second)).toBe('stop')
    expect(usageValues(second)).toStrictEqual([{
      prompt_tokens: 8, prompt_tokens_details: { cached_tokens: 0 }, ...expected,
    }])
    expect(recorded.created).toBe(1)
  })

  it.each([
    { body: '无正文', textBeforeTools: undefined },
    { body: '仅换行', textBeforeTools: '\n' },
    { body: '混合空白', textBeforeTools: ' \t\r\n' },
    { body: '非空正文保留两端空白', textBeforeTools: '  read previews\n' },
  ])('适配器交回工具图文（$body）后，原运行按调用编号收到本批结果并续答', async ({ textBeforeTools }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], toolResults: [] }
    const shim = await openShim(recorded, [{
      calls: ['front.png', 'back.png', 'notes.txt'].map(path => ({ name: 'read', arguments: { path } })),
      ...textBeforeTools === undefined ? {} : { textBeforeTools },
      echo: true,
    }], { supportsImages: true, toolBatchWindowMs: 100 })
    opened.push(shim)
    const store = toolImageStore(new Map([['img-old', 9], ['img-front', 8], ['img-back', 7]]))
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000, supportsImages: true }],
      resolveAttachments: () => store,
    })
    const request = {
      provider: 'cursor',
      model: 'default',
      sessionId: brandString<Branded<'SessionId'>>('preview-session'),
      tools: [readTool.function],
    }
    const user = (text: string) => createMessage({
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    const assistant = (calls: ToolCallBlock[], text = '') => createMessage({
      role: 'assistant',
      content: [...text === '' ? [] : [{ type: 'text' as const, text }], ...calls],
      source: { kind: 'model', provider: 'cursor', model: 'default' },
    })
    const result = (callId: ToolCallId, text: string, imageId?: string) => createMessage({
      role: 'tool',
      toolCallId: callId,
      content: [
        { type: 'text', text },
        ...imageId === undefined ? [] : [{
          type: 'image' as const,
          attachment: { attachmentId: AttachmentId(imageId), mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 },
        }],
      ],
      source: { kind: 'tool', callId },
    })
    const oldId = ToolCallId('call-old')
    const history = [
      user('show the old preview'),
      assistant([{ type: 'tool-call', id: oldId, name: 'read', arguments: '{"path":"old.png"}' }]),
      result(oldId, 'old preview', 'img-old'),
      user('show the new previews and notes'),
    ]
    const first = await collectStream(adapter.stream({ ...request, messages: history }))
    const firstText = first.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
    expect(firstText).toBe(textBeforeTools ?? '')
    const calls = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    const front = calls.find(call => call.arguments === '{"path":"front.png"}')
    const back = calls.find(call => call.arguments === '{"path":"back.png"}')
    const notes = calls.find(call => call.arguments === '{"path":"notes.txt"}')
    expect(calls).toHaveLength(3)
    if (front === undefined || back === undefined || notes === undefined) throw new Error('missing tool calls')

    const continuation = [
      ...history,
      assistant(calls, firstText),
      result(notes.id, 'plain notes'),
      result(back.id, 'back preview', 'img-back'),
    ]
    await collectStream(adapter.stream({
      ...request,
      sessionId: brandString<Branded<'SessionId'>>('other-session'),
      messages: [...continuation, result(front.id, 'other preview', 'img-old')],
    }))
    expect(recorded.toolResults).toEqual([])

    const second = await collectStream(adapter.stream({
      ...request,
      messages: [
        ...continuation,
        result(front.id, 'front preview', 'img-front'),
      ],
    }))

    const reply = second.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
    expect(recorded.created).toBe(1)
    expect(recorded.cancels).toBe(0)
    expect(recorded.closed).toBe(0)
    expect(recorded.prompts).toHaveLength(1)
    expect(reply.split('|').map(text => text.split('\n')[0])).toEqual(['front preview', 'back preview', 'plain notes'])
    expect(recorded.images).toBeUndefined()
    expect(recorded.toolResults).toHaveLength(3)
    expect(recorded.toolResults).toEqual(expect.arrayContaining([
      {
        arguments: { path: 'front.png' },
        result: {
          content: [
            { type: 'text', text: expect.stringMatching(/^front preview(?:\n|$)/) },
            { type: 'image', data: 'CA==', mimeType: 'image/png' },
          ],
          isError: false,
        },
      },
      {
        arguments: { path: 'back.png' },
        result: {
          content: [
            { type: 'text', text: expect.stringMatching(/^back preview(?:\n|$)/) },
            { type: 'image', data: 'Bw==', mimeType: 'image/png' },
          ],
          isError: false,
        },
      },
      {
        arguments: { path: 'notes.txt' },
        result: { content: [{ type: 'text', text: 'plain notes' }], isError: false },
      },
    ]))
  })

  it('短窗口里的并行调用合成一批', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [
        { name: 'read', arguments: { path: 'a.txt' } },
        { name: 'search', arguments: { q: 'x' } },
      ],
      text: 'both done',
    }])
    opened.push(shim)

    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [
        readTool,
        {
          type: 'function',
          function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
        },
      ],
      messages: [{ role: 'user', content: 'look' }],
    })
    const calls = toolCalls(frames(first.body).filter(isRecord))
    expect(calls.map(call => call.function.name)).toEqual(['read', 'search'])
    expect(calls.map(call => call.function.arguments)).toEqual(['{"path":"a.txt"}', '{"q":"x"}'])
    expect(finishReason(frames(first.body).filter(isRecord))).toBe('tool_calls')
    expect(recorded.created).toBe(1)

    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'look' },
        {
          role: 'assistant',
          tool_calls: calls.map(call => ({
            id: call.id,
            type: 'function',
            function: { name: call.function.name, arguments: call.function.arguments },
          })),
        },
        ...calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: 'ok' })),
      ],
    })
    expect(textOf(frames(second.body))).toBe('both done')
    expect(recorded.created).toBe(1)
  })

  it('另一个会话的普通请求不会取消正在等审批的运行', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { text: 'from-b' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const other = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'just talk' }],
    })
    expect(textOf(frames(other.body))).toBe('from-b')
    expect(recorded.cancels).toBe(0)
    expect(recorded.closed).toBe(0)
    expect(recorded.created).toBe(2)

    const continued = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'alpha' },
      ],
    })
    expect(textOf(frames(continued.body))).toBe('from-a')
    expect(recorded.created).toBe(2)
  })

  it('对不上的结果被忽略，同一调用只结算一次', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      echo: true,
    }])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: 'call-other', content: 'IGNORE' },
        { role: 'tool', tool_call_id: call.id, content: 'FIRST' },
        { role: 'tool', tool_call_id: call.id, content: 'SECOND' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('FIRST')
    expect(recorded.created).toBe(1)
  })

  it('用户中止时取消挂起调用，下一轮用完整对话重建', async () => {
    let release = (): void => {}
    const armed = new Promise<void>(resolve => {
      release = resolve
    })
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
        onStart: () => release(),
        text: 'should-not-continue',
      },
      { text: 'rebuilt' },
    ])
    opened.push(shim)
    const pending = openChat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    await armed
    pending.abort()
    await pending.done
    await waitUntil(() => recorded.closed === 1)
    expect(recorded.cancels).toBeGreaterThan(0)

    const next = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'user', content: 'read a' },
        {
          role: 'assistant',
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }],
        },
        { role: 'tool', name: 'read', tool_call_id: 'call-1', content: 'FILE_BODY' },
        { role: 'user', content: 'thanks' },
      ],
    })
    expect(textOf(frames(next.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    const rebuilt = recorded.prompts[1] ?? ''
    expect(rebuilt).toContain('{"path":"a.txt"}')
    expect(rebuilt).toContain('FILE_BODY')
    expect(rebuilt).toContain('thanks')
  })

  it('直接调用适配器时，SSE 结束后仍响应请求的回合取消信号', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }] },
    ], { timeoutClock: clock })
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const turn = new AbortController()
    const chunks = await collectStream(adapter.stream({
      provider: 'cursor', model: 'default', tools: [readTool.function], signal: turn.signal,
      sessionId: brandString<Branded<'SessionId'>>('direct-stop'),
      messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'read a' }], source: { kind: 'user' } })],
    }))
    expect(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(true)
    expect(recorded.cancels).toBe(0)
    turn.abort()
    expect(recorded.cancels).toBe(1)
    expect(clock.now()).toBe(0)
    expect(await toolListStatus(recorded.urls?.[0])).toBe(404)
  })

  it.skipIf(process.env.DSH_TEST_HOST_ROOT === undefined)('DSH Agent 停止已结束 SSE 的审批回合，另一会话仍可批准并续答', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls: [], toolResults: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], holdCancel: true },
      { calls: [{ name: 'read', arguments: { path: 'b.txt' } }], echo: true },
      { text: 'new turn' },
    ], { timeoutClock: clock })
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, readTool.function)
    try {
      const stopped = await host.start(brandString<Branded<'SessionId'>>('stop-a'), 'read a')
      const callId = await stopped.requested
      const continued = await host.start(brandString<Branded<'SessionId'>>('stop-b'), 'read b')
      await continued.requested
      expect(recorded.created).toBe(2)
      expect(recorded.cancels).toBe(0)
      expect(recorded.toolResults).toEqual([])

      // Agent 已经消费完两段 SSE，正在各自等待 approval/request 的答复。
      stopped.agent.cancel({ kind: 'user' }, { keepInbox: true })
      stopped.agent.cancel({ kind: 'user' }, { keepInbox: true })
      expect(recorded.cancels).toBe(1)
      expect(clock.now()).toBe(0)
      await waitUntil(() => recorded.toolResults?.length === 1)
      expect(recorded.toolResults).toEqual([{
        arguments: { path: 'a.txt' },
        result: { content: [{ type: 'text', text: 'cancelled' }], isError: true },
      }])
      expect(await toolListStatus(recorded.urls?.[0])).toBe(404)
      expect(recorded.closed).toBe(0)
      recorded.releaseCancel?.()
      await waitUntil(() => recorded.closed === 1)

      stopped.approve()
      continued.approve()
      await Promise.all([stopped.agent.whenIdle(), continued.agent.whenIdle()])
      expect(stopped.agent.session.snapshotEvents()).toContainEqual(expect.objectContaining({
        type: 'turn/end', data: expect.objectContaining({ reason: { kind: 'aborted', reason: { kind: 'user' } } }),
      }))
      expect(stopped.agent.session.snapshotEvents()).toContainEqual(expect.objectContaining({
        type: 'approval/decided', data: expect.objectContaining({ outcome: 'cancelled' }),
      }))
      const replies = continued.agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
      expect(replies).toHaveLength(2)
      expect(JSON.stringify(replies[1])).toContain('approved stop-b')
      expect(recorded.toolResults?.[1]).toEqual({
        arguments: { path: 'b.txt' }, result: { content: [{ type: 'text', text: 'approved stop-b' }], isError: false },
      })

      const late = await replayApproval(shim, stopped.agent.id, callId)
      expect(finishReason(frames(late.body).filter(isRecord))).toBe('stop')
      expect(recorded.created).toBe(2)
      expect(recorded.cancels).toBe(1)
      expect(recorded.closed).toBe(1)

      stopped.agent.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'new prompt' }], source: { kind: 'user' } }))
      await stopped.agent.whenIdle()
      expect(recorded.created).toBe(3)
      expect(recorded.prompts.at(-1)).toContain('new prompt')
      expect(recorded.prompts.at(-1)).not.toContain('LATE')
    } finally {
      recorded.releaseCancel?.()
      await host.close()
    }
  })

  it.skipIf(process.env.DSH_TEST_HOST_ROOT === undefined).each([
    { timing: '结算前', beforeSettlement: true },
    { timing: '结算后', beforeSettlement: false },
  ])('DSH Agent 在续答请求$timing停止，迟到结果不会重启回合', async ({ beforeSettlement }) => {
    const clock = manualClock()
    const racing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const hold = (): Promise<void> => {
      racing.resolve()
      return release.promise
    }
    let continuing = false
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls: [], toolResults: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      text: 'should not continue',
      ...beforeSettlement ? {} : { afterToolResult: hold },
    }], {
      timeoutClock: clock,
      async apiKey() {
        if (continuing && beforeSettlement) await hold()
        return 'crsr_test_key'
      },
    })
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, readTool.function)
    try {
      const waiting = await host.start(brandString<Branded<'SessionId'>>('stop-race'), 'read a')
      const callId = await waiting.requested
      continuing = true
      waiting.approve()
      await racing.promise
      expect(recorded.toolResults).toHaveLength(beforeSettlement ? 0 : 1)

      waiting.agent.cancel({ kind: 'user' }, { keepInbox: true })
      expect(recorded.cancels).toBe(1)
      expect(clock.now()).toBe(0)
      continuing = false
      release.resolve()
      await waiting.agent.whenIdle()
      await waitUntil(() => recorded.toolResults?.length === 1 && recorded.closed === 1)
      expect(recorded.toolResults?.[0]?.result.isError).toBe(beforeSettlement)
      expect(await toolListStatus(recorded.urls?.[0])).toBe(404)
      expect(JSON.stringify(waiting.agent.session.snapshotEvents())).not.toContain('should not continue')

      await replayApproval(shim, waiting.agent.id, callId)
      expect(recorded.created).toBe(1)
      expect(recorded.cancels).toBe(1)
      expect(recorded.toolResults).toHaveLength(1)
    } finally {
      release.resolve()
      await host.close()
    }
  })

  it.skipIf(process.env.DSH_TEST_HOST_ROOT === undefined).each([
    { condition: '插件超时取消尚未结束', kind: 'cancelling' },
    { condition: '插件超时清理已完成', kind: 'timed-out' },
    { condition: 'MCP 已断连', kind: 'disconnected' },
  ])('$condition时，DSH Agent 停止会阻止恢复', async ({ kind }) => {
    const clock = manualClock()
    const requests: ClientRequest[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls: [], requests }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      holdCancel: kind === 'cancelling',
    }], { timeoutClock: clock })
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const host = await openDshStopHost(adapter, readTool.function)
    try {
      const waiting = await host.start(brandString<Branded<'SessionId'>>('stop-recovery'), 'read a')
      const callId = await waiting.requested
      if (kind === 'disconnected') {
        const request = requests[0]
        if (request === undefined) throw new Error('missing pending MCP request')
        request.destroy()
      } else {
        clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
      }
      if (kind === 'cancelling') {
        expect(recorded.cancels).toBe(1)
        expect(await toolListStatus(recorded.urls?.[0])).toBe(200)
      } else {
        await waitUntil(() => recorded.closed === 1)
      }

      const stoppedAt = clock.now()
      waiting.agent.cancel({ kind: 'user' }, { keepInbox: true })
      expect(await toolListStatus(recorded.urls?.[0])).toBe(404)
      expect(clock.now()).toBe(stoppedAt)
      recorded.releaseCancel?.()
      waiting.approve()
      await waiting.agent.whenIdle()

      await replayApproval(shim, waiting.agent.id, callId)
      expect(recorded.created).toBe(1)
      expect(recorded.cancels).toBe(1)
    } finally {
      recorded.releaseCancel?.()
      await host.close()
    }
  })

  it('MCP 断连的会话只用首份有效图文重建，另一会话仍在原运行中续答', async () => {
    const requests: ClientRequest[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests, toolResults: [] }
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
        usage: [{ inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10 }],
        text: 'should-not-continue',
      },
      { calls: [{ name: 'read', arguments: { path: 'b.txt' } }], echo: true },
      { text: 'rebuilt-a' },
    ], { supportsImages: true })
    opened.push(shim)
    const historyA = [
      { role: 'system', content: 'SYSTEM_A' },
      { role: 'user', content: 'read a' },
    ]
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: historyA,
    }, 'session-a')
    const firstFrames = frames(first.body).filter(isRecord)
    const callA = toolCall(firstFrames)
    expect(finishReason(firstFrames)).toBe('tool_calls')
    expect(usageValues(firstFrames)).toEqual([{
      prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 0 },
    }])
    const mcpA = requests[0]
    if (mcpA === undefined) throw new Error('missing MCP request for session A')
    mcpA.destroy()
    await waitUntil(() => recorded.closed === 1)
    expect(recorded.cancels).toBe(1)

    const assistantA = { role: 'assistant', tool_calls: [{ ...callA, type: 'function' }] }
    const resultA = {
      role: 'tool',
      name: 'read',
      tool_call_id: callA.id,
      is_error: true,
      content: [
        { type: 'text', text: 'FAILED_A' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
      ],
    }
    const lateA = {
      stream: true,
      model: 'default',
      messages: [...historyA, assistantA, resultA],
    }
    const unknown = await chat(shim, {
      ...lateA,
      messages: [...historyA, assistantA, { ...resultA, tool_call_id: 'call-unknown' }],
    }, 'session-a')
    expect(finishReason(frames(unknown.body).filter(isRecord))).toBe('stop')
    expect(textOf(frames(unknown.body))).toBe('')
    expect(recorded.created).toBe(1)

    const userB = { role: 'user', content: 'read b' }
    const other = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [userB],
    }, 'session-b')
    const callB = toolCall(frames(other.body).filter(isRecord))
    expect(usageValues(frames(other.body))).toEqual([])

    const foreign = await chat(shim, lateA, 'session-b')
    expect(textOf(frames(foreign.body))).toBe('')
    expect(recorded.created).toBe(2)

    const next = await chat(shim, {
      ...lateA,
      messages: [
        ...lateA.messages,
        { role: 'tool', tool_call_id: 'call-unknown', content: 'UNRELATED_BODY' },
        {
          ...resultA,
          is_error: false,
          content: [
            { type: 'text', text: 'DUPLICATE_BODY' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,Ag==' } },
          ],
        },
      ],
    }, 'session-a')
    expect(textOf(frames(next.body))).toBe('rebuilt-a')
    expect(usageValues(frames(next.body))).toEqual([])
    expect(recorded.created).toBe(3)
    const rebuilt = recorded.prompts[2] ?? ''
    expect(rebuilt).toContain('SYSTEM_A')
    expect(rebuilt).toContain('read a')
    expect(rebuilt).toContain('{"path":"a.txt"}')
    expect(rebuilt).toContain(`[Tool]\nread ${callA.id} failed\nFAILED_A`)
    expect(rebuilt.match(/\[Tool\]/g)).toHaveLength(1)
    expect(rebuilt).not.toContain('read b')
    expect(rebuilt).not.toContain('UNRELATED_BODY')
    expect(rebuilt).not.toContain('DUPLICATE_BODY')
    expect(recorded.images).toEqual([{ data: 'AQ==', mimeType: 'image/png' }])
    expect(recorded.toolResults).toEqual([])

    const stale = await sendLoopback(Number(new URL(shim.mcpUrl).port), {
      method: 'POST',
      path: mcpA.path,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(stale.status).toBe(404)

    const continued = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        userB,
        { role: 'assistant', tool_calls: [{ ...callB, type: 'function' }] },
        {
          role: 'tool',
          tool_call_id: callB.id,
          content: [
            { type: 'text', text: 'RESULT_B' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,Aw==' } },
          ],
        },
      ],
    }, 'session-b')
    expect(textOf(frames(continued.body))).toBe('RESULT_B')
    expect(recorded.created).toBe(3)
    expect(recorded.cancels).toBe(1)

    const duplicate = await chat(shim, lateA, 'session-a')
    expect(textOf(frames(duplicate.body))).toBe('')
    expect(finishReason(frames(duplicate.body).filter(isRecord))).toBe('stop')
    expect(recorded.created).toBe(3)
    expect(recorded.prompts).toHaveLength(3)
    expect(recorded.toolResults).toEqual([{
      arguments: { path: 'b.txt' },
      result: {
        content: [
          { type: 'text', text: 'RESULT_B' },
          { type: 'image', data: 'Aw==', mimeType: 'image/png' },
        ],
        isError: false,
      },
    }])
  })

  it.each([
    { route: '直接调用', prepare: false, duplicateImageId: 'img-second' },
    { route: '准备调用且重复附件不可读', prepare: true, duplicateImageId: 'img-missing' },
  ])('实际适配器在断连重建时保留首份结果的图片和状态（$route）', async ({ prepare, duplicateImageId }) => {
    const requests: ClientRequest[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'preview.png' } }] },
      { text: 'rebuilt' },
    ], { supportsImages: true })
    opened.push(shim)
    const store = toolImageStore(new Map([['img-first', 1], ['img-second', 2]]))
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000, supportsImages: true }],
      resolveAttachments: () => store,
    })
    const request = { provider: 'cursor', model: 'default', tools: [readTool.function] }
    const user = createMessage({
      role: 'user',
      content: [{ type: 'text', text: 'show the preview' }],
      source: { kind: 'user' },
    })
    const first = await collectStream(adapter.stream({ ...request, messages: [user] }))
    const calls = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    const call = calls[0]
    const mcp = requests[0]
    if (call === undefined || mcp === undefined) throw new Error('missing tool call')
    mcp.destroy()
    await waitUntil(() => recorded.closed === 1)

    const assistant = createMessage({
      role: 'assistant',
      content: [call],
      source: { kind: 'model', provider: 'cursor', model: 'default' },
    })
    const result = (text: string, imageId: string, isError: boolean) => createToolResultMessage({
      callId: call.id,
      content: [
        { type: 'text', text },
        { type: 'image', attachment: { attachmentId: AttachmentId(imageId), mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      ],
      isError,
    })
    const recovery = {
      ...request,
      messages: [user, assistant, result('FIRST_PREVIEW', 'img-first', false), result('LATE_FAILURE', duplicateImageId, true)],
    }
    const continued = await collectStream(prepare
      ? (await adapter.prepareCall(request.provider, request.model)).stream(recovery)
      : adapter.stream(recovery),
    )

    expect(continued.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.images).toEqual([{ data: 'AQ==', mimeType: 'image/png' }])
    const rebuilt = recorded.prompts[1] ?? ''
    expect(rebuilt).toContain(`${call.id}\nFIRST_PREVIEW`)
    expect(rebuilt).not.toContain('LATE_FAILURE')
  })

  it.each([false, true])('带有宿主提醒的图片结果保留工具图和失败状态，断连重建 %s', async disconnect => {
    const requests: ClientRequest[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'example.png' } }], text: 'continued' },
      { text: 'rebuilt' },
    ], { supportsImages: true })
    opened.push(shim)
    const store = toolImageStore(new Map([['input', 1], ['preview', 2]]))
    const adapter = createCursorAdapter({
      shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000, supportsImages: true }],
      resolveAttachments: () => store,
    })
    const request = { provider: 'cursor', model: 'default', tools: [readTool.function] }
    const image = (id: string) => ({
      type: 'image' as const,
      attachment: { attachmentId: AttachmentId(id), mediaType: 'image/png', bytes: 1, width: 1, height: 1 } satisfies ImageAttachmentRef,
    })
    const user = createMessage({ role: 'user', content: [{ type: 'text', text: '对比图片' }, image('input')], source: { kind: 'user' } })
    const first = await collectStream(adapter.stream({ ...request, messages: [user] }))
    const [call] = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    const [mcp] = requests
    if (call === undefined || mcp === undefined) throw new Error('未收到图片工具调用')
    if (disconnect) {
      mcp.destroy()
      await waitUntil(() => recorded.closed === 1)
    }
    const second = await collectStream(adapter.stream({
      ...request,
      messages: [
        user, createMessage({ role: 'assistant', content: [call], source: { kind: 'model', provider: 'cursor', model: 'default' } }),
        createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: '预览失败' }, image('preview')], isError: true }),
        createMessage({ role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '时间提醒' }] }),
      ],
    }))
    expect(second.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(recorded.created).toBe(disconnect ? 2 : 1)
    if (disconnect) {
      expect(recorded.images?.map(item => item.data)).toEqual(['AQ==', 'Ag=='])
      expect(recorded.prompts[1]).toContain(`${call.id} failed\n预览失败`)
      expect(recorded.prompts[1]?.split('时间提醒')).toHaveLength(2)
    } else {
      expect(recorded.lastResult).toEqual({ isError: true, content: [
        { type: 'text', text: expect.stringContaining('预览失败') }, { type: 'image', data: 'Ag==', mimeType: 'image/png' },
        { type: 'text', text: '时间提醒' },
      ] })
    }
  })

  it('并行调用已结算一项后 MCP 断连，其余结果仍可重建', async () => {
    const requests: ClientRequest[] = []
    const toolResults: NonNullable<Recorded['toolResults']> = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests, toolResults }
    const shim = await openShim(recorded, [
      {
        calls: [
          { name: 'read', arguments: { path: 'a1.txt' } },
          { name: 'read', arguments: { path: 'a2.txt' } },
        ],
      },
      { calls: [{ name: 'read', arguments: { path: 'b.txt' } }] },
      { text: 'rebuilt-a' },
    ])
    opened.push(shim)
    const user = { role: 'user', content: 'read both' }
    const initial = { stream: true, model: 'default', tools: [readTool], messages: [user] }
    const first = await chat(shim, initial)
    const calls = toolCalls(frames(first.body).filter(isRecord))
    const settledCall = calls.find(call => call.function.arguments === '{"path":"a1.txt"}')
    const pendingCall = calls.find(call => call.function.arguments === '{"path":"a2.txt"}')
    const pendingRequest = requests[1]
    if (settledCall === undefined || pendingCall === undefined || pendingRequest === undefined) {
      throw new Error('expected two MCP calls')
    }
    const history = [
      user,
      { role: 'assistant', tool_calls: calls.map(call => ({ ...call, type: 'function' })) },
      { role: 'tool', tool_call_id: settledCall.id, content: 'FIRST_RESULT' },
    ]
    const partial = { ...initial, messages: history }
    const receiving = openChat(shim, partial)
    try {
      await waitUntil(() => toolResults.length === 1)
      pendingRequest.destroy()
      await waitUntil(() => recorded.closed === 1)
      expect((await receiving.done).status).toBe(499)
    } finally {
      receiving.abort()
      await receiving.done
    }

    await chat(shim, { ...initial, messages: [{ role: 'user', content: 'read b' }] }, 'session-b')
    const duplicate = await chat(shim, partial)
    expect(textOf(frames(duplicate.body))).toBe('')
    expect(recorded.created).toBe(2)

    const late = await chat(shim, {
      ...partial,
      messages: [...history, { role: 'tool', tool_call_id: pendingCall.id, content: 'SECOND_RESULT' }],
    })
    expect(textOf(frames(late.body))).toBe('rebuilt-a')
    expect(recorded.prompts.at(-1) ?? '').toContain('FIRST_RESULT')
    expect(recorded.prompts.at(-1) ?? '').toContain('SECOND_RESULT')
    expect(recorded.created).toBe(3)
  })

  it('挂起调用超过 60 秒后取消该运行，再用完整对话重建续答', async () => {
    const clock = manualClock()
    const setTimeoutBefore = globalThis.setTimeout
    const clearTimeoutBefore = globalThis.clearTimeout
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
        usage: [{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 5, totalTokens: 120 }],
        text: 'fabricated-after-tool-error',
      },
      {
        text: 'continued',
        waitUsage: { inputTokens: 8, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0, totalTokens: 11 },
      },
    ], { timeoutClock: clock })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const firstFrames = frames(first.body).filter(isRecord)
    expect(finishReason(firstFrames)).toBe('tool_calls')
    expect(textOf(firstFrames)).toBe('')
    expect(usageValues(firstFrames)).toEqual([{
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 },
    }])
    const call = toolCall(firstFrames)

    clock.advance(54_999)
    expect(recorded.cancels).toBe(0)
    clock.advance(1)
    await waitUntil(() => recorded.cancels > 0 && recorded.lastResult?.isError === true)
    expect(recorded.lastResult?.content?.[0]?.text).toBe('cancelled')

    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'APPROVED_BODY' },
      ],
    })
    const secondFrames = frames(second.body).filter(isRecord)
    expect(textOf(secondFrames)).toBe('continued')
    expect(usageValues(secondFrames)).toEqual([{
      prompt_tokens: 8, completion_tokens: 3, total_tokens: 11, prompt_tokens_details: { cached_tokens: 2 },
    }])
    expect(recorded.created).toBe(2)
    const rebuilt = recorded.prompts[1] ?? ''
    expect(rebuilt).toContain('{"path":"a.txt"}')
    expect(rebuilt).toContain('APPROVED_BODY')
    expect(rebuilt).not.toContain('fabricated-after-tool-error')
    expect(globalThis.setTimeout).toBe(setTimeoutBefore)
    expect(globalThis.clearTimeout).toBe(clearTimeoutBefore)
  })

  it('超时的那一轮在其他运行仍挂起时也会重建，且不取消其他运行', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'fabricated-after-tool-error' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' },
      { text: 'rebuilt-a' },
    ], { timeoutClock: clock, pendingTimeoutMs: SDK_MCP_TOOL_TIMEOUT_MS })
    opened.push(shim)
    const searchTool = {
      type: 'function',
      function: {
        name: 'search',
        description: 'Search',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
      },
    }
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const olderCall = toolCall(frames(older.body).filter(isRecord))
    clock.advance(50_000)
    expect(recorded.cancels).toBe(0)

    const younger = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [searchTool],
      messages: [{ role: 'user', content: 'search' }],
    })
    const youngerCall = toolCall(frames(younger.body).filter(isRecord))
    clock.advance(10_001)
    await waitUntil(() => recorded.cancels === 1 && recorded.closed === 1)
    expect(recorded.created).toBe(2)

    const rebuilt = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: olderCall.id, type: 'function', function: olderCall.function }] },
        { role: 'tool', tool_call_id: olderCall.id, content: 'APPROVED_A' },
      ],
    })
    expect(textOf(frames(rebuilt.body))).toBe('rebuilt-a')
    expect(recorded.created).toBe(3)
    expect(recorded.cancels).toBe(1)
    expect(recorded.prompts[2] ?? '').toContain('APPROVED_A')
    expect(recorded.prompts[2] ?? '').not.toContain('fabricated-after-tool-error')

    const continued = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [searchTool],
      messages: [
        { role: 'user', content: 'search' },
        { role: 'assistant', tool_calls: [{ id: youngerCall.id, type: 'function', function: youngerCall.function }] },
        { role: 'tool', tool_call_id: youngerCall.id, content: 'BETA' },
      ],
    })
    expect(textOf(frames(continued.body))).toBe('from-b')
    expect(recorded.created).toBe(3)
    expect(recorded.cancels).toBe(1)
  })

  it('取消完成前不回写，超过 60 秒后的审批结果仍能重建续答', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
        text: 'fabricated-after-tool-error',
        holdCancel: true,
      },
      { text: 'continued' },
    ], { timeoutClock: clock })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancelStarted === true)
    expect(recorded.lastResult).toBeUndefined()
    expect(recorded.closed).toBe(0)
    recorded.releaseCancel?.()
    await waitUntil(() => recorded.lastResult?.isError === true && recorded.closed === 1)
    expect(recorded.lastResult?.content?.[0]?.text).toBe('cancelled')
    clock.advance(SDK_MCP_TOOL_TIMEOUT_MS - DEFAULT_PENDING_CALL_TIMEOUT_MS + 1)
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'APPROVED_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('continued')
    expect(textOf(frames(second.body))).not.toContain('fabricated-after-tool-error')
    expect(recorded.prompts.at(-1) ?? '').toContain('APPROVED_BODY')
  })

  it('取消一直不结束时，到截止时间仍回写取消并关闭 agent', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls: [] }
    let accepted = 0
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
        text: 'fabricated-after-tool-error',
        holdCancel: true,
      },
      { text: 'continued' },
    ], {
      timeoutClock: clock,
      onCallAccepted: () => {
        accepted += 1
        if (accepted > 1) throw new Error('observer')
      },
    })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const acceptedBeforeLateCall = accepted
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancelStarted === true && (recorded.urls?.length ?? 0) > 0)
    const url = recorded.urls?.[0]
    if (url === undefined) throw new Error('missing run url')
    const extra = postTool(new URL(url), 99, 'dsh__read', { path: 'late.txt' }, recorded)
    const extraResult = extra.then(() => 'done', (error: Error) => error.message)
    await waitUntil(() => accepted > acceptedBeforeLateCall)
    expect(recorded.lastResult).toBeUndefined()
    expect(recorded.closed).toBe(0)
    clock.advance(DEFAULT_CANCEL_DEADLINE_MS)
    await waitUntil(() => recorded.closed === 1)
    expect(await extraResult).toBe('cancelled')
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'APPROVED_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('continued')
  })

  it('历史里的超时标记不妨碍结算仍挂着的调用', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-old' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-current' },
      { text: 'should-not-rebuild' },
    ], { timeoutClock: clock })
    opened.push(shim)
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const olderCall = toolCall(frames(older.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels === 1)
    const history = [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: [{ id: olderCall.id, type: 'function', function: olderCall.function }] },
      { role: 'tool', tool_call_id: olderCall.id, content: 'OLD' },
      { role: 'user', content: 'search' },
    ]
    const next = {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: history,
    }
    const younger = await chat(shim, next)
    const youngerCall = toolCall(frames(younger.body).filter(isRecord))
    const continued = await chat(shim, {
      ...next,
      messages: [
        ...history,
        { role: 'assistant', tool_calls: [{ id: youngerCall.id, type: 'function', function: youngerCall.function }] },
        { role: 'tool', tool_call_id: youngerCall.id, content: 'BETA' },
      ],
    })
    expect(textOf(frames(continued.body))).toBe('from-current')
    expect(recorded.created).toBe(2)
  })

  it.each(['超时', 'MCP 断连'])('%s 的恢复编号过期后，别的运行还在时不再重建', async (source) => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' },
      { text: 'rebuilt' },
    ], { timeoutClock: clock, rebuildMarkTtlMs: 1_000 })
    opened.push(shim)
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const olderCall = toolCall(frames(older.body).filter(isRecord))
    if (source === 'MCP 断连') {
      recorded.requests?.[0]?.destroy()
    } else {
      clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    }
    await waitUntil(() => recorded.cancels === 1)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [{ role: 'user', content: 'search' }],
    })
    clock.advance(1_001)
    const ignored = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: olderCall.id, type: 'function', function: olderCall.function }] },
        { role: 'tool', tool_call_id: olderCall.id, content: 'LATE' },
      ],
    })
    expect(textOf(frames(ignored.body))).toBe('')
    expect(finishReason(frames(ignored.body).filter(isRecord))).toBe('stop')
    expect(recorded.created).toBe(2)
  })

  it('超时和 MCP 断连共用恢复容量，超过容量时丢掉最旧的编号', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { calls: [{ name: 'read', arguments: { path: 'b.txt' } }], text: 'from-b' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-c' },
      { text: 'rebuilt' },
    ], { timeoutClock: clock, rebuildMarkLimit: 1 })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const firstCall = toolCall(frames(first.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels === 1)
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read b' }],
    })
    const secondCall = toolCall(frames(second.body).filter(isRecord))
    recorded.requests?.[1]?.destroy()
    await waitUntil(() => recorded.cancels === 2)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [{ role: 'user', content: 'search' }],
    })
    const ignored = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: firstCall.id, type: 'function', function: firstCall.function }] },
        { role: 'tool', tool_call_id: firstCall.id, content: 'OLD' },
      ],
    })
    expect(textOf(frames(ignored.body))).toBe('')
    expect(recorded.created).toBe(3)
    const rebuilt = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'user', content: 'read b' },
        { role: 'assistant', tool_calls: [{ id: secondCall.id, type: 'function', function: secondCall.function }] },
        { role: 'tool', tool_call_id: secondCall.id, content: 'NEW' },
      ],
    })
    expect(textOf(frames(rebuilt.body))).toBe('rebuilt')
    expect(recorded.prompts.at(-1) ?? '').toContain('NEW')
    expect(recorded.created).toBe(4)
  })

  it('恢复成功的去重记录不淘汰另一会话仍待恢复的编号', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests: [] }
    const read = { calls: [{ name: 'read', arguments: { path: 'example.txt' } }] }
    const shim = await openShim(recorded, [
      read,
      { holdCreate: true, text: 'rebuilt-a' },
      read,
      read,
      { text: 'rebuilt-b' },
    ], { timeoutClock: clock, rebuildMarkLimit: 1 })
    opened.push(shim)

    const issueCall = async (id: string) => {
      const user = { role: 'user', content: `read for ${id}` }
      const request = { stream: true, model: 'default', tools: [readTool], messages: [user] }
      const response = await chat(shim, request, id)
      const call = toolCall(frames(response.body).filter(isRecord))
      return {
        ...request,
        messages: [
          user,
          { role: 'assistant', tool_calls: [{ ...call, type: 'function' }] },
          { role: 'tool', tool_call_id: call.id, content: `result for ${id}` },
        ],
      }
    }
    const resultA = await issueCall('session-a')
    recorded.requests?.[0]?.destroy()
    await waitUntil(() => recorded.closed === 1)
    const rebuildingA = chat(shim, resultA, 'session-a')
    let resultB: Awaited<ReturnType<typeof issueCall>>
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      resultB = await issueCall('session-b')
      recorded.requests?.[1]?.destroy()
      await waitUntil(() => recorded.closed === 2)
      clock.advance(1)
    } finally {
      recorded.releaseCreate?.()
      await rebuildingA
    }
    expect(textOf(frames((await rebuildingA).body))).toBe('rebuilt-a')

    await issueCall('session-c')
    const rebuiltB = await chat(shim, resultB, 'session-b')
    expect(textOf(frames(rebuiltB.body))).toBe('rebuilt-b')
    expect(recorded.created).toBe(5)
  })

  it('创建 agent 期间断开后，超时结果仍可重试重建', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    let clientLeft = false
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' },
      { holdCreate: true, text: 'aborted-rebuild' },
      { text: 'retried' },
    ], {
      timeoutClock: clock,
      onClientLeft: () => {
        clientLeft = true
        throw new Error('observer')
      },
    })
    opened.push(shim)
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const olderCall = toolCall(frames(older.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels === 1)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [{ role: 'user', content: 'search' }],
    })
    const retryMessages = [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: [{ id: olderCall.id, type: 'function', function: olderCall.function }] },
      { role: 'tool', tool_call_id: olderCall.id, content: 'APPROVED_BODY' },
    ]
    const pending = openChat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: retryMessages,
    })
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      pending.abort()
      await waitUntil(() => clientLeft === true)
    } finally {
      recorded.releaseCreate?.()
      await pending.done
    }
    const retried = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: retryMessages,
    })
    expect(textOf(frames(retried.body))).toBe('retried')
    expect(recorded.prompts.at(-1) ?? '').toContain('APPROVED_BODY')
    expect(recorded.created).toBe(4)
  })

  it('运行以 cancelled 结束时不提交重建认领，仍可重试', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' },
      { endStatus: 'cancelled', text: 'should-not-stick' },
      { text: 'retried' },
    ], { timeoutClock: clock })
    opened.push(shim)
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const olderCall = toolCall(frames(older.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels === 1)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [{ role: 'user', content: 'search' }],
    })
    const retryMessages = [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: [{ id: olderCall.id, type: 'function', function: olderCall.function }] },
      { role: 'tool', tool_call_id: olderCall.id, content: 'APPROVED_BODY' },
    ]
    await chat(shim, { stream: true, model: 'default', messages: retryMessages })
    const retried = await chat(shim, { stream: true, model: 'default', messages: retryMessages })
    expect(textOf(frames(retried.body))).toBe('retried')
    expect(recorded.prompts.at(-1) ?? '').toContain('APPROVED_BODY')
  })

  it.each(['超时', 'MCP 断连'])('%s 后重建时流失败，别的运行还在也能重试', async (source) => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' },
      { failStream: true, text: 'should-not-appear' },
      { text: 'retried' },
    ], { timeoutClock: clock })
    opened.push(shim)
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const olderCall = toolCall(frames(older.body).filter(isRecord))
    if (source === 'MCP 断连') {
      recorded.requests?.[0]?.destroy()
    } else {
      clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    }
    await waitUntil(() => recorded.cancels === 1)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [{ role: 'user', content: 'search' }],
    })
    const retryMessages = [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: [{ id: olderCall.id, type: 'function', function: olderCall.function }] },
      { role: 'tool', tool_call_id: olderCall.id, content: 'APPROVED_BODY' },
    ]
    const failed = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: retryMessages,
    })
    expect(textOf(frames(failed.body))).toBe('')
    const retried = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: retryMessages,
    })
    expect(textOf(frames(retried.body))).toBe('retried')
    expect(recorded.prompts.at(-1) ?? '').toContain('APPROVED_BODY')
  })

  it('重建进行中，同批其他结果及过期后的重复结果都不会启动第二个 agent', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      {
        calls: [
          { name: 'read', arguments: { path: 'a.txt' } },
          { name: 'read', arguments: { path: 'b.txt' } },
        ],
      },
      { holdCreate: true, text: 'first' },
      { text: 'second' },
    ], { timeoutClock: clock, rebuildMarkTtlMs: 1_000 })
    opened.push(shim)
    const older = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const calls = toolCalls(frames(older.body).filter(isRecord))
    const [olderCall, siblingCall] = calls
    if (olderCall === undefined || siblingCall === undefined) throw new Error('expected two MCP calls')
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels === 1)
    const history = [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: calls.map(call => ({ ...call, type: 'function' })) },
    ]
    const retryMessages = [
      ...history,
      { role: 'tool', tool_call_id: olderCall.id, content: 'APPROVED_BODY' },
    ]
    const pending = openChat(shim, {
      stream: true,
      model: 'default',
      messages: retryMessages,
    })
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      const sibling = await chat(shim, {
        stream: true,
        model: 'default',
        messages: [...history, { role: 'tool', tool_call_id: siblingCall.id, content: 'OTHER_RESULT' }],
      })
      expect(textOf(frames(sibling.body))).toBe('')
      expect(recorded.created).toBe(2)

      clock.advance(1_001)
      const duplicate = await chat(shim, {
        stream: true,
        model: 'default',
        messages: retryMessages,
      })
      expect(textOf(frames(duplicate.body))).toBe('')
      expect(recorded.created).toBe(2)
    } finally {
      recorded.releaseCreate?.()
      await pending.done
    }
  })

  it('客户端不断连时，创建或发送中的卸载也会结束响应', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { holdCreate: true, text: 'late' },
      { holdSend: true, text: 'sent' },
    ], { timeoutClock: clock, cancelDeadlineMs: 1_000 })
    opened.push(shim)
    const creating = openChat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'create' }],
    })
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      const closing = shim.close()
      clock.advance(1_000)
      const created = await creating.done
      await closing
      expect([0, 499]).toContain(created.status)
    } finally {
      recorded.releaseCreate?.()
    }

    const again = await openShim(recorded, [
      { holdSend: true, text: 'sent' },
    ], { timeoutClock: clock, cancelDeadlineMs: 1_000 })
    opened.push(again)
    const sending = openChat(again, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'send' }],
    })
    try {
      await waitUntil(() => recorded.releaseSend !== undefined)
      const closing = again.close()
      recorded.releaseSend?.()
      const sent = await sending.done
      await closing
      expect([0, 499]).toContain(sent.status)
    } finally {
      recorded.releaseSend?.()
    }
  })

  it('工具图片附在尾部用户消息时仍只重建一次，更早的工具图不发送', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'old.txt' } }], text: 'old' },
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { holdCreate: true, text: 'first' },
      { text: 'second' },
    ], { timeoutClock: clock, supportsImages: true })
    opened.push(shim)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'old' }],
    })
    const current = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'now' }],
    })
    const call = toolCall(frames(current.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels >= 1)
    const imageCarrier = {
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
      ],
    }
    const retryMessages = [
      { role: 'user', content: 'old' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call-old', type: 'function', function: { name: 'read', arguments: '{"path":"old.txt"}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'call-old',
        content: [
          { type: 'text', text: 'stale' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,c3RhbGUtaW1hZ2U=' } },
        ],
      },
      { role: 'user', content: 'now' },
      { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
      { role: 'tool', tool_call_id: call.id, content: 'APPROVED_BODY' },
      imageCarrier,
    ]
    const pending = openChat(shim, {
      stream: true,
      model: 'default',
      messages: retryMessages,
    })
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      const createdAtClaim = recorded.created
      const duplicate = await chat(shim, {
        stream: true,
        model: 'default',
        messages: retryMessages,
      })
      expect(textOf(frames(duplicate.body))).toBe('')
      expect(recorded.created).toBe(createdAtClaim)
    } finally {
      recorded.releaseCreate?.()
      await pending.done
    }
    expect(recorded.images).toEqual([{ data: 'aaaa', mimeType: 'image/png' }])
    expect(recorded.prompts.at(-1) ?? '').toContain('APPROVED_BODY')
    expect(recorded.prompts.at(-1) ?? '').not.toContain('c3RhbGUtaW1hZ2U=')
  })

  it('超时后的重建保留工具失败状态，并向支持图片的模型传递工具图片', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'fabricated-after-tool-error' },
      { text: 'continued' },
    ], { timeoutClock: clock, supportsImages: true })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    clock.advance(DEFAULT_PENDING_CALL_TIMEOUT_MS)
    await waitUntil(() => recorded.cancels === 1)
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        {
          role: 'tool',
          tool_call_id: call.id,
          is_error: true,
          content: [
            { type: 'text', text: 'nope' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
          ],
        },
      ],
    })
    expect(textOf(frames(second.body))).toBe('continued')
    const rebuilt = recorded.prompts.at(-1) ?? ''
    expect(rebuilt).toContain('failed')
    expect(rebuilt).toContain('nope')
    expect(recorded.images).toEqual([{ data: 'aaaa', mimeType: 'image/png' }])
  })

  it('两轮运行的工具调用各自留在自己的地址上', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' },
    ])
    opened.push(shim)
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [{ role: 'user', content: 'search' }],
    })
    const firstUrl = recorded.urls?.[0]
    const secondUrl = recorded.urls?.[1]
    if (firstUrl === undefined || secondUrl === undefined) throw new Error('missing run url')
    expect(firstUrl).not.toBe(secondUrl)
    expect(await toolNames(firstUrl)).toEqual(['dsh__read'])
    expect(await toolNames(secondUrl)).toEqual(['dsh__search'])
  })

  it('续答时按这一轮请求更新工具清单', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      listAgain: true,
    }])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      }],
      messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'alpha' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('dsh__search')
    expect(recorded.created).toBe(1)
  })

  it('只回传未知编号时不取消原来的运行，也不把正文写进新 prompt', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      text: 'from-a',
    }])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const ignored = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: 'call-unknown', content: 'UNKNOWN_BODY' },
      ],
    })
    expect(textOf(frames(ignored.body))).toBe('')
    expect(finishReason(frames(ignored.body).filter(isRecord))).toBe('stop')
    expect(recorded.cancels).toBe(0)
    expect(recorded.created).toBe(1)
    expect(recorded.prompts).toHaveLength(1)
    expect(recorded.prompts.join('\n')).not.toContain('UNKNOWN_BODY')

    const continued = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'alpha' },
      ],
    })
    expect(textOf(frames(continued.body))).toBe('from-a')
    expect(recorded.created).toBe(1)
  })

  it('切换认证身份立刻撤销待审批工具，迟到结果不进入新账号的提示词', async () => {
    let key = 'crsr_test_old_key'
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], keys: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'previous' },
      { text: 'new-account' },
    ], { apiKey: () => key })
    opened.push(shim)
    const response = await chat(shim, {
      stream: true, model: 'default', tools: [readTool], messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(response.body).filter(isRecord))
    key = 'crsr_test_new_key'
    shim.invalidateIdentity?.()
    expect(recorded.cancels).toBe(1)
    const ignored = await chat(shim, {
      stream: true, model: 'default', tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'STALE_TOOL_TEXT' },
      ],
    })
    expect(textOf(frames(ignored.body))).toBe('')
    expect(recorded.created).toBe(1)
    const fresh = await chat(shim, { stream: true, model: 'default', messages: [{ role: 'user', content: 'new request' }] })
    expect(textOf(frames(fresh.body))).toBe('new-account')
    expect(recorded.keys).toEqual(['crsr_test_old_key', 'crsr_test_new_key'])
    expect(recorded.prompts.join('\n')).not.toContain('STALE_TOOL_TEXT')
  })

  it('模型或 Key 变了就不再续接原来的运行', async () => {
    let key = 'crsr_test_key'
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], keys: [], models: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { text: 'rebuilt' },
    ], { apiKey: () => key })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const switchedModel = await chat(shim, {
      stream: true,
      model: 'other',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'alpha' },
      ],
    })
    expect(textOf(frames(switchedModel.body))).toBe('rebuilt')
    expect(recorded.models).toEqual(['default', 'other'])
    expect(recorded.created).toBe(2)

    const again = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'a.txt' } }], text: 'from-a' },
      { text: 'rebuilt' },
    ], { apiKey: () => key })
    opened.push(again)
    const parked = await chat(again, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    const parkedCall = toolCall(frames(parked.body).filter(isRecord))
    key = 'crsr_next_key'
    const switchedKey = await chat(again, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read a' },
        { role: 'assistant', tool_calls: [{ id: parkedCall.id, type: 'function', function: parkedCall.function }] },
        { role: 'tool', tool_call_id: parkedCall.id, content: 'alpha' },
      ],
    })
    expect(textOf(frames(switchedKey.body))).toBe('rebuilt')
    expect(recorded.keys?.slice(-2)).toEqual(['crsr_test_key', 'crsr_next_key'])
  })

  it('取消仍连着的运行时结束它的 HTTP 响应', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      text: 'should-not-continue',
    }], { toolBatchWindowMs: 1000 })
    opened.push(shim)
    const pending = openChat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read a' }],
    })
    await waitUntil(() => (recorded.requests?.length ?? 0) > 0)
    recorded.requests?.[0]?.destroy()
    const outcome = await Promise.race([
      pending.done.then(result => result.status),
      new Promise<string>(resolve => setTimeout(() => resolve('hung'), 1500)),
    ])
    expect(outcome).toBe(499)
  })

  it('数组形式的 parameters 不会变成 MCP inputSchema', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], schemas: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      text: 'ok',
    }])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [{ type: 'function', function: { name: 'read', description: 'Read', parameters: [] } }],
      messages: [{ role: 'user', content: 'read' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    expect(recorded.schemas).toEqual([{ type: 'object', properties: {} }])
    await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'alpha' },
      ],
    })
  })

  it.each([true, false])('工具失败标记保留，MCP 图片遵循模型开关（%s）', async (supportsImages) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      text: 'failed-tool',
    }], { supportsImages })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        {
          role: 'tool',
          tool_call_id: call.id,
          is_error: true,
          content: [
            { type: 'text', text: 'nope' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
          ],
        },
        {
          role: 'user',
          dsh_tool_image_carrier: true,
          content: [
            { type: 'text', text: `tool image ${call.id}` },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,bbbb' } },
            { type: 'text', text: `tool image ${call.id}` },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,invalid!' } },
            { type: 'text', text: 'tool image other-call' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,cccc' } },
          ],
        },
      ],
    })
    expect(textOf(frames(second.body))).toBe('failed-tool')
    expect(recorded.lastResult?.isError).toBe(true)
    expect(recorded.lastResult?.content).toEqual([
      { type: 'text', text: 'nope' },
      ...supportsImages ? [
        { type: 'image', data: 'aaaa', mimeType: 'image/png' },
        { type: 'image', data: 'bbbb', mimeType: 'image/png' },
      ] : [],
    ])
  })

  it('工具结果后面又有用户消息时，用完整对话重建，不丢掉这句新消息', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], echo: true },
      { text: 'rebuilt-with-user' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
        { role: 'user', content: 'also explain the title' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('rebuilt-with-user')
    expect(recorded.created).toBe(2)
    const rebuilt = recorded.prompts[1] ?? ''
    expect(rebuilt).toContain('NOTES_BODY')
    expect(rebuilt).toContain('also explain the title')
    expect(rebuilt).not.toBe('[User]\nalso explain the title')
  })

  it('挂起调用还在时，空闲五分钟不释放这一轮', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
      text: 'after-approval',
    }], { timeoutClock: clock, pendingTimeoutMs: DEFAULT_IDLE_RELEASE_MS + 60_000 })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    clock.advance(DEFAULT_IDLE_RELEASE_MS)
    expect(recorded.closed).toBe(0)
    expect(recorded.cancels).toBe(0)
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('after-approval')
    expect(recorded.created).toBe(1)
  })

  it('工具续答遇到认证错误时先重建一次，答案仍写回当前响应', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
        waitError: { status: 401, name: 'AuthenticationError', message: 'stale session' },
      },
      { text: 'rebuilt-after-auth' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(second.status).toBe(200)
    expect(second.body).not.toContain('cancelled')
    expect(textOf(frames(second.body))).toBe('rebuilt-after-auth')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('NOTES_BODY')
  })

  it('审批期间系统提示词或历史变了，就整段重建而不是续接旧运行', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], text: 'should-not-continue' },
      { text: 'rebuilt' },
      { text: 'next' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'system', content: 'RULES' },
        { role: 'user', content: 'read the notes' },
      ],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'system', content: 'OTHER' },
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('OTHER')
    expect(recorded.prompts[1]).toContain('NOTES_BODY')
    expect(recorded.prompts[1]).not.toContain('RULES')
    const third = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'system', content: 'OTHER' },
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
        { role: 'assistant', content: 'rebuilt' },
        { role: 'user', content: 'thanks' },
      ],
    })
    expect(recorded.created).toBe(2)
    expect(recorded.prompts.at(-1)).toBe('[User]\nthanks')
  })

  it('审批期间用户原文被改掉，就整段重建并带上改过的历史', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], text: 'should-not-continue' },
      { text: 'rebuilt' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the OTHER notes' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('read the OTHER notes')
    expect(recorded.prompts[1]).toContain('NOTES_BODY')
  })

  it('审批期间在历史开头插入指令时，取消旧运行并用完整历史和工具失败结果重建', async () => {
    const urls: string[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], urls }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], text: 'should-not-continue' },
      { text: 'rebuilt' },
    ])
    opened.push(shim)
    const initial = {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    }
    const first = await chat(shim, initial, 'session-a')
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      ...initial,
      messages: [
        { role: 'user', content: 'also list the headings' },
        ...initial.messages,
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, is_error: true, content: 'notes not found' },
      ],
    }, 'session-a')

    expect(recorded.created).toBe(2)
    const rebuilt = recorded.prompts[1]
    expect(rebuilt).toContain('[User]\nalso list the headings\n\n[User]\nread the notes')
    expect(rebuilt).toContain(`[Assistant]\nread ${call.id}\n{"path":"notes.txt"}`)
    expect(rebuilt).toContain(`[Tool]\ntool ${call.id} failed\nnotes not found`)
    const events = frames(second.body)
    expect(textOf(events)).toBe('rebuilt')
    expect(toolCalls(events.filter(isRecord))).toEqual([])
    expect(recorded.cancels).toBe(1)
    expect(recorded.closed).toBe(1)
    await waitUntil(() => recorded.lastResult !== undefined)
    expect(recorded.lastResult).toMatchObject({ isError: true, content: [{ type: 'text', text: 'cancelled' }] })

    const oldUrl = urls[0]
    if (oldUrl === undefined) throw new Error('missing old MCP URL')
    const endpoint = new URL(oldUrl)
    const stale = await sendLoopback(Number(endpoint.port), {
      method: 'POST',
      path: endpoint.pathname,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(stale.status).toBe(404)
  })

  it.each(['完成', '超时'])('前置历史触发重建时客户端断开，旧运行取消%s后不再新建 agent 或发送 prompt', async (outcome) => {
    const clock = manualClock()
    const cancelling = Promise.withResolvers<void>()
    const requests: ClientRequest[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], requests }
    const shim = await openShim(recorded, [
      { text: 'headings noted' },
      {
        calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
        holdCancel: true,
        onCancel: cancelling.resolve,
      },
      { calls: [{ name: 'read', arguments: { path: 'other.txt' } }], echo: true },
    ], { timeoutClock: clock })
    opened.push(shim)
    const initial = {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    }
    const prepended = { role: 'user', content: 'also list the headings' }
    // 同会话有一个与新历史前缀匹配的空闲 agent，断开后也不能选它来重建。
    const parked = await chat(shim, { ...initial, messages: [prepended] }, 'session-a')
    expect(textOf(frames(parked.body))).toBe('headings noted')
    const first = await chat(shim, initial, 'session-a')
    const call = toolCall(frames(first.body).filter(isRecord))
    const other = await chat(shim, initial, 'session-b')
    const otherCall = toolCall(frames(other.body).filter(isRecord))

    const oldMcp = requests[0]
    if (oldMcp === undefined) throw new Error('missing old MCP request')
    const mcpClosed = Promise.withResolvers<void>()
    const onMcpClose = (): void => { mcpClosed.resolve() }
    oldMcp.once('close', onMcpClose)

    // 等待服务端的响应关闭，客户端 destroy 返回时服务端可能还没收到断连。
    const started = Promise.withResolvers<ServerResponse>()
    const httpRequests = channel('http.server.request.start')
    const onRequest = (event: unknown): void => {
      if (!isRecord(event) || !(event.response instanceof ServerResponse)) return
      const res = event.response
      if (res.req.socket.localPort === shim.port && res.req.headers['x-session-id'] === 'session-a') {
        started.resolve(res)
      }
    }
    httpRequests.subscribe(onRequest)
    const pending = openChat(shim, {
      ...initial,
      messages: [
        prepended,
        ...initial.messages,
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    }, 'session-a')
    try {
      const signal = AbortSignal.timeout(5_000)
      const [res] = await withAbortSignal(signal, () => Promise.all([started.promise, cancelling.promise]))
      const disconnected = once(res, 'close', { signal })
      pending.abort()
      await disconnected
      expect(res.destroyed).toBe(true)
      expect(res.writableFinished).toBe(false)
      expect(recorded.closed).toBe(0)

      if (outcome === '超时') {
        clock.advance(DEFAULT_CANCEL_DEADLINE_MS)
      } else {
        recorded.releaseCancel?.()
      }
      await withAbortSignal(signal, () => mcpClosed.promise)
      // 让取消等待结束后排入的 Promise 回调全部执行，再检查有无 SDK 调用。
      await nextTurn()
      expect({ created: recorded.created, prompts: recorded.prompts.length }).toEqual({ created: 3, prompts: 3 })
      expect(recorded.cancels).toBe(1)
      expect(recorded.closed).toBe(1)
      expect(recorded.lastResult).toMatchObject({ isError: true, content: [{ type: 'text', text: 'cancelled' }] })

      const continued = await chat(shim, {
        ...initial,
        messages: [
          ...initial.messages,
          { role: 'assistant', tool_calls: [{ id: otherCall.id, type: 'function', function: otherCall.function }] },
          { role: 'tool', tool_call_id: otherCall.id, content: 'OTHER_BODY' },
        ],
      }, 'session-b')
      expect(textOf(frames(continued.body))).toBe('OTHER_BODY')
      expect({ created: recorded.created, prompts: recorded.prompts.length }).toEqual({ created: 3, prompts: 3 })
      expect(recorded.cancels).toBe(1)
    } finally {
      httpRequests.unsubscribe(onRequest)
      oldMcp.off('close', onMcpClose)
      pending.abort()
      recorded.releaseCancel?.()
      await pending.done
    }
  })

  it('原用户消息和工具调用之间插入新指令时，整段重建并带上这句新指令', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], text: 'should-not-continue' },
      { text: 'rebuilt' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        { role: 'user', content: 'also list the headings' },
        {
          role: 'assistant',
          tool_calls: [{ id: call.id, type: 'function', function: call.function }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('also list the headings')
    expect(recorded.prompts[1]).toContain('NOTES_BODY')
  })

  it('ACP 标注的助手正文仍在原运行交回工具结果', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const reasons: string[] = []
    const issuedText = '  read notes\n'
    const annotation = `<${'acp'} tokens="12" type="text" time="2026-01-01 12:00:00">m00002</${'acp'}>\n`
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
        textBeforeTools: issuedText,
        echo: true,
      },
      { text: 'unexpected rebuild' },
    ], { onRebuild: reason => { reasons.push(reason) } })
    opened.push(shim)
    const initial = {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    }
    const first = await chat(shim, initial, 'session-acp')
    expect(textOf(frames(first.body))).toBe(issuedText)
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      ...initial,
      messages: [
        ...initial.messages,
        { role: 'assistant', content: annotation + issuedText, tool_calls: [{ ...call, type: 'function' }] },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    }, 'session-acp')
    expect(textOf(frames(second.body))).toBe('NOTES_BODY')
    expect(recorded.created).toBe(1)
    expect(recorded.prompts).toHaveLength(1)
    expect(recorded.cancels).toBe(0)
    expect(recorded.closed).toBe(0)
    expect(recorded.lastResult?.isError).toBe(false)
    expect(recorded.lastResult?.content?.[0]).toEqual({ type: 'text', text: 'NOTES_BODY' })
    expect(recorded.lastResult?.content?.[1]?.text).toContain('Preceding assistant text block 1: m00002')
    expect(recorded.lastResult?.content?.[1]?.text).toContain('acp_status')
    expect(recorded.lastResult?.content?.[1]?.text).not.toContain(issuedText)
    expect(reasons).toEqual([])
  })

  it('ACP 编号只附在一份并行结果中，保留工具图片和失败状态', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], toolResults: [] }
    const shim = await openShim(recorded, [{
      textBeforeTools: 'read both',
      calls: [
        { name: 'read', arguments: { path: 'left.txt' } },
        { name: 'read', arguments: { path: 'right.txt' } },
      ],
      text: 'handled both',
    }], { supportsImages: true })
    opened.push(shim)
    const initial = {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read both files' }],
    }
    const first = await chat(shim, initial)
    const calls = toolCalls(frames(first.body).filter(isRecord))
    expect(calls).toHaveLength(2)
    const annotation = `<${'acp'} tokens="12" type="text">m00002</${'acp'}>\n`
    const response = await chat(shim, {
      ...initial,
      messages: [
        ...initial.messages,
        { role: 'assistant', content: [{ type: 'text', text: annotation + 'read both' }], tool_calls: calls.map(call => ({ ...call, type: 'function' })) },
        ...calls.map((call, index) => ({
          role: 'tool', tool_call_id: call.id, is_error: index === 1,
          content: [
            { type: 'text', text: index === 0 ? 'LEFT_BODY' : 'RIGHT_FAILED' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${index === 0 ? 'aaaa' : 'bbbb'}` } },
          ],
        })),
      ],
    })
    expect(textOf(frames(response.body))).toBe('handled both')
    await waitUntil(() => recorded.toolResults?.length === 2)
    expect(recorded.created).toBe(1)
    expect(recorded.cancels).toBe(0)
    const left = recorded.toolResults?.find(item => item.arguments.path === 'left.txt')?.result
    const right = recorded.toolResults?.find(item => item.arguments.path === 'right.txt')?.result
    expect(left?.isError).toBe(false)
    expect(left?.content?.slice(0, 2)).toEqual([
      { type: 'text', text: 'LEFT_BODY' }, { type: 'image', data: 'aaaa', mimeType: 'image/png' },
    ])
    expect(right).toEqual({ isError: true, content: [
      { type: 'text', text: 'RIGHT_FAILED' }, { type: 'image', data: 'bbbb', mimeType: 'image/png' },
    ] })
    const notes = recorded.toolResults?.flatMap(item => item.result.content ?? [])
      .filter(part => part.text?.includes('[DSH message references]'))
    expect(notes).toHaveLength(1)
    expect(notes?.[0]?.text).toContain('m00002')
  })

  it.each([
    { change: '正文和参数', issuedText: '', echoedText: 'EDITED_ASSISTANT', path: 'other.txt', reason: 'assistant-text-changed' },
    { change: '仅正文', issuedText: '', echoedText: 'EDITED_ASSISTANT', path: 'notes.txt', reason: 'assistant-text-changed' },
    { change: '仅参数', issuedText: '', echoedText: '', path: 'other.txt', reason: 'tool-calls-changed' },
    { change: '删除非空正文两端空白', issuedText: '  read notes\n', echoedText: 'read notes', path: 'notes.txt', reason: 'assistant-text-changed' },
    { change: '省略非空正文', issuedText: 'read notes', echoedText: '', path: 'notes.txt', reason: 'assistant-text-changed' },
  ])('改了交回的$change时，整段重建且保留修改', async ({ issuedText, echoedText, path, reason }) => {
    const reasons: string[] = []
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      {
        calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
        textBeforeTools: issuedText,
        text: 'should-not-continue',
      },
      { text: 'rebuilt' },
    ], { onRebuild: value => { reasons.push(value) } })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        {
          role: 'assistant',
          content: echoedText,
          tool_calls: [{
            id: call.id,
            type: 'function',
            function: { name: call.function.name, arguments: JSON.stringify({ path }) },
          }],
        },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain(
      `[Assistant]\n${echoedText === '' ? '' : `${echoedText}\n`}read ${call.id}\n${JSON.stringify({ path })}`,
    )
    expect(reasons).toEqual([reason])
  })

  it('重建原因上报抛错不影响重建和工具结果传递', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const reasons: string[] = []
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], text: 'should-not-continue' },
      { text: 'rebuilt' },
    ], { onRebuild: reason => {
      reasons.push(reason)
      throw new Error('observer failed')
    } })
    opened.push(shim)
    const initial = {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    }
    const first = await chat(shim, initial)
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      ...initial,
      messages: [
        ...initial.messages,
        { role: 'assistant', content: 'EDITED_ASSISTANT', tool_calls: [{ ...call, type: 'function' }] },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('EDITED_ASSISTANT')
    expect(recorded.prompts[1]).toContain('NOTES_BODY')
    expect(reasons).toEqual(['assistant-text-changed'])
  })

  it('工具结果附带的图片消息仍续接原来的运行', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
      text: 'saw notes',
    }], { supportsImages: true })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
        {
          role: 'user',
          dsh_tool_image_carrier: true,
          content: [
            { type: 'text', text: `tool image ${call.id}` },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
          ],
        },
      ],
    })
    expect(textOf(frames(second.body))).toBe('saw notes')
    expect(recorded.created).toBe(1)
    expect(recorded.cancels).toBe(0)
  })

  it('普通用户消息写了工具图片标签仍按新的一轮处理', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], echo: true },
      { text: 'saw user image' },
    ], { supportsImages: true })
    opened.push(shim)
    const user = { role: 'user', content: 'read the notes' }
    const first = await chat(shim, { stream: true, model: 'default', tools: [readTool], messages: [user] })
    const call = toolCall(frames(first.body).filter(isRecord))
    const userText = `tool image ${call.id}`
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        user,
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'plain notes' },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
          ],
        },
      ],
    })
    expect(textOf(frames(second.body))).toBe('saw user image')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts.at(-1)).toContain(`[User]\n${userText}`)
    expect(recorded.images).toEqual([{ data: 'aaaa', mimeType: 'image/png' }])
  })

  it.each(['pwsh', 'mcp_execute_tool'])('%s 由 DSH 执行，等待 90 秒后回到同一 SDK 运行', async name => {
    const clock = manualClock()
    const callbacks: SDKCustomTool[] = []
    const outputs: unknown[] = []
    const listings: string[][] = []
    const endpoints: string[] = []
    const cancel = vi.fn(async () => {})
    const args = name === 'pwsh' ? { command: 'example' } : { name: 'mcp__sample__run', arguments: { wait: 90 } }
    const parameters = { type: 'object', properties: { command: { type: 'string' } } }
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: {
        async create(options) {
          const endpoint = options.mcpServers?.dsh?.url
          if (!endpoint) throw new Error('缺少 MCP 地址')
          endpoints.push(endpoint)
          listings.push(await toolNames(endpoint))
          return {
            async send(_message, sendOptions?: SendOptions) {
              const callback = sendOptions?.local?.customTools?.[`dsh__${name}`]
              const read = sendOptions?.local?.customTools?.dsh__read
              return {
                async *stream() {
                  if (callback !== undefined) {
                    callbacks.push(callback)
                    outputs.push(...await Promise.all([
                      callback.execute(args, {}),
                      read?.execute({ path: 'a.txt' }, {}),
                    ]))
                  }
                  yield { type: 'assistant', message: { content: [{ type: 'text', text: '处理完成' }] } }
                },
                cancel,
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
    }))
    const shim = createCursorShim({
      runtime, timeoutClock: clock, resolveApiKey: async () => 'crsr_example_key', contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const user = { role: 'user', content: '等待已批准的操作' }
    const tools = [readTool, { type: 'function', function: { name, description: '示例工具', parameters } }]
    const body = { stream: true, model: 'default', tools }
    const first = await chat(shim, { ...body, messages: [user] })
    expect(listings).toEqual([[]])
    expect(callbacks[0]).toMatchObject({ description: '示例工具', inputSchema: parameters })
    const batch = toolCalls(frames(first.body).filter(isRecord))
    const [call, read] = batch
    if (!call || !read) throw new Error('没有收到并行工具调用')
    expect(call.function).toEqual({ name, arguments: JSON.stringify(args) })
    expect(read.function).toEqual({ name: 'read', arguments: '{"path":"a.txt"}' })
    clock.advance(90_000)
    expect(cancel).not.toHaveBeenCalled()
    expect(outputs).toEqual([])
    const continued = await chat(shim, {
      ...body,
      messages: [user, { role: 'assistant', tool_calls: batch.map(item => ({ ...item, type: 'function' })) },
        { role: 'tool', tool_call_id: call.id, content: '外部操作结果', is_error: true },
        { role: 'tool', tool_call_id: read.id, content: '读取结果' }],
    })
    expect(textOf(frames(continued.body))).toBe('处理完成')
    expect(outputs).toEqual([
      { content: [{ type: 'text', text: '外部操作结果' }], isError: true },
      { content: [{ type: 'text', text: '读取结果' }], isError: false },
    ])
    expect(callbacks).toHaveLength(1)
    await expect(callbacks[0]?.execute(args, {})).resolves.toMatchObject({ isError: true })
    expect(await toolNames(endpoints[0] ?? '')).toEqual([])
  })

  it.skipIf(process.env.DSH_TEST_HOST_ROOT === undefined).each([false, true])(
    '实装 DSH 经进程内回调等待审批超过 60 秒，主动停止 %s', async stop => {
      const clock = manualClock()
      const fixture = createSdkCallFixture([[
        { kind: 'callback', name: 'dsh__pwsh' },
        { kind: 'message', message: {
          type: 'assistant', agent_id: 'offline-agent', run_id: 'offline-run',
          message: { role: 'assistant', content: [{ type: 'text', text: '已通过审批' }] },
        } },
      ]])
      const shim = createCursorShim({
        runtime: createCursorSdkRuntime(fixture.load), timeoutClock: clock,
        resolveApiKey: async () => 'crsr_example_key', contextTokens: () => 200_000,
      })
      opened.push(shim)
      await shim.ready
      const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
      const host = await openDshStopHost(adapter, { ...readTool.function, name: 'pwsh' })
      try {
        const deadline = AbortSignal.timeout(10_000)
        const id = brandString<Branded<'SessionId'>>('test-callback')
        const pending = await withAbortSignal(deadline, () => host.start(id, '等待审批'))
        await withAbortSignal(deadline, () => pending.requested)
        clock.advance(90_000)
        expect(fixture.cancelCount).toBe(0)
        expect(fixture.replies).toEqual([])
        if (stop) pending.agent.cancel({ kind: 'user' }, { keepInbox: true })
        pending.approve()
        await withAbortSignal(deadline, () => pending.agent.whenIdle())
        const events = pending.agent.session.snapshotEvents()
        expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
        expect(fixture.sendCount).toBe(1)
        expect(fixture.cancelCount).toBe(stop ? 1 : 0)
        expect(fixture.replies).toEqual([{
          content: [{ type: 'text', text: stop ? 'cancelled' : `approved ${id}` }], isError: stop,
        }])
        expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: stop ? 'aborted' : 'completed' } } })
        expect(JSON.stringify(events).includes('已通过审批')).toBe(!stop)
      } finally {
        await host.close()
      }
    },
  )

  it.each([true, false])('按需执行入口仅在调用超时时附加核对后台任务的提示，工具失败 %s', async isError => {
    const bridge = createMcpBridge({ batchWindowMs: 1 })
    await bridge.ready
    try {
      const run = bridge.openRun([{ name: 'mcp_execute_tool' }])
      const [callback] = run.bindLocalTools()
      if (!callback) throw new Error('缺少按需执行入口')
      const args = { name: 'mcp__sample__run', arguments: { wait: 180 } }
      const result = callback.execute(args)
      const [call] = await run.nextBatch() ?? []
      if (!call) throw new Error('未派发工具')
      expect(call.argumentsJson).toBe(JSON.stringify(args))
      const message = { type: 'text' as const, text: 'Error: stdio tools/call timeout after 60000ms' }
      run.settle(call.id, { isError, parts: [message] })
      const output = await result
      expect(output.isError).toBe(isError)
      expect(output.parts[0]).toEqual(message)
      expect(output.parts).toHaveLength(isError ? 2 : 1)
      if (isError) expect(output.parts[1]).toMatchObject({ text: expect.stringContaining('may still be running') })
    } finally {
      await bridge.close()
    }
  })

  it.each([false, true])('更新工具清单只撤销未交给宿主的过期调用，已进入缓冲 %s', async buffered => {
    const bridge = createMcpBridge({ batchWindowMs: 1 })
    await bridge.ready
    try {
      const run = bridge.openRun([{ name: 'pwsh' }, { name: 'read' }, { name: 'status' }])
      const [shell, read, status] = run.bindLocalTools()
      if (!shell || !read || !status) throw new Error('缺少回调')
      const pending = shell.execute({ command: 'example' })
      const issued = await run.nextBatch()
      if (!issued?.[0]) throw new Error('未收到工具调用')
      run.markIssued(issued)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const stale = read.execute({ path: 'old.txt' })
      if (buffered) await vi.advanceTimersByTimeAsync(1)
      run.replaceTools([{ name: 'read', parameters: { type: 'object', required: ['newField'] } }, { name: 'status' }])
      const valid = status.execute({})
      await vi.advanceTimersByTimeAsync(1)
      const next = await run.nextBatch()
      expect(next?.map(call => call.name)).toEqual(['status'])
      if (!next?.[0]) throw new Error('未收到仍有效的调用')
      run.markIssued(next)
      expect(run.settle(issued[0].id, { parts: [{ type: 'text', text: 'done' }], isError: false })).toBe(true)
      expect(run.settle(next[0].id, { parts: [], isError: false })).toBe(true)
      await expect(stale).resolves.toMatchObject({ isError: true })
      await expect(pending).resolves.toMatchObject({ isError: false })
      await expect(valid).resolves.toMatchObject({ isError: false })
    } finally {
      vi.useRealTimers()
      await bridge.close()
    }
  })

  it('进程内回调在撤销、空闲和换轮后失效，超出等待上限只通知一次', async () => {
    const clock = manualClock()
    const bridge = createMcpBridge({ timeoutClock: clock, batchWindowMs: 1 })
    await bridge.ready
    try {
      const tools = [{ name: 'pwsh' }, { name: 'read' }]
      const run = bridge.openRun(tools)
      const [command, read] = run.bindLocalTools()
      if (!command || !read) throw new Error('缺少本轮回调')
      const timedOut = vi.fn()
      run.whenTimedOut(timedOut)
      run.replaceTools([{ name: 'pwsh' }, { name: 'read', description: 'changed' }])
      await expect(read.execute({})).resolves.toMatchObject({ isError: true })
      expect(await toolNames(run.url)).toEqual(['dsh__read'])
      expect(run.park()).toBe(true)
      expect(await toolNames(run.url)).toEqual([])
      run.replaceTools(tools)
      const [current] = run.bindLocalTools()
      if (!current) throw new Error('缺少新回调')
      await expect(command.execute({})).resolves.toMatchObject({ isError: true })
      await expect(current.execute({ large: 'x'.repeat(1024 * 1024) })).resolves.toMatchObject({ isError: true })
      const result = current.execute({ command: 'example' })
      const batch = await run.nextBatch()
      if (batch?.length !== 1 || batch[0] === undefined) throw new Error('未收到本轮调用')
      run.markIssued(batch)
      clock.advance(LOCAL_TOOL_TIMEOUT_MS - 1)
      expect(timedOut).not.toHaveBeenCalled()
      clock.advance(1)
      expect(timedOut).toHaveBeenCalledExactlyOnceWith([batch[0].id])
      await expect(result).resolves.toMatchObject({ isError: true })
      expect(run.settle(batch[0].id, { parts: [], isError: false })).toBe(false)
      await expect(current.execute({})).resolves.toMatchObject({ isError: true })
      expect(await toolListStatus(run.url)).toBe(404)
    } finally {
      await bridge.close()
    }
  })

  it.each([false, true])('等待工具时 Cursor 已压缩，只有降级裁剪才重建，fallback %s', async fallback => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [
      { calls: [{ name: 'read', arguments: { path: 'notes.txt' } }], summaryWhilePending: true, fallback, text: 'continued' },
      { text: 'rebuilt' },
    ])
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    recorded.releaseSummary?.()
    const second = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        { role: 'user', content: 'read the notes' },
        { role: 'assistant', tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
      ],
    })
    expect(textOf(frames(second.body))).toBe(fallback ? 'rebuilt' : 'continued')
    expect(recorded.created).toBe(fallback ? 2 : 1)
    if (fallback) {
      expect(recorded.prompts[1]).toContain('NOTES_BODY')
    } else {
      expect(recorded.lastResult?.content).toEqual([{ type: 'text', text: 'NOTES_BODY' }])
      expect(recorded.cancels).toBe(0)
      expect(recorded.closed).toBe(1)
    }
  })

  it('参数或图片校验失败时，不结算也不取消还在等待的工具调用', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'notes.txt' } }],
      text: 'after-approval',
    }], {
      supportsImages: false,
      modelSelection: (_modelId, request) => request.reasoningEffort === 'bad'
        ? { id: 'default', omittedParamIds: ['effort'] }
        : { id: 'default' },
    })
    opened.push(shim)
    const first = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [{ role: 'user', content: 'read the notes' }],
    })
    const call = toolCall(frames(first.body).filter(isRecord))
    const toolMessages = [
      { role: 'user', content: 'read the notes' },
      {
        role: 'assistant',
        tool_calls: [{ id: call.id, type: 'function', function: call.function }],
      },
      { role: 'tool', tool_call_id: call.id, content: 'NOTES_BODY' },
    ]
    const badParams = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      reasoning_effort: 'bad',
      messages: toolMessages,
    })
    expect(badParams.status).toBe(400)
    expect(badParams.body).toContain('model parameters need Max')
    const badImage = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: [
        ...toolMessages,
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } }],
        },
      ],
    })
    expect(badImage.status).toBe(400)
    expect(badImage.body).toContain('model does not accept images')
    expect(recorded.created).toBe(1)
    expect(recorded.closed).toBe(0)
    expect(recorded.cancels).toBe(0)
    const continued = await chat(shim, {
      stream: true,
      model: 'default',
      tools: [readTool],
      messages: toolMessages,
    })
    expect(textOf(frames(continued.body))).toBe('after-approval')
    expect(recorded.created).toBe(1)
  })

  it.each([
    { condition: '先前切换过身份', identityChanged: true, browserAuthentication: false, otherPending: false },
    { condition: '账号登录', identityChanged: false, browserAuthentication: true, otherPending: false },
    { condition: '另有挂起运行', identityChanged: false, browserAuthentication: false, otherPending: true },
  ])('工具结果交回后续答在首帧前连接中断，$condition时用同一历史重建且不重复执行工具', async ({
    identityChanged, browserAuthentication, otherPending,
  }) => {
    const searchTool = {
      type: 'function',
      function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
    }
    const { recorded, shim, messages } = await openStalledTurn([
      stallStep('a.txt'),
      ...otherPending ? [{ calls: [{ name: 'search', arguments: { q: 'x' } }], text: 'from-b' }] : [],
      { text: 'rebuilt-after-stall' },
    ], { browserAuthentication, identityChanged, sessionId: 'session-stall' })
    let youngerCall: { id: string, function: { name: string, arguments: string } } | undefined
    if (otherPending) {
      const younger = await chat(shim, {
        stream: true, model: 'default', tools: [searchTool], messages: [{ role: 'user', content: 'search' }],
      }, 'session-other')
      youngerCall = toolCall(frames(younger.body).filter(isRecord))
    }
    expect((await chat(shim, stallBody(messages), 'session-stall')).status).toBe(408)
    // 工具响应和续答错误通过不同的回环连接送达，客户端读完的次序不固定。
    await waitUntil(() => recorded.toolResults?.length === 1)
    expect(recorded.toolResults?.[0]?.result.content?.[0]?.text).toBe('APPROVED_BODY')
    const retried = await chat(shim, stallBody(messages), 'session-stall')
    expect(textOf(frames(retried.body))).toBe('rebuilt-after-stall')
    expect(recorded.prompts.at(-1) ?? '').toContain('APPROVED_BODY')
    expect(recorded.toolResults).toHaveLength(1)
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-stall')).body))).toBe('')
    expect(recorded.created).toBe(otherPending ? 3 : 2)
    if (youngerCall !== undefined) {
      const continued = await chat(shim, {
        stream: true, model: 'default', tools: [searchTool],
        messages: readMessages('search', youngerCall, 'BETA'),
      }, 'session-other')
      expect(textOf(frames(continued.body))).toBe('from-b')
    }
  })

  it('进程内 mcp_execute_tool 回调遇到连接停滞，跨会话重放不能消耗原会话的重试', async () => {
    const fixture = createSdkCallFixture([[
      { kind: 'callback', name: 'dsh__mcp_execute_tool' },
      { kind: 'message', message: {
        type: 'status', agent_id: 'offline-agent', run_id: 'offline-run', status: 'ERROR', message: 'Connection stalled',
      } },
    ], [{ kind: 'message', message: {
      type: 'assistant', agent_id: 'offline-agent', run_id: 'offline-retry',
      message: { role: 'assistant', content: [{ type: 'text', text: '已恢复' }] },
    } }]])
    const shim = createCursorShim({
      runtime: createCursorSdkRuntime(fixture.load),
      resolveApiKey: async () => 'crsr_example_key',
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    shim.invalidateIdentity?.()
    const tools = [{ type: 'function', function: { ...readTool.function, name: 'mcp_execute_tool' } }]
    const body = { stream: true, model: 'default', tools }
    const first = await chat(shim, { ...body, messages: [{ role: 'user', content: '调用工具' }] }, 'original')
    const call = toolCall(frames(first.body).filter(isRecord))
    const retry = { ...body, messages: readMessages('调用工具', call, '操作成功') }
    expect((await chat(shim, retry, 'original')).status).toBe(408)
    expect(textOf(frames((await chat(shim, retry, 'other')).body))).toBe('')
    expect(fixture.sendCount).toBe(1)
    expect(textOf(frames((await chat(shim, retry, 'original')).body))).toBe('已恢复')
    expect(fixture.sendCount).toBe(2)
    expect(fixture.replies).toEqual([{ content: [{ type: 'text', text: '操作成功' }], isError: false }])
  })

  it('实际适配器把续答首帧前的连接中断识别为超时，重试后不再得到空答复', async () => {
    const { recorded, request, messages } = await openAdapterStall('adapter-stall', 'notes body', [
      stallStep('notes.txt'),
      { text: 'adapter-rebuilt' },
    ])
    const failed = await collectStream(request(messages))
    expect(failed.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'TIMEOUT', status: 408, message: expect.stringContaining('request timeout') } },
    })
    const retried = await collectStream(request(messages))
    expect(retried.some(chunk => chunk.type === 'text-delta' && chunk.text === 'adapter-rebuilt')).toBe(true)
    expect(retried.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(recorded.prompts.at(-1)).toContain('notes body')
    expect(recorded.created).toBe(2)
    expect(recorded.toolResults).toHaveLength(1)
  })

  it('续答首帧前失败后重建再次失败仍可重试，成功后不再认领', async () => {
    const { recorded, shim, messages } = await openStalledTurn([
      stallStep(),
      { failStream: true },
      { text: 'retried-rebuild' },
    ], { sessionId: 'session-retry' })
    expect((await chat(shim, stallBody(messages), 'session-retry')).status).toBe(408)
    expect((await chat(shim, stallBody(messages), 'session-retry')).status).toBe(502)
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-retry')).body))).toBe('retried-rebuild')
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-retry')).body))).toBe('')
    expect(recorded.created).toBe(3)
    expect(recorded.toolResults).toHaveLength(1)
  })

  it('续答首帧前失败后的重建进行中，重复提交不会启动第二个 agent', async () => {
    const { recorded, shim, messages } = await openStalledTurn([
      stallStep(),
      { holdCreate: true, text: 'first-rebuild' },
    ], { sessionId: 'session-mutex' })
    expect((await chat(shim, stallBody(messages), 'session-mutex')).status).toBe(408)
    const pending = openChat(shim, stallBody(messages), 'session-mutex')
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      expect(textOf(frames((await chat(shim, stallBody(messages), 'session-mutex')).body))).toBe('')
      expect(recorded.created).toBe(2)
    } finally {
      recorded.releaseCreate?.()
      await pending.done
    }
  })

  it('续答已经写出正文后再失败，不会把同一批工具结果重新认领', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], toolResults: [] }
    const shim = await openShim(recorded, [{
      calls: [{ name: 'read', arguments: { path: 'a.txt' } }],
      text: 'partial answer',
      waitError: { message: 'Connection stalled' },
    }])
    opened.push(shim)
    shim.invalidateIdentity?.()
    const first = await chat(shim, {
      stream: true, model: 'default', tools: [readTool], messages: [{ role: 'user', content: 'read a' }],
    }, 'session-visible')
    const messages = readMessages('read a', toolCall(frames(first.body).filter(isRecord)), 'APPROVED_BODY')
    const continued = await chat(shim, stallBody(messages), 'session-visible')
    expect(textOf(frames(continued.body))).toBe('partial answer')
    expect(finishReason(frames(continued.body).filter(isRecord))).toBe('408 request timeout')
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-visible')).body))).toBe('')
    expect(recorded.created).toBe(1)
  })

  it('续答首帧前失败后切换身份，迟到结果不进入新账号的提示词', async () => {
    let key = 'crsr_test_old_key'
    const { recorded, shim, messages } = await openStalledTurn([
      stallStep(),
      { text: 'new-account' },
    ], { sessionId: 'session-identity', apiKey: () => key, identityChanged: false, result: 'STALE_TOOL_TEXT' })
    expect((await chat(shim, stallBody(messages), 'session-identity')).status).toBe(408)
    key = 'crsr_test_new_key'
    shim.invalidateIdentity?.()
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-identity')).body))).toBe('')
    expect(recorded.created).toBe(1)
    expect(textOf(frames((await chat(shim, {
      stream: true, model: 'default', messages: [{ role: 'user', content: 'new request' }],
    }, 'session-identity')).body))).toBe('new-account')
  })

  it('并行工具在续答首帧前失败后，同一批结果只重建一次', async () => {
    const { recorded, shim, calls, messages } = await openStalledTurn([
      stallStep(['a.txt', 'b.txt']),
      { text: 'rebuilt-parallel' },
    ], { sessionId: 'session-parallel', results: ['FIRST_BODY', 'SECOND_BODY'], user: 'read both' })
    expect(calls).toHaveLength(2)
    expect((await chat(shim, stallBody(messages), 'session-parallel')).status).toBe(408)
    const retried = await chat(shim, stallBody(messages), 'session-parallel')
    expect(textOf(frames(retried.body))).toBe('rebuilt-parallel')
    expect(recorded.prompts.at(-1) ?? '').toContain('FIRST_BODY')
    expect(recorded.prompts.at(-1) ?? '').toContain('SECOND_BODY')
    expect(recorded.created).toBe(2)
  })

  it('续答首帧前失败后宿主停止，迟到结果不会重建', async () => {
    const { recorded, request, messages, turn } = await openAdapterStall('stop-stall', 'APPROVED_BODY', [
      stallStep(),
      { text: 'late-rebuild' },
    ])
    expect((await collectStream(request(messages))).at(-1)).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT' } },
    })
    turn.abort()
    // 新请求本身没有取消，必须由原回合的停止信号阻止恢复。
    await collectStream(request(messages, new AbortController().signal))
    expect(recorded.created).toBe(1)
  })

  it('并行调用只交回一项时，未结算编号不能单独取得恢复权', async () => {
    const { recorded, shim, calls } = await openStalledTurn([
      stallStep(['a.txt', 'b.txt']),
      { text: 'late-rebuild' },
    ], { sessionId: 'session-partial', user: 'read both', settle: false })
    const settledCall = calls[0]
    const pendingCall = calls[1]
    if (settledCall === undefined || pendingCall === undefined) throw new Error('expected two MCP calls')
    const history = readMessages('read both', calls, [])
    expect((await chat(shim, stallBody([...history, { role: 'tool', tool_call_id: settledCall.id, content: 'FIRST_BODY' }]), 'session-partial')).status).toBe(408)
    expect(textOf(frames((await chat(shim, stallBody([...history, { role: 'tool', tool_call_id: pendingCall.id, content: 'SECOND_BODY' }]), 'session-partial')).body))).toBe('')
    expect(recorded.created).toBe(1)
  })

  it('续答首帧前额度耗尽后，同一批工具结果不会按超时路径重建', async () => {
    const { recorded, shim, messages } = await openStalledTurn([
      { ...stallStep(), waitError: { status: 429, message: 'quota exceeded' } },
      { text: 'late-rebuild' },
    ], { sessionId: 'session-quota' })
    expect((await chat(shim, stallBody(messages), 'session-quota')).status).toBe(429)
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-quota')).body))).toBe('')
    expect(recorded.created).toBe(1)
  })

  it('重建已经写出正文后再失败，不会再次开放同一批结果的恢复', async () => {
    const { recorded, shim, messages } = await openStalledTurn([
      stallStep(),
      { text: 'partial rebuild', waitError: { message: 'Connection stalled' } },
      { text: 'late-rebuild' },
    ], { sessionId: 'session-visible-rebuild' })
    expect((await chat(shim, stallBody(messages), 'session-visible-rebuild')).status).toBe(408)
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-visible-rebuild')).body))).toBe('partial rebuild')
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-visible-rebuild')).body))).toBe('')
    expect(recorded.created).toBe(2)
  })

  it('并行结果整批结算后，缺项或夹带陌生编号的重试不能拆开或混入重建', async () => {
    const { recorded, shim, calls, messages } = await openStalledTurn([
      stallStep(['a.txt', 'b.txt']),
      { text: 'rebuilt-batch' },
    ], { sessionId: 'session-batch', user: 'read both', results: ['FIRST_BODY', 'SECOND_BODY'] })
    const callA = calls[0]
    if (callA === undefined) throw new Error('expected two MCP calls')
    expect((await chat(shim, stallBody(messages), 'session-batch')).status).toBe(408)
    const history = messages.slice(0, 2)
    expect(textOf(frames((await chat(shim, stallBody([...history, { role: 'tool', tool_call_id: callA.id, content: 'FIRST_BODY' }]), 'session-batch')).body))).toBe('')
    expect(textOf(frames((await chat(shim, stallBody([
      ...history,
      { role: 'tool', tool_call_id: callA.id, content: 'FIRST_BODY' },
      { role: 'tool', tool_call_id: 'call-stranger', content: 'STRANGER_BODY' },
    ]), 'session-batch')).body))).toBe('')
    expect(recorded.created).toBe(1)
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-batch')).body))).toBe('rebuilt-batch')
    expect(recorded.created).toBe(2)
  })

  it('续答失败后 Key 已更换且未切换身份时，旧工具结果不进入新 Key 的重建', async () => {
    let key = 'crsr_test_old_key'
    const { recorded, shim, messages } = await openStalledTurn([
      stallStep(),
      { text: 'late-rebuild' },
    ], { sessionId: 'session-key', apiKey: () => key, identityChanged: false, result: 'STALE_TOOL_TEXT' })
    expect((await chat(shim, stallBody(messages), 'session-key')).status).toBe(408)
    key = 'crsr_test_new_key'
    expect(textOf(frames((await chat(shim, stallBody(messages), 'session-key')).body))).toBe('')
    expect(recorded.created).toBe(1)
    expect(recorded.keys).toEqual(['crsr_test_old_key'])
  })

  it('原回合在重建创建期间停止后，不再发送旧工具结果', async () => {
    const { recorded, request, messages, turn } = await openAdapterStall('stop-create', 'APPROVED_BODY', [
      stallStep(),
      { holdCreate: true, text: 'late-rebuild' },
    ])
    expect((await collectStream(request(messages))).at(-1)).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT' } },
    })
    const rebuilding = collectStream(request(messages, new AbortController().signal))
    try {
      await waitUntil(() => recorded.releaseCreate !== undefined)
      turn.abort()
      recorded.releaseCreate?.()
      await rebuilding
    } finally {
      recorded.releaseCreate?.()
    }
    expect(recorded.prompts).toHaveLength(1)
  })

  it.each([
    { order: '先 A 后 B', first: 'A', second: 'B' },
    { order: '先 B 后 A', first: 'B', second: 'A' },
  ])('同一会话两条独立停滞批次被混合提交后仍可分别重试（$order）', async ({ first, second }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], toolResults: [] }
    const shim = await openShim(recorded, [stallStep('a.txt'), stallStep('b.txt'), { text: 'rebuilt-first' }, { text: 'rebuilt-second' }])
    opened.push(shim)
    shim.invalidateIdentity?.()
    const [turnA] = await issueAndStall(shim, recorded, 'session-mix', 'read a')
    if (turnA === undefined) throw new Error('missing stalled call')
    const messagesA = readMessages('read a', turnA, 'BODY_A')
    expect((await chat(shim, stallBody(messagesA), 'session-mix')).status).toBe(408)
    const [turnB] = await issueAndStall(shim, recorded, 'session-mix', 'read b')
    if (turnB === undefined) throw new Error('missing stalled call')
    const messagesB = readMessages('read b', turnB, 'BODY_B')
    expect((await chat(shim, stallBody(messagesB), 'session-mix')).status).toBe(408)
    const mixed = [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: [turnA, turnB].map(call => ({ id: call.id, type: 'function', function: call.function })) },
      { role: 'tool', tool_call_id: turnA.id, content: 'BODY_A' },
      { role: 'tool', tool_call_id: turnB.id, content: 'BODY_B' },
    ]
    expect(textOf(frames((await chat(shim, stallBody(mixed), 'session-mix')).body))).toBe('')
    expect(recorded.created).toBe(2)
    const retries = { A: { messages: messagesA, body: 'BODY_A' }, B: { messages: messagesB, body: 'BODY_B' } }
    const firstRetry = first === 'A' ? retries.A : retries.B
    const secondRetry = second === 'A' ? retries.A : retries.B
    expect(textOf(frames((await chat(shim, stallBody(firstRetry.messages), 'session-mix')).body))).toBe('rebuilt-first')
    expect(recorded.prompts.at(-1) ?? '').toContain(firstRetry.body)
    expect(textOf(frames((await chat(shim, stallBody(secondRetry.messages), 'session-mix')).body))).toBe('rebuilt-second')
    expect(recorded.prompts.at(-1) ?? '').toContain(secondRetry.body)
    expect(recorded.created).toBe(4)
  })

  function stallStep(path: string | readonly string[] = 'a.txt'): PlanStep {
    const paths = typeof path === 'string' ? [path] : path
    return {
      calls: paths.map(item => ({ name: 'read', arguments: { path: item } })),
      stallWhilePending: true,
      waitError: { message: 'Connection stalled' },
    }
  }

  function stallBody(messages: readonly unknown[]) {
    return { stream: true, model: 'default', tools: [readTool], messages }
  }

  function readMessages(
    user: string,
    calls: { id: string, function: { name: string, arguments: string } } | readonly { id: string, function: { name: string, arguments: string } }[],
    results: string | readonly string[],
  ) {
    const list = Array.isArray(calls) ? calls : [calls]
    const bodies = typeof results === 'string' ? [results] : results
    return [
      { role: 'user', content: user },
      { role: 'assistant', tool_calls: list.map(call => ({ id: call.id, type: 'function', function: call.function })) },
      ...list.flatMap((call, index) => bodies[index] === undefined ? [] : [{ role: 'tool', tool_call_id: call.id, content: bodies[index] }]),
    ]
  }

  async function issueAndStall(
    shim: CursorShim,
    recorded: Recorded,
    sessionId: string,
    user: string,
  ) {
    const first = await chat(shim, {
      stream: true, model: 'default', tools: [readTool], messages: [{ role: 'user', content: user }],
    }, sessionId)
    const calls = toolCalls(frames(first.body).filter(isRecord))
    await stallPendingRun(recorded)
    return calls
  }

  async function openStalledTurn(
    steps: readonly PlanStep[],
    options: {
      sessionId: string
      user?: string
      result?: string
      results?: readonly string[]
      settle?: boolean
      identityChanged?: boolean
      browserAuthentication?: boolean
      apiKey?: () => string
    },
  ) {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], toolResults: [], keys: [] }
    const shim = await openShim(recorded, steps, {
      ...options.browserAuthentication === true ? { browserAuthentication: true } : {},
      ...options.apiKey === undefined ? {} : { apiKey: options.apiKey },
    })
    opened.push(shim)
    if (options.identityChanged !== false) shim.invalidateIdentity?.()
    const user = options.user ?? 'read a'
    const calls = await issueAndStall(shim, recorded, options.sessionId, user)
    const results = options.results ?? [options.result ?? 'APPROVED_BODY']
    const messages = options.settle === false ? readMessages(user, calls, []) : readMessages(user, calls, results)
    return { recorded, shim, calls, messages }
  }

  async function openAdapterStall(sessionId: string, result: string, steps: readonly PlanStep[]) {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, listed: [], toolResults: [] }
    const shim = await openShim(recorded, steps)
    opened.push(shim)
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const turn = new AbortController()
    const base = {
      provider: 'cursor', model: 'default', tools: [readTool.function],
      sessionId: brandString<Branded<'SessionId'>>(sessionId),
    }
    const user = createMessage({ role: 'user', content: [{ type: 'text', text: 'read a' }], source: { kind: 'user' } })
    const first = await collectStream(adapter.stream({ ...base, signal: turn.signal, messages: [user] }))
    const [call] = first.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    if (call === undefined) throw new Error('missing tool call')
    await stallPendingRun(recorded)
    const assistant = createMessage({
      role: 'assistant', content: [call], source: { kind: 'model', provider: 'cursor', model: 'default' },
    })
    const tool = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: result }], isError: false })
    return {
      recorded,
      turn,
      messages: [user, assistant, tool],
      request: (messages: GenerateOptions['messages'], signal = turn.signal) => adapter.stream({
        ...base, signal, messages,
      }),
    }
  }
})

interface Recorded {
  prompts: string[]
  cancels: number
  created: number
  closed: number
  listed: string[]
  requests?: ClientRequest[]
  urls?: string[]
  keys?: string[]
  models?: string[]
  schemas?: unknown[]
  lastResult?: McpToolResult
  toolResults?: Array<{ arguments: Record<string, unknown>, result: McpToolResult }>
  cancelStarted?: boolean
  releaseCancel?: () => void
  releaseCreate?: () => void
  releaseSend?: () => void
  releaseSummary?: () => void
  releaseStall?: (() => void) | undefined
  stalled?: boolean
  images?: Array<{ data?: string, mimeType?: string }>
}

interface PlannedCall {
  name: string
  arguments: Record<string, unknown>
}

interface McpToolResult {
  content?: Array<{ type?: string, text?: string, data?: string, mimeType?: string }>
  isError?: boolean
}

interface PlannedToolBatch {
  calls?: readonly PlannedCall[]
  usage?: readonly CursorUsage[]
}

interface PlanStep extends PlannedToolBatch {
  toolBatches?: readonly PlannedToolBatch[]
  waitUsage?: CursorUsage
  textBeforeTools?: string
  text?: string
  /** 把 MCP 返回的文本交给后续断言。多个结果用 | 接起来。 */
  echo?: boolean
  /** 工具结果回来之后再列一次工具，正文是这次清单的名字。 */
  listAgain?: boolean
  onStart?: () => void
  /** 工具结果已到达，等待测试允许继续输出。 */
  afterToolResult?: () => Promise<void>
  /** 通知测试旧运行已进入取消。 */
  onCancel?: () => void
  /** 取消要等测试放行。用来观察回写是否发生在取消完成之后。 */
  holdCancel?: boolean
  /** 创建 agent 要等测试放行。用来观察中断后重建标记是否还在。 */
  holdCreate?: boolean
  /** 发送 prompt 要等测试放行。用来观察卸载时响应有没有结束。 */
  holdSend?: boolean
  /** 一开始拉流就失败。用来观察失败后标记是否还能重试。 */
  failStream?: boolean
  streamErrorAfterText?: string
  /** 流里给出错误状态，但 wait 仍是 finished。 */
  failStatus?: boolean
  /** 流正常结束时 wait 返回的状态。cancelled 不能当成成功重建。 */
  endStatus?: string
  /** 流结束后 wait 返回的认证或其它错误。用来观察续答是否还能把答案写回当前响应。 */
  waitError?: { status?: number, name?: string, code?: string, message?: string }
  /** 工具已挂起、结果尚未交回时发出连接中断。测试放行后才让流失败。 */
  stallWhilePending?: boolean
  /** 工具已经交回、结果还没到时，流里再发出压缩摘要。 */
  summaryWhilePending?: boolean
  fallback?: boolean
}

function openShim(
  recorded: Recorded,
  steps: readonly PlanStep[],
  options?: {
    apiKey?: () => string | Promise<string>
    browserAuthentication?: boolean
    toolBatchWindowMs?: number
    pendingTimeoutMs?: number
    timeoutClock?: TimeoutClock
    supportsImages?: boolean
    rebuildMarkTtlMs?: number
    rebuildMarkLimit?: number
    cancelDeadlineMs?: number
    modelSelection?: (modelId: string, request: { reasoningEffort?: string }) => { id: string, omittedParamIds?: readonly string[] }
    onCallAccepted?: () => void
    onClientLeft?: () => void
    onRebuild?: (reason: string) => void
  },
): Promise<CursorShim> {
  const shim = createCursorShim({
    resolveApiKey: async () => options?.apiKey === undefined ? 'crsr_test_key' : options.apiKey(),
    ...options?.browserAuthentication === true ? { browserAuthentication: () => true } : {},
    runtime: plannedRuntime(recorded, steps),
    contextTokens: () => 200_000,
    ...options?.onRebuild === undefined ? {} : { onRebuild: options.onRebuild },
    ...options?.onCallAccepted === undefined ? {} : { onCallAccepted: options.onCallAccepted },
    ...options?.onClientLeft === undefined ? {} : { onClientLeft: options.onClientLeft },
    ...options?.supportsImages === undefined ? {} : { supportsImages: () => options.supportsImages === true },
    ...options?.toolBatchWindowMs === undefined ? {} : { toolBatchWindowMs: options.toolBatchWindowMs },
    ...options?.pendingTimeoutMs === undefined ? {} : { pendingTimeoutMs: options.pendingTimeoutMs },
    ...options?.timeoutClock === undefined ? {} : { timeoutClock: options.timeoutClock },
    ...options?.rebuildMarkTtlMs === undefined ? {} : { rebuildMarkTtlMs: options.rebuildMarkTtlMs },
    ...options?.rebuildMarkLimit === undefined ? {} : { rebuildMarkLimit: options.rebuildMarkLimit },
    ...options?.cancelDeadlineMs === undefined ? {} : { cancelDeadlineMs: options.cancelDeadlineMs },
    ...options?.modelSelection === undefined ? {} : { modelSelection: options.modelSelection },
  })
  return shim.ready.then(() => shim)
}

function manualClock(): TimeoutClock & { advance(ms: number): void } {
  let now = 0
  const timers: Array<{ at: number, fn: () => void, cleared: boolean, unref: () => void }> = []
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const timer = { at: now + ms, fn, cleared: false, unref() {} }
      timers.push(timer)
      return timer
    },
    clearTimeout(handle) {
      const timer = timers.find(item => item === handle)
      if (timer !== undefined) timer.cleared = true
    },
    advance(ms) {
      now += ms
      for (;;) {
        const due = timers
          .filter(timer => !timer.cleared && timer.at <= now)
          .sort((left, right) => left.at - right.at)[0]
        if (due === undefined) return
        due.cleared = true
        due.fn()
      }
    },
  }
}

function plannedRuntime(recorded: Recorded, steps: readonly PlanStep[]): CursorChatRuntime {
  let index = 0
  return {
    async listCatalog() { return [] },
    async createLocalAgent(input): Promise<CursorLocalAgent> {
      recorded.created += 1
      const endpoint = input.mcpServers?.dsh?.url
      if (endpoint === undefined) throw new Error('missing mcp url')
      recorded.urls?.push(endpoint)
      recorded.keys?.push(input.apiKey)
      recorded.models?.push(input.model.id)
      const step = steps[index] ?? {}
      index += 1
      if (step.holdCreate === true) {
        await new Promise<void>(resolve => {
          recorded.releaseCreate = resolve
        })
      }
      const agent: CursorLocalAgent = {
        async send(prompt: string | CursorPrompt): Promise<CursorRunHandle> {
          recorded.prompts.push(typeof prompt === 'string' ? prompt : prompt.text)
          if (step.holdSend === true) {
            await new Promise<void>(resolve => {
              recorded.releaseSend = resolve
            })
          }
          if (typeof prompt !== 'string' && prompt.images !== undefined) {
            recorded.images = prompt.images.map(image => ({
              ...image.data === undefined ? {} : { data: image.data },
              ...image.mimeType === undefined ? {} : { mimeType: image.mimeType },
            }))
          }
          let aborted = false
          const run: CursorRunHandle = {
            async *stream() {
              step.onStart?.()
              if (step.failStream === true) throw new Error('upstream failed')
              if (step.failStatus === true) {
                yield { type: 'status', status: 'error', message: 'upstream failed' }
                return
              }
              if (step.summaryWhilePending === true && step.calls !== undefined && step.calls.length > 0) {
                const pendingResults = callTools(endpoint, step.calls, recorded).catch(() => undefined)
                await new Promise<void>(resolve => {
                  recorded.releaseSummary = resolve
                })
                yield { type: 'status', status: 'RUNNING' }
                yield { type: 'summary' }
                if (step.fallback) yield { type: 'summary', fallback: true }
                await pendingResults
                if (step.text !== undefined && step.text !== '') yield { type: 'assistant', text: step.text }
                return
              }
              let echoed = ''
              if (step.textBeforeTools !== undefined) yield { type: 'assistant', text: step.textBeforeTools }
              for (const batch of step.toolBatches ?? [step]) {
                for (const usage of batch.usage ?? []) {
                  yield { type: 'usage', usage }
                }
                if (batch.calls === undefined || batch.calls.length === 0) continue
                try {
                  if (step.stallWhilePending === true) {
                    // 故障发生时回调仍在等待 DSH，未交回的并行调用会随运行取消。
                    void callTools(endpoint, batch.calls, recorded).catch(() => undefined)
                    await new Promise<void>(resolve => {
                      recorded.releaseStall = resolve
                    })
                    recorded.stalled = true
                    yield { type: 'status', status: 'ERROR', message: 'Connection stalled' }
                    return
                  }
                  const results = await callTools(endpoint, batch.calls, recorded)
                  if (aborted) return
                  echoed = results.join('|')
                  if (step.afterToolResult !== undefined) await step.afterToolResult()
                } catch (error) {
                  if (aborted || step.text === undefined) throw error
                }
              }
              if (step.listAgain === true) {
                const names = await toolNames(endpoint)
                if (!aborted) yield { type: 'assistant', text: names.join(',') }
                return
              }
              if (step.echo === true && echoed !== '') yield { type: 'assistant', text: echoed }
              else if (step.text !== undefined && step.text !== '') yield { type: 'assistant', text: step.text }
              if (step.streamErrorAfterText !== undefined) throw new Error(step.streamErrorAfterText)
            },
            async cancel() {
              aborted = true
              recorded.cancels += 1
              recorded.cancelStarted = true
              step.onCancel?.()
              if (step.holdCancel === true) {
                await new Promise<void>(resolve => {
                  recorded.releaseCancel = resolve
                })
              }
            },
            async wait() {
              const usage = step.waitUsage === undefined ? {} : { usage: step.waitUsage }
              if (step.waitError !== undefined) {
                return {
                  status: 'error',
                  ...step.waitError.status === undefined ? {} : { errorStatus: step.waitError.status },
                  ...step.waitError.name === undefined ? {} : { errorName: step.waitError.name },
                  ...step.waitError.code === undefined ? {} : { errorCode: step.waitError.code },
                  errorMessage: step.waitError.message ?? '',
                  ...usage,
                }
              }
              if (step.endStatus !== undefined) return { status: step.endStatus }
              return {
                status: aborted ? 'cancelled' : 'finished',
                ...usage,
              }
            },
          }
          return run
        },
        close() {
          recorded.closed += 1
        },
      }
      return agent
    },
  }
}

async function callTools(endpoint: string, calls: readonly PlannedCall[], recorded: Recorded): Promise<string[]> {
  const url = new URL(endpoint)
  const init = await sendLoopback(Number(url.port), {
    method: 'POST',
    path: url.pathname,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'seam', version: '0' } },
    }),
  })
  if (init.status !== 200) throw new Error(`initialize ${init.status}`)
  const listed = await sendLoopback(Number(url.port), {
    method: 'POST',
    path: url.pathname,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })
  const catalog = catalogOf(listed.body)
  recorded.listed = catalog.map(tool => tool.name)
  recorded.schemas = catalog.map(tool => tool.inputSchema)
  return Promise.all(calls.map((call, callIndex) => postTool(
    url,
    callIndex + 3,
    `${'dsh__'}${call.name}`,
    call.arguments,
    recorded,
  )))
}

function postTool(
  url: URL,
  id: number,
  name: string,
  args: Record<string, unknown>,
  recorded: Recorded,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: Number(url.port),
      path: url.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          result?: McpToolResult
          error?: { message?: string }
        }
        if (body.result !== undefined) {
          recorded.lastResult = body.result
          recorded.toolResults?.push({ arguments: args, result: body.result })
        }
        if (body.error !== undefined || body.result?.isError === true) {
          reject(new Error(body.error?.message ?? body.result?.content?.[0]?.text ?? 'tool failed'))
          return
        }
        resolve(body.result?.content?.[0]?.text ?? '')
      })
    })
    recorded.requests?.push(req)
    req.on('error', reject)
    req.end(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }))
  })
}

function toolImageStore(imageBytes: ReadonlyMap<string, number>): ReturnType<typeof attachmentStoreFrom> {
  return attachmentStoreFrom({
    async readImageRequest(image: ImageAttachmentRef) {
      const byte = imageBytes.get(image.attachmentId)
      if (byte === undefined) throw new Error('unknown test image')
      return {
        variantId: ImageVariantId(image.attachmentId),
        attachment: image,
        data: Uint8Array.of(byte),
        mediaType: 'image/png' as const,
        bytes: 1,
        width: 1,
        height: 1,
        depth: 'uchar' as const,
        space: 'srgb' as const,
        hasAlpha: false,
      }
    },
  })
}

async function collectStream<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const chunks: T[] = []
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  return chunks
}

function chat(shim: CursorShim, body: unknown, sessionId?: string) {
  return sendLoopback(shim.port, {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      authorization: `Bearer ${shim.secret}`,
      'content-type': 'application/json',
      ...sessionId === undefined ? {} : { 'x-session-id': sessionId },
    },
    body: JSON.stringify(body),
  })
}

function replayApproval(shim: CursorShim, sessionId: string, callId: string): ReturnType<typeof chat> {
  return chat(shim, {
    stream: true, model: 'default', tools: [readTool],
    messages: [
      { role: 'user', content: 'read a' },
      { role: 'assistant', tool_calls: [{ id: callId, type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: callId, content: 'LATE' },
    ],
  }, sessionId)
}

async function toolListStatus(endpoint: string | undefined): Promise<number> {
  if (endpoint === undefined) throw new Error('missing MCP endpoint')
  const url = new URL(endpoint)
  const response = await sendLoopback(Number(url.port), {
    method: 'POST',
    path: url.pathname,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  return response.status
}

function frames(body: string): unknown[] {
  return body.split('\n\n').flatMap((frame) => {
    const line = frame.split('\n').find(item => item.startsWith('data: '))
    if (line === undefined) return []
    const data = line.slice('data: '.length)
    return [data === '[DONE]' ? '[DONE]' : JSON.parse(data) as unknown]
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function toolCalls(events: readonly Record<string, unknown>[]): Array<{ id: string, function: { name: string, arguments: string } }> {
  const found: Array<{ id: string, function: { name: string, arguments: string } }> = []
  for (const event of events) {
    const choices = event.choices
    if (!Array.isArray(choices) || !isRecord(choices[0]) || !isRecord(choices[0].delta)) continue
    const calls = choices[0].delta.tool_calls
    if (!Array.isArray(calls)) continue
    for (const call of calls) {
      if (!isRecord(call) || !isRecord(call.function)) continue
      const id = call.id
      const name = call.function.name
      const args = call.function.arguments
      if (typeof id === 'string' && typeof name === 'string' && typeof args === 'string') {
        found.push({ id, function: { name, arguments: args } })
      }
    }
  }
  return found
}

function toolCall(events: readonly Record<string, unknown>[]): { id: string, function: { name: string, arguments: string } } {
  const found = toolCalls(events)
  const call = found[0]
  if (call === undefined) throw new Error('missing tool call')
  return call
}

async function toolNames(endpoint: string): Promise<string[]> {
  const url = new URL(endpoint)
  const listed = await sendLoopback(Number(url.port), {
    method: 'POST',
    path: url.pathname,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })
  return catalogOf(listed.body).map(tool => tool.name)
}

function catalogOf(body: string): Array<{ name: string, inputSchema: unknown }> {
  const parsed = JSON.parse(body) as { result?: { tools?: Array<{ name?: string, inputSchema?: unknown }> } }
  return (parsed.result?.tools ?? []).flatMap(tool => {
    if (typeof tool.name !== 'string') return []
    return [{ name: tool.name, inputSchema: tool.inputSchema }]
  })
}

function openChat(shim: CursorShim, body: unknown, sessionId?: string): { done: Promise<{ status: number }>, abort: () => void } {
  let abort = (): void => {}
  const done = new Promise<{ status: number }>((resolve) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: shim.port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.secret}`,
        'content-type': 'application/json',
        ...sessionId === undefined ? {} : { 'x-session-id': sessionId },
      },
    }, (res) => {
      res.on('data', () => {})
      res.on('end', () => resolve({ status: res.statusCode ?? 0 }))
      res.on('error', () => resolve({ status: res.statusCode ?? 0 }))
    })
    req.on('error', () => resolve({ status: 0 }))
    req.end(JSON.stringify(body))
    abort = () => req.destroy()
  })
  return { done, abort: () => abort() }
}

async function waitUntil(ready: () => boolean): Promise<void> {
  const started = Date.now()
  while (!ready()) {
    if (Date.now() - started > 2000) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function stallPendingRun(recorded: Recorded): Promise<void> {
  recorded.stalled = false
  await waitUntil(() => recorded.releaseStall !== undefined)
  const release = recorded.releaseStall
  delete recorded.releaseStall
  release?.()
  await waitUntil(() => recorded.stalled === true)
}

function finishReason(events: readonly Record<string, unknown>[]): string | null {
  let reason: string | null = null
  for (const event of events) {
    const choices = event.choices
    if (!Array.isArray(choices) || !isRecord(choices[0])) continue
    if (typeof choices[0].finish_reason === 'string') reason = choices[0].finish_reason
  }
  return reason
}

function usageValues(events: readonly unknown[]): unknown[] {
  return events.flatMap(event => isRecord(event) && event.usage !== undefined ? [event.usage] : [])
}

function textOf(events: readonly unknown[]): string {
  let text = ''
  for (const event of events) {
    if (!isRecord(event) || !Array.isArray(event.choices) || !isRecord(event.choices[0])) continue
    const delta = event.choices[0].delta
    if (isRecord(delta) && typeof delta.content === 'string') text += delta.content
  }
  return text
}
