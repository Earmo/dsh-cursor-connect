import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CursorChatRuntime, CursorLocalAgent, CursorModelSelection, CursorRunHandle, CursorRunResult, CursorStreamEvent } from '../src/chat-runtime.ts'
import { CursorCatalog } from '../src/catalog.ts'
import { emptyModelSettings } from '../src/model-derive.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { createCursorShim, remoteIsLoopback } from '../src/shim.ts'
import type { CursorShim } from '../src/shim.ts'
import { sendLoopback } from './loopback-request.ts'
import { thinkingWithMaxFast, variantOnlyThinkingModel } from './model-parameter-fixtures.ts'

interface Script {
  events?: readonly CursorStreamEvent[]
  wait?: CursorRunResult
  fail?: unknown
  hang?: boolean
  streamThrow?: unknown
  waitThrow?: unknown
}

interface Recorded {
  prompts: string[]
  cancels: number
  created: number
  closed: number
  models?: CursorModelSelection[]
  sent?: unknown[]
}

function scriptedRuntime(script: Script, recorded: Recorded): CursorChatRuntime {
  return {
    async listCatalog() { return [] },
    async createLocalAgent(input) {
      recorded.created += 1
      recorded.models?.push(input.model)
      if (script.fail !== undefined) throw script.fail
      const agent: CursorLocalAgent = {
        async send(prompt) {
          recorded.sent?.push(prompt)
          recorded.prompts.push(typeof prompt === 'string' ? prompt : prompt.text)
          let release = (): void => {}
          const gate = new Promise<void>((resolve) => {
            release = resolve
          })
          const run: CursorRunHandle = {
            async *stream() {
              for (const event of script.events ?? []) yield event
              if (script.streamThrow !== undefined) throw script.streamThrow
              if (script.hang === true) await gate
            },
            async cancel() {
              recorded.cancels += 1
              release()
            },
            async wait() {
              if (script.waitThrow !== undefined) throw script.waitThrow
              return script.wait ?? { status: 'finished' }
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

async function openShim(
  script: Script,
  recorded: Recorded,
  requestBodyLimit?: number,
  budget = 200_000,
): Promise<CursorShim> {
  const shim = createCursorShim({
    resolveApiKey: async () => 'crsr_test_key',
    runtime: scriptedRuntime(script, recorded),
    contextTokens: () => budget,
    ...requestBodyLimit === undefined ? {} : { requestBodyLimit },
  })
  await shim.ready
  return shim
}

function chat(shim: CursorShim, body: unknown, headers: Record<string, string> = {}) {
  return sendLoopback(shim.port, {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      authorization: `Bearer ${shim.secret}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function frames(body: string): unknown[] {
  return body.split('\n\n').flatMap((frame) => {
    const line = frame.split('\n').find(item => item.startsWith('data: '))
    if (line === undefined) return []
    const data = line.slice('data: '.length)
    return [data === '[DONE]' ? '[DONE]' : JSON.parse(data) as unknown]
  })
}

describe('回环对话端点', () => {
  const opened: CursorShim[] = []

  afterEach(async () => {
    const closing = opened.splice(0)
    await Promise.all(closing.map(shim => shim.close()))
  })

  it('凭据查询仍在等待时，卸载也会结束回环响应', async () => {
    const key = Promise.withResolvers<string>()
    const resolving = Promise.withResolvers<AbortSignal>()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = createCursorShim({
      resolveApiKey(signal) {
        resolving.resolve(signal)
        return key.promise
      },
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const response = chat(shim, {
      stream: true, model: 'default', messages: [{ role: 'user', content: '等待凭据' }],
    })
    const signal = await resolving.promise
    const closed = vi.fn()
    const closing = shim.close().then(closed)
    try {
      await vi.waitFor(() => { expect(closed).toHaveBeenCalledOnce() }, { timeout: 3_000 })
      expect(await response).toMatchObject({ status: 499, body: expect.stringContaining('"code":"cancelled"') })
      expect(signal.aborted).toBe(true)
    } finally {
      key.resolve('crsr_test_key')
      await Promise.all([closing, response])
    }
    await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(recorded.created).toBe(0)
  })

  it('客户端断开后中止凭据查询，迟到的 Key 不会启动运行', async () => {
    const key = Promise.withResolvers<string>()
    const resolving = Promise.withResolvers<AbortSignal>()
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = createCursorShim({
      resolveApiKey(signal) {
        resolving.resolve(signal)
        return key.promise
      },
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const request = httpRequest({
      hostname: '127.0.0.1', port: shim.port, method: 'POST', path: '/v1/chat/completions',
      headers: { authorization: `Bearer ${shim.secret}`, 'content-type': 'application/json' },
    })
    request.on('error', () => {
      // 测试主动断开时，客户端不再接收响应。
    })
    request.end(JSON.stringify({
      stream: true, model: 'default', messages: [{ role: 'user', content: '等待凭据' }],
    }))
    try {
      const signal = await resolving.promise
      request.destroy()
      await vi.waitFor(() => { expect(signal.aborted).toBe(true) })
    } finally {
      request.destroy()
      key.resolve('crsr_test_key')
    }
    await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(recorded.created).toBe(0)
  })

  it('拒绝错误令牌、localhost Host、外站 Origin 和非 JSON 正文', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({}, recorded)
    opened.push(shim)

    const missing = await sendLoopback(shim.port, { method: 'GET', path: '/v1/chat/completions' })
    expect(missing.status).toBe(401)

    const wrong = await sendLoopback(shim.port, {
      method: 'GET',
      path: '/v1/chat/completions',
      headers: { authorization: 'Bearer not-the-token' },
    })
    expect(wrong.status).toBe(401)

    const badHost = await new Promise<{ status: number }>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: shim.port,
        path: '/v1/chat/completions',
        method: 'GET',
        setHost: false,
        headers: {
          host: `localhost:${shim.port}`,
          authorization: `Bearer ${shim.secret}`,
        },
      }, (res) => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }))
      })
      req.on('error', reject)
      req.end()
    })
    expect(badHost.status).toBe(403)

    const badOrigin = await sendLoopback(shim.port, {
      method: 'GET',
      path: '/v1/chat/completions',
      origin: 'https://example.com',
      headers: { authorization: `Bearer ${shim.secret}` },
    })
    expect(badOrigin.status).toBe(403)

    const plain = await sendLoopback(shim.port, {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        authorization: `Bearer ${shim.secret}`,
        'content-type': 'text/plain',
      },
      body: '{}',
    })
    expect(plain.status).toBe(415)
    expect(recorded.created).toBe(0)
  })

  it('放行回环 Origin 和缺省 Origin', async () => {
    const shim = await openShim({}, { prompts: [], cancels: 0, created: 0, closed: 0 })
    opened.push(shim)
    for (const origin of ['http://127.0.0.1:9', undefined]) {
      const response = await sendLoopback(shim.port, {
        method: 'GET',
        path: '/missing',
        ...origin === undefined ? {} : { origin },
        headers: { authorization: `Bearer ${shim.secret}` },
      })
      expect(response.status).toBe(404)
    }
  })

  it('超限请求体在解析前返回 413', async () => {
    const shim = await openShim({}, { prompts: [], cancels: 0, created: 0, closed: 0 }, 32)
    opened.push(shim)
    const response = await chat(shim, { stream: true, model: 'default', messages: [{ role: 'user', content: 'x'.repeat(80) }] })
    expect(response.status).toBe(413)
    expect(response.body).toContain('request body too large')
  })

  it('拒绝非流式、缺模型和空消息', async () => {
    const shim = await openShim({}, { prompts: [], cancels: 0, created: 0, closed: 0 })
    opened.push(shim)
    const stopped = await chat(shim, { stream: false, model: 'default', messages: [{ role: 'user', content: 'hi' }] })
    expect(stopped.status).toBe(400)
    expect(stopped.body).toContain('only streaming is supported')
    const noModel = await chat(shim, { stream: true, messages: [{ role: 'user', content: 'hi' }] })
    expect(noModel.body).toContain('model is required')
    const empty = await chat(shim, { stream: true, model: 'default', messages: [{ role: 'user', content: '' }] })
    expect(empty.body).toContain('messages is required')
  })

  it('把思考和正文翻成 SSE，并在成功时不取消运行', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({
      events: [
        { type: 'thinking', text: '先想' },
        { type: 'assistant', text: '你好' },
      ],
    }, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'system', content: 'RULES' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(response.status).toBe(200)
    const events = frames(response.body)
    expect(events.at(-1)).toBe('[DONE]')
    const chunks = events.filter(event => event !== '[DONE]') as Array<{
      choices: [{ delta: { reasoning_content?: string, content?: string }, finish_reason: string | null }]
    }>
    expect(chunks[0]?.choices[0].delta.reasoning_content).toBe('先想')
    expect(chunks[1]?.choices[0].delta.content).toBe('你好')
    expect(chunks.at(-1)?.choices[0].finish_reason).toBe('stop')
    expect(recorded.prompts[0]).toContain('<system>\nRULES\n</system>')
    expect(recorded.prompts[0]?.indexOf('RULES')).toBeLessThan(recorded.prompts[0]?.indexOf('hello') ?? 0)
    expect(recorded.cancels).toBe(0)
    expect(recorded.closed).toBe(0)
  })

  it('预算不够时，发给 agent 的重建文本丢掉最旧的一轮', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({
      events: [{ type: 'assistant', text: 'ok' }],
    }, recorded, undefined, 20)
    opened.push(shim)
    await chat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'user', content: `OLD_MARKER_${'x'.repeat(200)}` },
        { role: 'user', content: 'NEW_MARKER_TEXT' },
      ],
    })
    expect(recorded.prompts[0]).not.toContain('OLD_MARKER_')
    expect(recorded.prompts[0]).toContain('NEW_MARKER_TEXT')
  })

  it('用量里的缓存读取不加进 prompt_tokens，零缓存也保留', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({
      events: [
        { type: 'assistant', text: 'ok' },
        {
          type: 'usage',
          usage: {
            inputTokens: 2038,
            outputTokens: 38,
            cacheReadTokens: 2032,
            cacheWriteTokens: 9,
            totalTokens: 9999,
          },
        },
      ],
    }, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    const finish = frames(response.body).filter(event => event !== '[DONE]').at(-1) as {
      usage?: {
        prompt_tokens: number
        completion_tokens: number
        total_tokens: number
        prompt_tokens_details: { cached_tokens: number }
      }
    }
    expect(finish.usage).toEqual({
      prompt_tokens: 2038,
      completion_tokens: 38,
      total_tokens: 2076,
      prompt_tokens_details: { cached_tokens: 2032 },
    })
    expect(JSON.stringify(finish.usage)).not.toContain('cache_write')
  })

  it('没有用量事件时不写 usage，零缓存仍然带上 cached_tokens', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({
      events: [{ type: 'assistant', text: 'ok' }],
      wait: {
        status: 'finished',
        usage: {
          inputTokens: 3,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 4,
        },
      },
    }, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    const finish = frames(response.body).filter(event => event !== '[DONE]').at(-1) as {
      usage?: { prompt_tokens_details: { cached_tokens: number } }
    }
    expect(finish.usage?.prompt_tokens_details.cached_tokens).toBe(0)
  })

  it.each([
    [7, { completion_tokens_details: { reasoning_tokens: 7 } }],
    [0, { completion_tokens_details: { reasoning_tokens: 0 } }],
    [undefined, {}],
    [-1, {}],
    [1.5, {}],
    [Number.MAX_SAFE_INTEGER + 1, {}],
    [13, {}],
  ] as const)('结束帧仅保留有效的 SDK 推理计数 %s，输入、输出和缓存不变', async (reasoningTokens, details) => {
    const usage = {
      inputTokens: 21,
      outputTokens: 12,
      cacheReadTokens: 16,
      cacheWriteTokens: 3,
      totalTokens: 33,
      ...reasoningTokens === undefined ? {} : { reasoningTokens },
    }
    const run = {
      async *stream() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }
      },
      async cancel() {},
      async wait() { return { status: 'finished', usage } },
    }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: createCursorSdkRuntime(() => ({
        Cursor: { models: { list: async () => [] } },
        Agent: {
          async create() {
            return { async send() { return run }, close() {} }
          },
        },
      })),
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready

    const response = await chat(shim, {
      stream: true, model: 'default', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(200)
    const chunks = frames(response.body)
    expect(chunks.at(-1)).toBe('[DONE]')
    expect(chunks.at(-2)).toMatchObject({
      choices: [{ finish_reason: 'stop' }],
    })
    expect(chunks.at(-2)).toHaveProperty('usage', {
      prompt_tokens: 21,
      completion_tokens: 12,
      total_tokens: 33,
      prompt_tokens_details: { cached_tokens: 16 },
      ...details,
    })
  })

  it('客户端断开时取消运行', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({
      events: [{ type: 'assistant', text: 'partial' }],
      hang: true,
    }, recorded)
    opened.push(shim)
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: shim.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          authorization: `Bearer ${shim.secret}`,
          'content-type': 'application/json',
        },
      }, (res) => {
        res.on('data', () => {
          req.destroy()
        })
        res.on('close', () => resolve())
        res.on('error', () => resolve())
      })
      req.on('error', () => resolve())
      req.on('close', () => resolve())
      req.write(JSON.stringify({
        stream: true,
        model: 'default',
        messages: [{ role: 'user', content: 'hi' }],
      }))
      req.end()
      const timer = setTimeout(() => reject(new Error('abort timed out')), 2000)
      req.on('close', () => clearTimeout(timer))
    })
    await viWait(recorded)
    expect(recorded.cancels).toBeGreaterThan(0)
    expect(recorded.closed).toBe(1)
  })

  it('没有 Key 时不创建 agent，认证、额度、模型和超时都用固定句子', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const missing = createCursorShim({
      resolveApiKey: async () => undefined,
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
    })
    opened.push(missing)
    await missing.ready
    const denied = await chat(missing, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(denied.status).toBe(401)
    expect(JSON.parse(denied.body)).toEqual({
      error: { message: 'api key is not configured', code: 'missing_api_key', type: 'cursor_error' },
    })
    expect(recorded.created).toBe(0)

    const cases = [
      { fail: { name: 'AuthenticationError', status: 401, message: 'raw key path' }, status: 401, text: 'invalid api key' },
      { fail: { name: 'RateLimitError', status: 429, message: 'slow down' }, status: 429, text: 'quota exceeded' },
      { fail: { name: 'ConfigurationError', message: 'unknown model composer' }, status: 404, text: 'model not found' },
      { fail: { code: 'ETIMEDOUT', message: 'socket hung up at /Users/someone/key' }, status: 408, text: 'request timeout' },
      { fail: { message: 'not logged in' }, status: 401, text: 'invalid api key' },
      { fail: { message: 'usage limits exceeded' }, status: 429, text: 'quota exceeded' },
      { fail: { code: 'connection_stalled', message: 'Connection stalled at /Users/someone/key' }, status: 408, text: 'request timeout' },
      { fail: { message: '[connection_stalled] Connection stalled' }, status: 408, text: 'request timeout' },
    ]
    for (const item of cases) {
      const local: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
      const shim = await openShim({ fail: item.fail }, local)
      opened.push(shim)
      const response = await chat(shim, {
        stream: true,
        model: 'default',
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(response.status).toBe(item.status)
      expect(response.body).toContain(item.text)
      expect(response.body).not.toContain('someone')
      expect(response.body).not.toMatch(/\b5\d\d\b/)
    }
  })

  it.each<{ stage: string, script: Script }>([
    {
      stage: '创建异常',
      script: { fail: { name: 'UnknownAgentError', status: 502, message: 'Model not available This model provider is not supported in your region. crsr_test_key' } },
    },
    {
      stage: '带认证状态的地区拒绝',
      script: { fail: { name: 'AuthenticationError', status: 403, message: 'This model provider is not supported in your region. crsr_test_key' } },
    },
    {
      stage: '流状态失败',
      script: { events: [{ type: 'status', status: 'error', message: 'Model not available This model provider is not supported in your region. crsr_test_key' }] },
    },
    {
      stage: '运行结束失败',
      script: { wait: { status: 'error', errorMessage: 'Model not available This model provider is not supported in your region. crsr_test_key' } },
    },
    {
      stage: '地区状态后终态缺少明细',
      script: {
        events: [{ type: 'status', status: 'error', message: 'This model provider is not supported in your region.' }],
        wait: { status: 'error' },
      },
    },
    {
      stage: '地区状态后终态只有通用错误',
      script: {
        events: [{ type: 'status', status: 'error', message: 'This model provider is not supported in your region.' }],
        wait: { status: 'error', errorMessage: '[unknown] [unavailable]' },
      },
    },
  ])('模型地区限制在$stage时返回明确的请求错误，不重试 Key', async ({ script }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim(script, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toEqual({
      error: {
        message: 'This model provider is not supported in your region.',
        code: 'model_region_unavailable',
        type: 'cursor_error',
      },
    })
    expect(recorded.created).toBe(1)
    expect(response.body).not.toContain('crsr_test_key')
  })

  it.each<{ stage: string, script: Script }>([
    {
      stage: '创建异常',
      script: { fail: { status: 403, message: 'Request blocked by Anthropic' } },
    },
    {
      stage: '流状态后通用终态',
      script: {
        events: [{ type: 'status', status: 'error', message: 'Request blocked by Anthropic' }],
        wait: { status: 'error', errorMessage: '[unknown] [unavailable]' },
      },
    },
    {
      stage: '运行结束失败',
      script: { wait: { status: 'error', errorMessage: 'Request blocked by Anthropic' } },
    },
  ])('内容审核拒绝在$stage时不误报 Key 无效或服务器故障', async ({ script }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim(script, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body).error.code).toBe('content_policy_violation')
    expect(response.body).toContain('Anthropic')
    expect(recorded.created).toBe(1)
  })

  it('只有网络 blocked 而没有审核依据时，不推断为内容拒绝', async () => {
    const shim = await openShim({ fail: new Error('Connection blocked by firewall') }, {
      prompts: [], cancels: 0, created: 0, closed: 0,
    })
    opened.push(shim)
    const response = await chat(shim, {
      stream: true, model: 'default', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(502)
    expect(JSON.parse(response.body).error.code).toBe('upstream_error')
  })

  it('只有 unavailable 而没有地区信息时，不推断为模型地区限制', async () => {
    const shim = await openShim({
      wait: { status: 'error', errorMessage: '[unknown] [unavailable]' },
    }, { prompts: [], cancels: 0, created: 0, closed: 0 })
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(502)
    expect(JSON.parse(response.body).error.code).toBe('upstream_error')
  })

  it.each<{ stage: string, script: Script }>([
    {
      stage: '独立错误码',
      script: { wait: { status: 'error', errorCode: 'connection_stalled' } },
    },
    {
      stage: '流状态失败',
      script: { events: [{ type: 'status', status: 'ERROR', message: 'Connection stalled' }] },
    },
    {
      stage: '带前缀的运行错误',
      script: { wait: { status: 'error', errorMessage: '[connection_stalled] Connection stalled' } },
    },
  ])('连接中断在$stage时返回超时且不泄露原文', async ({ script }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim(script, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(408)
    expect(JSON.parse(response.body)).toEqual({
      error: { message: 'request timeout', code: 'timeout', type: 'cursor_error' },
    })
    expect(response.body).not.toContain('someone')
    expect(response.body).not.toContain('Connection stalled')
    expect(response.body).not.toContain('connection_stalled')
  })

  it.each([
    { stage: '随后流抛出通用异常', script: { events: [{ type: 'status', status: 'ERROR', message: 'Connection stalled' }], streamThrow: new Error('upstream failed') } },
    { stage: '随后 wait 抛出通用异常', script: { events: [{ type: 'status', status: 'ERROR', message: 'Connection stalled' }], waitThrow: new Error('cursor run failed') } },
  ] as const)('连接中断$stage后仍保持超时分类', async ({ script }) => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim(script, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(408)
    expect(JSON.parse(response.body)).toEqual({
      error: { message: 'request timeout', code: 'timeout', type: 'cursor_error' },
    })
  })

  it('流已经开始后的失败把状态码写进 finish_reason', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = await openShim({
      events: [
        { type: 'assistant', text: '部分' },
        { type: 'status', status: 'error', message: 'request timeout talking to upstream' },
      ],
    }, recorded)
    opened.push(shim)
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    const finish = frames(response.body).filter(event => event !== '[DONE]').at(-1) as {
      choices: [{ finish_reason: string }]
    }
    expect(finish.choices[0].finish_reason).toBe('408 request timeout')
  })

  it('运行被取消时按正常结束，额度错误仍带上错误名', async () => {
    const cancelled = await openShim({
      events: [{ type: 'assistant', text: '部分' }],
      wait: { status: 'cancelled' },
    }, { prompts: [], cancels: 0, created: 0, closed: 0 })
    opened.push(cancelled)
    const cancelResponse = await chat(cancelled, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    const cancelFinish = frames(cancelResponse.body).filter(event => event !== '[DONE]').at(-1) as {
      choices: [{ finish_reason: string }]
    }
    expect(cancelFinish.choices[0].finish_reason).toBe('stop')

    const quota = await openShim({
      events: [{ type: 'assistant', text: '部分' }],
      wait: {
        status: 'error',
        errorName: 'RateLimitError',
        errorMessage: 'usage limits exceeded',
      },
    }, { prompts: [], cancels: 0, created: 0, closed: 0 })
    opened.push(quota)
    const quotaResponse = await chat(quota, {
      stream: true,
      model: 'default',
      messages: [{ role: 'user', content: 'hi' }],
    })
    const quotaFinish = frames(quotaResponse.body).filter(event => event !== '[DONE]').at(-1) as {
      choices: [{ finish_reason: string }]
    }
    expect(quotaFinish.choices[0].finish_reason).toBe('429 quota exceeded')
  })

  it('支持图片的模型会把最新一张图交给本地 agent', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, sent: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'composer-2.5',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '旧图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
          ],
        },
        { role: 'assistant', content: '看到了' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请解释这张图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,bbbb' } },
          ],
        },
      ],
    })
    expect(response.status).toBe(200)
    expect(recorded.prompts[0]).toContain('请解释这张图')
    expect(recorded.sent?.[0]).toEqual({
      text: recorded.prompts[0],
      images: [{ data: 'bbbb', mimeType: 'image/png' }],
    })
  })

  it('纯文字追问不会再次发送上一轮的图片', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, sent: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'composer-2.5',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看这张图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } },
          ],
        },
        { role: 'assistant', content: '看到了' },
        { role: 'user', content: '继续用文字说明' },
      ],
    })
    expect(response.status).toBe(200)
    expect(recorded.sent?.[0]).toBe(recorded.prompts[0])
    expect(recorded.prompts[0]).toContain('继续用文字说明')
    expect(recorded.prompts[0]).not.toContain('aaaa')
  })

  it('本地 agent 不接受 URL 图片，请求在创建 agent 之前被拒绝', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, sent: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'composer-2.5',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '请解释这张图' },
          { type: 'image_url', image_url: { url: 'https://example.test/pic.png' } },
        ],
      }],
    })
    expect(response.status).toBe(400)
    expect(response.body).toContain('url images are not supported')
    expect(recorded.created).toBe(0)
  })

  it('只有图片、没有文字时，仍然把这张图交给本地 agent', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, sent: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'composer-2.5',
      messages: [{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,cccc' } }],
      }],
    })
    expect(response.status).toBe(200)
    expect(recorded.sent?.[0]).toEqual({
      text: '',
      images: [{ data: 'cccc', mimeType: 'image/png' }],
    })
  })

  it('不支持图片的模型收到图片时直接拒绝，并且不创建 agent', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, sent: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => false,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '请解释这张图' },
          { type: 'image_url', image_url: { url: 'https://example.test/pic.png' } },
        ],
      }],
    })
    expect(response.status).toBe(400)
    expect(recorded.created).toBe(0)
  })

  it('把目录选好的参数交给本地 agent', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, models: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      modelSelection: (modelId, request) => ({
        id: modelId,
        params: [
          { id: 'context', value: '1m' },
          { id: 'effort', value: request.reasoningEffort ?? 'low' },
          { id: 'fast', value: 'true' },
        ],
        maxMode: true,
      }),
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'composer-2.5',
      reasoning_effort: 'high',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(200)
    expect(recorded.models).toEqual([{
      id: 'composer-2.5',
      params: [
        { id: 'context', value: '1m' },
        { id: 'effort', value: 'high' },
        { id: 'fast', value: 'true' },
      ],
      maxMode: true,
    }])
  })

  it('只属于 Max 的思考档不会经目录接缝发给本地 agent', async () => {
    const catalog = new CursorCatalog()
    catalog.setSettings({
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['thinker'],
      thinkingByModel: { thinker: 'high' },
    })
    await catalog.refresh('crsr_test_key', {
      async listCatalog() {
        return [{
          id: 'thinker',
          parameters: [{ id: 'effort', values: [{ value: 'low' }, { value: 'high' }] }],
          variants: [
            { isDefault: true, params: [{ id: 'effort', value: 'low' }] },
            { isMaxMode: true, params: [{ id: 'effort', value: 'high' }] },
          ],
        }]
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, models: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: modelId => catalog.contextTokens(modelId),
      modelSelection: (modelId, request) => catalog.selectionFor(modelId, request.reasoningEffort),
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'thinker',
      reasoning_effort: 'high',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(200)
    expect(recorded.models?.[0]?.params).toEqual([{ id: 'effort', value: 'low' }])
    expect(recorded.models?.[0]?.maxMode).toBeUndefined()
  })

  it('已保存的 fast 转为仅限 Max 后，关闭 Max 时拒绝对话，恢复默认后可以请求 high', async () => {
    const catalog = new CursorCatalog()
    const settings = emptyModelSettings()
    catalog.setSettings({ ...settings, paramsByModel: { default: { fast: 'on' } } })
    await catalog.refresh('crsr_test_key', {
      async listCatalog() { return [thinkingWithMaxFast] },
      async createLocalAgent() { throw new Error('unused') },
    })
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, models: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: modelId => catalog.contextTokens(modelId),
      modelSelection: (modelId, request) => catalog.selectionFor(modelId, request.reasoningEffort),
    })
    opened.push(shim)
    await shim.ready
    const request = { stream: true, model: 'default', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] }

    expect(catalog.current()[0]?.thinkingLevelMap?.high ?? null).toBeNull()
    const rejected = await chat(shim, request)
    expect(rejected.status).toBe(400)
    expect(rejected.body).toContain('model parameters need Max')
    expect(recorded.models).toEqual([])

    catalog.setSettings(settings)
    expect(catalog.current()[0]?.thinkingLevelMap?.high).toBe('high')
    expect((await chat(shim, request)).status).toBe(200)
    expect(recorded.models?.at(-1)).toEqual({
      id: 'default', params: [{ id: 'effort', value: 'high' }, { id: 'fast', value: 'off' }],
    })
  })

  it.each([false, true])('本地 agent 只收到声明过的上下文和思考组合（Max：%s）', async maxOn => {
    const catalog = new CursorCatalog()
    const settings = {
      ...emptyModelSettings(),
      maxModeModelIds: maxOn ? ['default'] : [],
    }
    catalog.setSettings(settings)
    await catalog.refresh('crsr_test_key', {
      async listCatalog() { return [variantOnlyThinkingModel] },
      async createLocalAgent() { throw new Error('unused') },
    })
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, models: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: modelId => catalog.contextTokens(modelId),
      modelSelection: (modelId, request) => catalog.selectionFor(modelId, request.reasoningEffort),
    })
    opened.push(shim)
    await shim.ready
    const request = { stream: true, model: 'default', messages: [{ role: 'user', content: 'hi' }] }

    const invalidRequest = await chat(shim, { ...request, reasoning_effort: 'high' })
    expect(invalidRequest.status).toBe(400)
    expect(invalidRequest.body).toContain('model thinking combination is not declared')
    expect(recorded.models).toEqual([])
    catalog.setSettings({ ...settings, thinkingByModel: { default: 'high' } })
    expect((await chat(shim, request)).status).toBe(400)
    expect(recorded.models).toEqual([])

    catalog.setSettings(settings)
    expect((await chat(shim, { ...request, reasoning_effort: 'low' })).status).toBe(200)
    catalog.setSettings({ ...settings, contextByModel: { default: '200k' } })
    expect((await chat(shim, request)).status).toBe(200)
    const mode = maxOn ? { maxMode: true } : {}
    expect(recorded.models).toEqual([
      { id: 'default', params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'low' }], ...mode },
      { id: 'default', params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }], ...mode },
    ])
  })

  it('已保存的 1m 和 speed=on 会原样发给本地 agent，不带上会打开 Max 的固定参数', async () => {
    const catalog = new CursorCatalog()
    catalog.setSettings({
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['fixed-speed'],
      contextByModel: { 'fixed-speed': '1m' },
      paramsByModel: { 'fixed-speed': { speed: 'on' } },
    })
    await catalog.refresh('crsr_test_key', {
      async listCatalog() {
        return [{
          id: 'fixed-speed',
          parameters: [
            { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
            { id: 'fixed', values: [{ value: 'on' }] },
            { id: 'speed', values: [{ value: 'off' }, { value: 'on' }] },
          ],
          variants: [
            { isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'fixed', value: 'on' }, { id: 'speed', value: 'off' }] },
            { params: [{ id: 'context', value: '1m' }, { id: 'speed', value: 'on' }] },
            { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'speed', value: 'on' }, { id: 'fixed', value: 'on' }] },
          ],
        }]
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, models: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: modelId => catalog.contextTokens(modelId),
      modelSelection: (modelId, request) => catalog.selectionFor(modelId, request.reasoningEffort),
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'fixed-speed',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(200)
    expect(recorded.created).toBe(1)
    expect(recorded.models?.[0]?.maxMode).toBeUndefined()
    expect(recorded.models?.[0]?.params).toEqual([
      { id: 'context', value: '1m' },
      { id: 'speed', value: 'on' },
    ])
  })

  it('已保存的参数合起来只会打开 Max 时，对话拒绝而不是改成另一套再成功', async () => {
    const catalog = new CursorCatalog()
    catalog.setSettings({
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['combo-think'],
      contextByModel: { 'combo-think': '1m' },
      thinkingByModel: { 'combo-think': 'high' },
    })
    await catalog.refresh('crsr_test_key', {
      async listCatalog() {
        return [{
          id: 'combo-think',
          parameters: [
            { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
            { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] },
          ],
          variants: [
            { isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'low' }] },
            { params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }] },
            { params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'low' }] },
            { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'high' }] },
          ],
        }]
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0, models: [] }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: modelId => catalog.contextTokens(modelId),
      modelSelection: (modelId, request) => catalog.selectionFor(modelId, request.reasoningEffort),
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'combo-think',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(response.status).toBe(400)
    expect(response.body).toContain('model parameters need Max')
    expect(recorded.created).toBe(0)
  })

  it('正文旁边的无效图片不会被当成纯文本成功', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '请解释这张图' },
          { type: 'image_url', image_url: { url: 'not-a-picture' } },
        ],
      }],
    })
    expect(response.status).toBe(400)
    expect(response.body).toContain('image could not be read')
    expect(recorded.created).toBe(0)
  })

  it('畸形 base64 图片不会被当成可用图片', async () => {
    const recorded: Recorded = { prompts: [], cancels: 0, created: 0, closed: 0 }
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: scriptedRuntime({}, recorded),
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const response = await chat(shim, {
      stream: true,
      model: 'default',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '请解释这张图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,=' } },
        ],
      }],
    })
    expect(response.status).toBe(400)
    expect(response.body).toContain('image could not be read')
    expect(recorded.created).toBe(0)
  })

  it('连接地址只接受回环', () => {
    expect(remoteIsLoopback('127.0.0.1')).toBe(true)
    expect(remoteIsLoopback('::1')).toBe(true)
    expect(remoteIsLoopback('::ffff:127.0.0.1')).toBe(true)
    expect(remoteIsLoopback('192.0.2.1')).toBe(false)
    expect(remoteIsLoopback(undefined)).toBe(false)
  })
})

async function viWait(recorded: Recorded): Promise<void> {
  const started = Date.now()
  while (recorded.closed === 0) {
    if (Date.now() - started > 2000) throw new Error('agent was not closed')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
