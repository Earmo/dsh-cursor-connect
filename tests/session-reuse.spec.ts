import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { CursorChatRuntime, CursorLocalAgent, CursorModelSelection, CursorPrompt, CursorRunHandle, CursorRunResult, CursorUsage } from '../src/chat-runtime.ts'
import type { TimeoutClock } from '../src/mcp-bridge.ts'
import { DEFAULT_IDLE_RELEASE_MS, MAX_INCREMENTAL_SENDS } from '../src/session-pool.ts'
import { createCursorShim, type CursorShim } from '../src/shim.ts'
import { IMAGE_OMITTED_FROM_TRANSCRIPT } from '../src/transcript.ts'
import { sendLoopback } from './loopback-request.ts'

interface Step {
  text?: string
  wait?: CursorRunResult
  throwSend?: unknown
  /** 先交出已有正文，再抛出。用来区分还没输出和已经输出。 */
  throwStream?: unknown
  throwWait?: unknown
  usage?: CursorUsage
  /** 这一轮里 Cursor 自己压缩了上下文。 */
  summary?: boolean
}

interface Recorded {
  prompts: string[]
  sent: unknown[]
  created: number
  closed: number
  cancels: number
  models?: CursorModelSelection[]
  agents?: string[]
}

function scriptedSends(recorded: Recorded, steps: readonly Step[]): CursorChatRuntime {
  let cursor = 0
  return {
    async listCatalog() { return [] },
    async createLocalAgent(input): Promise<CursorLocalAgent> {
      recorded.created += 1
      recorded.models?.push(input.model)
      const label = `agent-${recorded.created}`
      const agent: CursorLocalAgent = {
        async send(prompt: string | CursorPrompt): Promise<CursorRunHandle> {
          const step = steps[cursor] ?? {}
          cursor += 1
          const text = typeof prompt === 'string' ? prompt : prompt.text
          recorded.prompts.push(text)
          recorded.sent.push(prompt)
          recorded.agents?.push(label)
          if (step.throwSend !== undefined) throw step.throwSend
          const run: CursorRunHandle = {
            async *stream() {
              if (step.usage !== undefined) yield { type: 'usage', usage: step.usage }
              if (step.text !== undefined && step.text !== '') yield { type: 'assistant', text: step.text }
              if (step.summary === true) yield { type: 'summary' }
              if (step.throwStream !== undefined) throw step.throwStream
            },
            async cancel() {
              recorded.cancels += 1
            },
            async wait() {
              if (step.throwWait !== undefined) throw step.throwWait
              return step.wait ?? { status: 'finished' }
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

async function openShim(
  recorded: Recorded,
  steps: readonly Step[],
  options?: {
    timeoutClock?: TimeoutClock
    supportsImages?: boolean
    cancelDeadlineMs?: number
    modelSelection?: (modelId: string, request: { reasoningEffort?: string }) => CursorModelSelection
  },
): Promise<CursorShim> {
  const shim = createCursorShim({
    resolveApiKey: async () => 'crsr_test_key',
    runtime: scriptedSends(recorded, steps),
    contextTokens: () => 200_000,
    ...options?.timeoutClock === undefined ? {} : { timeoutClock: options.timeoutClock },
    ...options?.supportsImages === undefined ? {} : { supportsImages: () => options.supportsImages === true },
    ...options?.cancelDeadlineMs === undefined ? {} : { cancelDeadlineMs: options.cancelDeadlineMs },
    ...options?.modelSelection === undefined ? {} : { modelSelection: options.modelSelection },
  })
  await shim.ready
  return shim
}

function chat(
  shim: CursorShim,
  messages: readonly unknown[],
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return sendLoopback(shim.port, {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      authorization: `Bearer ${shim.secret}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ stream: true, model: 'default', messages, ...extra }),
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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

async function waitUntil(ready: () => boolean): Promise<void> {
  const started = Date.now()
  while (!ready()) {
    if (Date.now() - started > 2000) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const png = (payload: string) => ({
  type: 'image_url',
  image_url: { url: `data:image/png;base64,${payload}` },
})

describe('会话复用', () => {
  const opened: CursorShim[] = []

  afterEach(async () => {
    const closing = opened.splice(0)
    await Promise.all(closing.map(shim => shim.close()))
  })

  it('只追加一条用户消息时复用同一个 agent，并且只发送这句增量', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'first-reply' }, { text: 'second-reply' }])
    opened.push(shim)

    const first = await chat(shim, [
      { role: 'system', content: 'RULES' },
      { role: 'user', content: 'alpha' },
    ])
    expect(textOf(frames(first.body))).toBe('first-reply')
    expect(recorded.created).toBe(1)
    expect(recorded.closed).toBe(0)
    expect(recorded.prompts[0]).toContain('RULES')
    expect(recorded.prompts[0]).toContain('alpha')

    const second = await chat(shim, [
      { role: 'system', content: 'RULES' },
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'first-reply' },
      { role: 'user', content: 'beta' },
    ])
    expect(textOf(frames(second.body))).toBe('second-reply')
    expect(recorded.created).toBe(1)
    expect(recorded.prompts[1]).toBe('[User]\nbeta')
    expect(recorded.prompts[1]).not.toContain('alpha')
    expect(recorded.prompts[1]).not.toContain('RULES')
  })

  it('助手原文字面标签不会生成消息编号说明', async () => {
    const literal = `<${'acp'} tokens="12" type="text">m00042</${'acp'}>\nexample`
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: literal }, { text: 'next-reply' }])
    opened.push(shim)
    const initial = [{ role: 'user', content: 'show an annotation example' }]
    await chat(shim, initial)
    await chat(shim, [
      ...initial,
      { role: 'assistant', content: literal },
      { role: 'user', content: 'continue' },
    ])
    expect(recorded.created).toBe(1)
    expect(recorded.prompts[1]).toBe('[User]\ncontinue')
  })

  it('历史中的字面 ACP 标签属性被修改时必须重建', async () => {
    const literal = (tokens: string): string => `<${'acp'} tokens="${tokens}" type="text">m00042</${'acp'}>\nexample`
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'first-reply' }, { text: 'next-reply' }])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: literal('12') }])
    await chat(shim, [
      { role: 'user', content: literal('13') },
      { role: 'assistant', content: 'first-reply' },
      { role: 'user', content: 'continue' },
    ])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain(literal('13'))
  })

  it('ACP 标注随历史回传时复用 agent，增量提示保留消息编号', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'first-reply' }, { text: 'second-reply' }, { text: 'third-reply' }])
    opened.push(shim)
    const annotate = (id: string, text: string, tokens = '12'): string =>
      `<${'acp'} tokens="${tokens}" type="text" time="2026-01-01 12:00:00">${id}</${'acp'}>\n${text}`
    const initial = [{ role: 'user', content: annotate('m00001', 'alpha') }]
    const headers = { 'x-session-id': 'session-acp' }
    await chat(shim, initial, {}, headers)
    const history = [
      ...initial,
      { role: 'assistant', content: annotate('m00002', 'first-reply') },
      { role: 'user', content: annotate('m00003', 'beta') },
    ]
    const second = await chat(shim, history, {}, headers)
    expect(textOf(frames(second.body))).toBe('second-reply')
    expect(recorded.created).toBe(1)
    expect(recorded.prompts[1]).toContain(annotate('m00003', 'beta'))
    expect(recorded.prompts[1]).toContain('Preceding assistant text block 1: m00002')
    expect(recorded.prompts[1]).not.toContain('first-reply')
    expect(recorded.prompts[1]).not.toContain('alpha')

    const third = await chat(shim, [
      { role: 'user', content: annotate('m00001', 'alpha') },
      ...history.slice(1),
      { role: 'assistant', content: annotate('m00004', 'second-reply') },
      { role: 'user', content: annotate('m00005', 'gamma') },
    ], {}, headers)
    expect(textOf(frames(third.body))).toBe('third-reply')
    expect(recorded.created).toBe(1)
    expect(recorded.cancels).toBe(0)
    expect(recorded.closed).toBe(0)
    expect(recorded.prompts[2]).toContain(annotate('m00005', 'gamma'))
    expect(recorded.prompts[2]).toContain('Preceding assistant text block 1: m00004')
    expect(recorded.prompts[2]).not.toContain('Preceding assistant text block 1: m00002')
  })

  it.each([
    { change: '消息重新编号', nextId: 'm00101', nextText: 'alpha' },
    { change: '正文改写', nextId: 'm00001', nextText: 'alpha edited' },
    { change: '历史压缩替换', nextId: 'm00001', nextText: 'Summary of earlier conversation: finished reading notes' },
  ])('ACP 标注下$change仍重建并保留新内容', async ({ nextId, nextText }) => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'rebuilt' }])
    opened.push(shim)
    const annotate = (id: string, text: string): string => `<${'acp'} tokens="12" type="text">${id}</${'acp'}>\n${text}`
    const headers = { 'x-session-id': 'session-acp' }
    await chat(shim, [{ role: 'user', content: annotate('m00001', 'alpha') }], {}, headers)
    const next = await chat(shim, [
      { role: 'user', content: annotate(nextId, nextText) },
      { role: 'assistant', content: annotate('m00002', 'one') },
      { role: 'user', content: annotate('m00003', 'beta') },
    ], {}, headers)
    expect(textOf(frames(next.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain(annotate(nextId, nextText))
    expect(recorded.prompts[1]).toContain(annotate('m00002', 'one'))
  })

  it('系统提示词变了就重建，并把新的提示词写进完整对话', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'two' }])
    opened.push(shim)
    await chat(shim, [
      { role: 'system', content: 'RULES' },
      { role: 'user', content: 'alpha' },
    ])
    await chat(shim, [
      { role: 'system', content: 'OTHER' },
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'beta' },
    ])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('OTHER')
    expect(recorded.prompts[1]).toContain('alpha')
    expect(recorded.prompts[1]).toContain('beta')
    expect(recorded.prompts[1]).not.toContain('RULES')
  })

  it('历史被改短或改写时重建，不把旧会话上的增量当成当前上下文', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'two' }, { text: 'three' }])
    opened.push(shim)
    await chat(shim, [
      { role: 'user', content: 'keep-me' },
      { role: 'user', content: 'drop-me' },
    ])
    await chat(shim, [{ role: 'user', content: 'keep-me' }])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('keep-me')
    expect(recorded.prompts[1]).not.toContain('drop-me')

    await chat(shim, [
      { role: 'user', content: 'keep-me-edited' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'next' },
    ])
    expect(recorded.created).toBe(3)
    expect(recorded.prompts[2]).toContain('keep-me-edited')
    expect(recorded.prompts[2]).toContain('next')
  })

  it('没有挂起调用时，历史开头插入消息也会用完整对话重建', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'rebuilt' }])
    opened.push(shim)
    const headers = { 'x-session-id': 'session-a' }
    const history = [{ role: 'user', content: 'original question' }]
    await chat(shim, history, {}, headers)

    const response = await chat(shim, [
      { role: 'user', content: 'added context' },
      ...history,
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'follow-up question' },
    ], {}, headers)

    expect(textOf(frames(response.body))).toBe('rebuilt')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toBe([
      '[User]\nadded context',
      '[User]\noriginal question',
      '[Assistant]\none',
      '[User]\nfollow-up question',
    ].join('\n\n'))
  })

  it('出现分支摘要或压缩摘要时重建，摘要留在完整对话里', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'branched' }, { text: 'packed' }])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'alpha' }])
    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'one' },
      { role: 'branchSummary', content: 'switched to the other branch' },
      { role: 'user', content: 'beta' },
    ])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('switched to the other branch')
    expect(recorded.prompts[1]).toContain('beta')

    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'branched' },
      { role: 'compactionSummary', content: 'packed history' },
      { role: 'user', content: 'gamma' },
    ])
    expect(recorded.created).toBe(3)
    expect(recorded.prompts[2]).toContain('packed history')
    expect(recorded.prompts[2]).toContain('gamma')
  })

  it('每 20 次增量发送之后，下一次用完整对话重建', async () => {
    const steps = Array.from({ length: MAX_INCREMENTAL_SENDS + 2 }, (_, index) => ({ text: `reply-${index}` }))
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, steps)
    opened.push(shim)
    let history: Array<{ role: string, content: string }> = [{ role: 'user', content: 'seed' }]
    for (let turn = 0; turn <= MAX_INCREMENTAL_SENDS + 1; turn += 1) {
      const response = await chat(shim, history)
      expect(response.status).toBe(200)
      const reply = textOf(frames(response.body))
      const prompt = recorded.prompts.at(-1) ?? ''
      if (turn === 0) {
        expect(recorded.created).toBe(1)
        expect(prompt).toContain('seed')
      } else if (turn <= MAX_INCREMENTAL_SENDS) {
        expect(recorded.created).toBe(1)
        expect(prompt).toBe(`[User]\nmore-${turn}`)
      } else {
        expect(recorded.created).toBe(2)
        expect(prompt).toContain('seed')
        expect(prompt).toContain(`more-${turn}`)
        expect(prompt).not.toBe(`[User]\nmore-${turn}`)
      }
      history = [...history, { role: 'assistant', content: reply }, { role: 'user', content: `more-${turn + 1}` }]
    }
  })

  it('答完后空闲五分钟就释放，下一次重新发送完整对话', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'two' }], { timeoutClock: clock })
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'alpha' }])
    expect(recorded.closed).toBe(0)
    clock.advance(DEFAULT_IDLE_RELEASE_MS - 1)
    expect(recorded.closed).toBe(0)
    clock.advance(1)
    await waitUntil(() => recorded.closed === 1)

    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'beta' },
    ])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('alpha')
    expect(recorded.prompts[1]).toContain('beta')
  })

  it('并行的两段对话各自使用自己的 agent，后续增量不会串上下文', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [
      { text: 'ok' },
      { text: 'ok' },
      { text: 'ok' },
      { text: 'ok' },
    ])
    opened.push(shim)
    const [alpha, beta] = await Promise.all([
      chat(shim, [{ role: 'user', content: 'ALPHA' }]),
      chat(shim, [{ role: 'user', content: 'BETA' }]),
    ])
    expect(textOf(frames(alpha.body))).toBe('ok')
    expect(textOf(frames(beta.body))).toBe('ok')
    expect(recorded.created).toBe(2)
    const firstPrompts = recorded.prompts.slice(0, 2)
    expect(firstPrompts.some(prompt => prompt.includes('ALPHA'))).toBe(true)
    expect(firstPrompts.some(prompt => prompt.includes('BETA'))).toBe(true)

    await chat(shim, [
      { role: 'user', content: 'ALPHA' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'alpha-next' },
    ])
    await chat(shim, [
      { role: 'user', content: 'BETA' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'beta-next' },
    ])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[2]).toBe('[User]\nalpha-next')
    expect(recorded.prompts[3]).toBe('[User]\nbeta-next')
    expect(recorded.prompts[2]).not.toContain('BETA')
    expect(recorded.prompts[3]).not.toContain('ALPHA')
  })

  it('同一段历史上的两个并行追问不会共用同一次增量发送', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'one' }, { text: 'left' }, { text: 'right' }])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'ALPHA' }])
    const [left, right] = await Promise.all([
      chat(shim, [
        { role: 'user', content: 'ALPHA' },
        { role: 'assistant', content: 'one' },
        { role: 'user', content: 'LEFT' },
      ]),
      chat(shim, [
        { role: 'user', content: 'ALPHA' },
        { role: 'assistant', content: 'one' },
        { role: 'user', content: 'RIGHT' },
      ]),
    ])
    expect(textOf(frames(left.body))).not.toBe('')
    expect(textOf(frames(right.body))).not.toBe('')
    expect(recorded.created).toBe(2)
    const followUps = recorded.prompts.slice(1)
    expect(followUps.some(prompt => prompt === '[User]\nLEFT' || prompt === '[User]\nRIGHT')).toBe(true)
    expect(followUps.some(prompt => prompt.includes('ALPHA'))).toBe(true)
    expect(followUps.some(prompt => prompt.includes('LEFT') && prompt.includes('RIGHT'))).toBe(false)
  })

  it('认证失败先重建一次完整对话，第二次仍失败才报 Key 无效', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [
      { text: 'one' },
      { wait: { status: 'error', errorStatus: 401, errorMessage: 'stale session' } },
      { text: 'recovered' },
    ])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'remember-this' }])
    const recovered = await chat(shim, [
      { role: 'user', content: 'remember-this' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'continue' },
    ])
    expect(recovered.status).toBe(200)
    expect(textOf(frames(recovered.body))).toBe('recovered')
    expect(recorded.created).toBe(2)
    expect(recorded.prompts.at(-1)).toContain('remember-this')
    expect(recorded.prompts.at(-1)).toContain('continue')

    const again: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const failing = await openShim(again, [
      { wait: { status: 'error', errorStatus: 401, errorMessage: 'nope' } },
      { wait: { status: 'error', errorName: 'AuthenticationError', errorStatus: 401, errorMessage: 'still nope' } },
    ])
    opened.push(failing)
    const denied = await chat(failing, [{ role: 'user', content: 'hello' }])
    expect(denied.status).toBe(401)
    expect(denied.body).toContain('invalid api key')
    expect(denied.body).not.toContain('still nope')
    expect(again.created).toBe(2)

    const stale: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const reused = await openShim(stale, [
      { text: 'one' },
      { wait: { status: 'error', errorStatus: 401, errorMessage: 'stale session' } },
      { wait: { status: 'error', errorStatus: 401, errorMessage: 'still stale' } },
    ])
    opened.push(reused)
    await chat(reused, [{ role: 'user', content: 'remember-this' }])
    const staleDenied = await chat(reused, [
      { role: 'user', content: 'remember-this' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'continue' },
    ])
    expect(staleDenied.status).toBe(401)
    expect(staleDenied.body).toContain('invalid api key')
    expect(staleDenied.body).not.toContain('still stale')
    expect(stale.created).toBe(2)

    const quotaRecorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const quota = await openShim(quotaRecorded, [
      { wait: { status: 'error', errorStatus: 429, errorMessage: 'slow down' } },
    ])
    opened.push(quota)
    const limited = await chat(quota, [{ role: 'user', content: 'hello' }])
    expect(limited.status).toBe(429)
    expect(limited.body).toContain('quota exceeded')
    expect(quotaRecorded.created).toBe(1)
  })

  it('只把最新一条用户消息里的图片发给模型，更早的图片在转写里用占位说明代替', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{ text: 'seen' }, { text: 'next' }], { supportsImages: true })
    opened.push(shim)
    const first = await chat(shim, [
      { role: 'user', content: [{ type: 'text', text: '旧图' }, png('aaaa')] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: [{ type: 'text', text: '新图' }, png('bbbb')] },
    ])
    expect(first.status).toBe(200)
    expect(recorded.prompts[0]).toContain('旧图')
    expect(recorded.prompts[0]).toContain(IMAGE_OMITTED_FROM_TRANSCRIPT)
    expect(recorded.prompts[0]).not.toContain('aaaa')
    expect(recorded.prompts[0]).not.toContain('bbbb')
    expect(recorded.sent[0]).toEqual({
      text: recorded.prompts[0],
      images: [{ data: 'bbbb', mimeType: 'image/png' }],
    })

    await chat(shim, [
      { role: 'user', content: [{ type: 'text', text: '旧图' }, png('aaaa')] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: [{ type: 'text', text: '新图' }, png('bbbb')] },
      { role: 'assistant', content: 'seen' },
      { role: 'user', content: '只用文字' },
    ])
    expect(recorded.created).toBe(1)
    expect(recorded.prompts[1]).toBe('[User]\n只用文字')
    expect(recorded.sent[1]).toBe('[User]\n只用文字')
  })

  it('流或 wait 在写出正文前抛出认证错误时，先重建一次', async () => {
    const streamRecorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const streamShim = await openShim(streamRecorded, [
      { throwStream: { name: 'AuthenticationError', status: 401, message: 'expired' } },
      { text: 'recovered' },
    ])
    opened.push(streamShim)
    const streamed = await chat(streamShim, [{ role: 'user', content: 'remember-stream' }])
    expect(streamed.status).toBe(200)
    expect(textOf(frames(streamed.body))).toBe('recovered')
    expect(streamRecorded.created).toBe(2)
    expect(streamRecorded.prompts[1]).toContain('remember-stream')

    const waitRecorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const waitShim = await openShim(waitRecorded, [
      { text: 'one' },
      { throwWait: { name: 'AuthenticationError', status: 401, message: 'expired' } },
      { text: 'recovered-wait' },
    ])
    opened.push(waitShim)
    await chat(waitShim, [{ role: 'user', content: 'remember-wait' }])
    const waited = await chat(waitShim, [
      { role: 'user', content: 'remember-wait' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'continue' },
    ])
    expect(waited.status).toBe(200)
    expect(textOf(frames(waited.body))).toBe('recovered-wait')
    expect(waitRecorded.created).toBe(2)
    expect(waitRecorded.prompts.at(-1)).toContain('remember-wait')
    expect(waitRecorded.prompts.at(-1)).toContain('continue')
  })

  it('已经写出正文后再抛出认证错误，不再重建', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [{
      text: 'partial',
      throwStream: { name: 'AuthenticationError', status: 401, message: 'late' },
    }])
    opened.push(shim)
    const response = await chat(shim, [{ role: 'user', content: 'hello' }])
    expect(response.status).toBe(200)
    expect(textOf(frames(response.body))).toBe('partial')
    expect(response.body).toContain('401')
    expect(recorded.created).toBe(1)
  })

  it('思考档或 Max 变了就重建，并把新参数交给新的 agent', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0, models: [] }
    const shim = await openShim(recorded, [
      { text: 'low-reply' },
      { text: 'still' },
      { text: 'high-reply' },
      { text: 'again' },
      { text: 'max-reply' },
    ], {
      modelSelection: (modelId, request) => {
        if (request.reasoningEffort === 'explicit-off') {
          return { id: modelId, params: [{ id: 'effort', value: 'low' }], maxMode: false }
        }
        if (request.reasoningEffort === 'high') {
          return { id: modelId, params: [{ id: 'effort', value: 'high' }], maxMode: false }
        }
        if (request.reasoningEffort === 'max') {
          return { id: modelId, params: [{ id: 'effort', value: 'max' }], maxMode: true }
        }
        return { id: modelId, params: [{ id: 'effort', value: 'low' }] }
      },
    })
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'alpha' }], { reasoning_effort: 'low' })
    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'low-reply' },
      { role: 'user', content: 'still-low' },
    ], { reasoning_effort: 'explicit-off' })
    expect(recorded.created).toBe(1)
    expect(recorded.prompts.at(-1)).toBe('[User]\nstill-low')
    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'low-reply' },
      { role: 'user', content: 'beta' },
    ], { reasoning_effort: 'high' })
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[2]).toContain('alpha')
    expect(recorded.prompts[2]).toContain('beta')
    expect(recorded.models?.[1]).toEqual({
      id: 'default',
      params: [{ id: 'effort', value: 'high' }],
      maxMode: false,
    })
    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'low-reply' },
      { role: 'user', content: 'beta' },
      { role: 'assistant', content: 'high-reply' },
      { role: 'user', content: 'same-effort' },
    ], { reasoning_effort: 'high' })
    expect(recorded.created).toBe(2)
    expect(recorded.prompts.at(-1)).toBe('[User]\nsame-effort')

    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'low-reply' },
      { role: 'user', content: 'beta' },
      { role: 'assistant', content: 'high-reply' },
      { role: 'user', content: 'gamma' },
    ], { reasoning_effort: 'max' })
    expect(recorded.created).toBe(3)
    expect(recorded.prompts.at(-1)).toContain('gamma')
    expect(recorded.models?.[2]?.maxMode).toBe(true)
  })

  it('后一轮没有用量时，不重复带上前一轮的用量', async () => {
    const usage: CursorUsage = {
      inputTokens: 110,
      outputTokens: 4,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 114,
    }
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [
      { text: 'one', usage },
      { text: 'two' },
    ])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'alpha' }])
    const second = await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'beta' },
    ])
    expect(textOf(frames(second.body))).toBe('two')
    expect(second.body).not.toContain('"prompt_tokens":110')
  })

  it('复用同一个 agent 的新运行独立报告用量', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [
      { text: 'one', usage: { inputTokens: 110, outputTokens: 4, cacheReadTokens: 50, cacheWriteTokens: 0, totalTokens: 114 } },
      { text: 'two', usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 0, totalTokens: 15 } },
    ])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'alpha' }])
    const second = await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'beta' },
    ])
    expect(recorded.created).toBe(1)
    expect(frames(second.body).filter(isRecord).at(-1)?.usage).toEqual({
      prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 5 },
    })
  })

  it('相同历史的两个会话按会话编号复用各自的 agent', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0, agents: [] }
    const shim = await openShim(recorded, [
      { text: 'ok' },
      { text: 'ok' },
      { text: 'from-b' },
    ])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'SAME' }], {}, { 'x-session-id': 'session-a' })
    await chat(shim, [{ role: 'user', content: 'SAME' }], {}, { 'x-session-id': 'session-b' })
    expect(recorded.created).toBe(2)
    expect(recorded.closed).toBe(0)
    expect(recorded.agents).toEqual(['agent-1', 'agent-2'])
    const followUp = await chat(shim, [
      { role: 'user', content: 'SAME' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'from-b' },
    ], {}, { 'x-session-id': 'session-b' })
    expect(textOf(frames(followUp.body))).toBe('from-b')
    expect(recorded.agents?.at(-1)).toBe('agent-2')
    expect(recorded.prompts.at(-1)).toBe('[User]\nfrom-b')
    expect(recorded.created).toBe(2)
  })

  it('没有会话编号时，相同历史的追问不会拿别人的 agent', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0, agents: [] }
    let started = 0
    let releaseBoth: (() => void) | undefined
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve
    })
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      contextTokens: () => 200_000,
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          recorded.created += 1
          const label = `agent-${recorded.created}`
          return {
            async send(prompt: string | CursorPrompt) {
              recorded.prompts.push(typeof prompt === 'string' ? prompt : prompt.text)
              recorded.agents?.push(label)
              started += 1
              if (started === 2) releaseBoth?.()
              if (started <= 2) await bothStarted
              const run: CursorRunHandle = {
                async *stream() {
                  yield { type: 'assistant', text: 'ok' }
                },
                async cancel() {
                  recorded.cancels += 1
                },
                async wait() {
                  return { status: 'finished' }
                },
              }
              return run
            },
            close() {
              recorded.closed += 1
            },
          }
        },
      },
    })
    opened.push(shim)
    await shim.ready
    const pending = Promise.all([
      chat(shim, [{ role: 'user', content: 'SAME' }]),
      chat(shim, [{ role: 'user', content: 'SAME' }]),
    ])
    await bothStarted
    await pending
    expect(recorded.created).toBe(2)
    expect(recorded.closed).toBe(0)
    await chat(shim, [
      { role: 'user', content: 'SAME' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ])
    expect(recorded.created).toBe(3)
    expect(recorded.agents?.at(-1)).toBe('agent-3')
    expect(recorded.prompts.at(-1)).toContain('SAME')
    expect(recorded.prompts.at(-1)).toContain('next')
  })

  it('Cursor 压缩上下文之后，下一轮用完整对话重建', async () => {
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    const shim = await openShim(recorded, [
      { text: 'one', summary: true },
      { text: 'two' },
    ])
    opened.push(shim)
    await chat(shim, [{ role: 'user', content: 'alpha' }])
    await chat(shim, [
      { role: 'user', content: 'alpha' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'beta' },
    ])
    expect(recorded.created).toBe(2)
    expect(recorded.prompts[1]).toContain('alpha')
    expect(recorded.prompts[1]).toContain('beta')
    expect(recorded.prompts[1]).not.toBe('[User]\nbeta')
  })

  it('增量发送迟迟不返回时，卸载仍会结束响应，并取消迟到的运行', async () => {
    const clock = manualClock()
    const recorded: Recorded = { prompts: [], sent: [], created: 0, closed: 0, cancels: 0 }
    let releaseSecond: (() => void) | undefined
    let sends = 0
    const lateRuns: Array<{ cancelled: boolean }> = []
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      contextTokens: () => 200_000,
      timeoutClock: clock,
      cancelDeadlineMs: 1_000,
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          recorded.created += 1
          return {
            async send(prompt: string | CursorPrompt) {
              sends += 1
              recorded.prompts.push(typeof prompt === 'string' ? prompt : prompt.text)
              if (sends === 2) {
                await new Promise<void>(resolve => {
                  releaseSecond = resolve
                })
              }
              const late = { cancelled: false }
              lateRuns.push(late)
              const run: CursorRunHandle = {
                async *stream() {
                  yield { type: 'assistant', text: 'ok' }
                },
                async cancel() {
                  late.cancelled = true
                  recorded.cancels += 1
                },
                async wait() {
                  return { status: 'finished' }
                },
              }
              return run
            },
            close() {
              recorded.closed += 1
            },
          }
        },
      },
    })
    opened.push(shim)
    await shim.ready
    await chat(shim, [{ role: 'user', content: 'alpha' }])
    const followUp = openChat(shim, {
      stream: true,
      model: 'default',
      messages: [
        { role: 'user', content: 'alpha' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'beta' },
      ],
    })
    try {
      await waitUntil(() => releaseSecond !== undefined)
      const closing = shim.close()
      clock.advance(1_000)
      const finished = await Promise.race([
        closing.then(() => 'closed' as const),
        new Promise<'hung'>(resolve => {
          setTimeout(() => resolve('hung'), 500)
        }),
      ])
      expect(finished).toBe('closed')
      const response = await followUp.done
      expect([0, 499]).toContain(response.status)
      releaseSecond?.()
      await waitUntil(() => lateRuns[1]?.cancelled === true)
    } finally {
      releaseSecond?.()
    }
  })
})

function openChat(shim: CursorShim, body: unknown): { done: Promise<{ status: number }> } {
  const done = new Promise<{ status: number }>((resolve) => {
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
      res.on('data', () => {})
      res.on('end', () => resolve({ status: res.statusCode ?? 0 }))
      res.on('error', () => resolve({ status: res.statusCode ?? 0 }))
    })
    req.on('error', () => resolve({ status: 0 }))
    req.end(JSON.stringify(body))
  })
  return { done }
}
