import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, ImageVariantId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { createMessage, LlmRuntime, ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCursorAdapter } from '../src/adapter.ts'
import { attachmentStoreFrom } from '../src/index.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { createCursorShim } from '../src/shim.ts'
import type { CursorShim } from '../src/shim.ts'

describe('Cursor provider 适配器', () => {
  const opened: CursorShim[] = []

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(shim => shim.close()))
  })

  it('不声明中途系统消息，apiKey 用 shim 令牌，baseUrl 指向 /v1', async () => {
    let prompt = ''
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent(input) {
          expect(input.apiKey).toBe('crsr_test_key')
          return {
            async send(text) {
              prompt = typeof text === 'string' ? text : text.text
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'pong' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const resolved = await adapter.resolveModel('cursor', 'default')
    expect(resolved.systemPromptUpdate).toBeUndefined()
    expect(resolved.defaultMaxTokens).toBeUndefined()
    expect(resolved.context?.contextWindow).toBe(200_000)
    await expect(adapter.listModels('cursor')).resolves.toEqual([{
      provider: 'cursor',
      id: 'default',
      name: 'Default',
      inputModalities: ['text'],
      badge: { text: 'Cursor', tone: 'neutral' },
    }])

    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'system',
          content: [{ type: 'text', text: 'RULES' }],
          source: { kind: 'system-prompt' },
        }),
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'ping' }],
          source: { kind: 'user' },
        }),
      ],
    })) {
      chunks.push(chunk)
    }
    expect(prompt).toContain('<system>\nRULES\n</system>')
    expect(prompt).toContain('ping')
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'pong')).toBe(true)
    expect(shim.baseUrl.endsWith(':0')).toBe(false)
    expect(shim.baseUrl.startsWith('http://127.0.0.1:')).toBe(true)
  })

  it.each([
    {
      scenario: '模型地区限制',
      upstream: 'Model not available This model provider is not supported in your region. Visit https://example.invalid/region crsr_test_key',
      expected: 'This model provider is not supported in your region.',
    },
    {
      scenario: '模型内容拒绝',
      upstream: 'Request blocked We are unable to complete this request because it was blocked under the model provider\'s usage guidelines. Try a less sensitive prompt. crsr_test_key',
      expected: 'We are unable to complete this request because it was blocked under the model provider\'s usage guidelines. Try a less sensitive prompt.',
    },
    {
      scenario: 'Anthropic 内容拒绝',
      upstream: 'Request blocked by Anthropic We are unable to complete this request because it triggered restrictions on cyber content and was blocked under [Anthropic\'s Usage Policy](https://example.invalid/policy). Try a less sensitive prompt. crsr_test_key',
      expected: 'We are unable to complete this request because it triggered restrictions on cyber content and was blocked under Anthropic\'s Usage Policy. Try a less sensitive prompt.',
    },
  ].flatMap(scenario => [
    { ...scenario, hasText: false, direct: true },
    { ...scenario, hasText: true, direct: true },
    { ...scenario, hasText: false, direct: false },
    { ...scenario, hasText: true, direct: false },
  ]))('$scenario只显示明确原因，已有正文：$hasText，直接调用：$direct', async ({ hasText, direct, upstream, expected }) => {
    let created = 0
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: createCursorSdkRuntime(() => ({
        Cursor: { models: { list: async () => [] } },
        Agent: {
          async create() {
            created += 1
            return {
              async send() {
                return {
                  async *stream() {
                    if (hasText) yield { type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }
                  },
                  async cancel() {},
                  async wait() {
                    return {
                      status: 'error',
                      error: {
                        message: upstream,
                      },
                    }
                  },
                }
              },
              close() {},
            }
          },
        },
      })),
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet', contextTokens: 200_000 }],
    })
    const route = { provider: 'cursor', model: 'claude-sonnet-5-5' }
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter([route.provider], adapter)
    try {
      const messages = [createMessage({
        role: 'user',
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'user' },
      })]
      const prepared = direct ? undefined : await llm.prepareCall(route)
      const stream = prepared === undefined
        ? adapter.stream({ ...route, messages })
        : prepared.stream({ ...prepared.config, messages })
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({
        reason: {
          kind: 'error',
          failure: {
            code: 'INVALID_REQUEST',
            message: expected,
          },
        },
      })
      expect(created).toBe(1)
      expect(chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')).toBe(hasText ? 'partial' : '')
      expect(JSON.stringify(chunks)).not.toContain('crsr_test_key')
      expect(JSON.stringify(chunks)).not.toContain('example.invalid')
    } finally {
      dispose()
    }
  })

  it('并发请求各自保留 SDK 实际上报的推理用量', async () => {
    const cases = [
      { prompt: '上报正数', sdk: { reasoningTokens: 7 }, expected: { reasoningTokens: 7 }, direct: false },
      { prompt: '上报真实零', sdk: { reasoningTokens: 0 }, expected: { reasoningTokens: 0 }, direct: false },
      { prompt: '缺少明细', sdk: {}, expected: {}, direct: false },
      { prompt: '非法明细', sdk: { reasoningTokens: -1 }, expected: {}, direct: false },
      { prompt: '直接调用', sdk: { reasoningTokens: 3 }, expected: { reasoningTokens: 3 }, direct: true },
    ]
    const allRunning = Promise.withResolvers<void>()
    let waiting = 0
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: createCursorSdkRuntime(() => ({
        Cursor: { models: { list: async () => [] } },
        Agent: {
          async create() {
            return {
              async send(message) {
                const text = typeof message === 'string' ? message : message.text
                const scenario = cases.find(({ prompt }) => text.includes(prompt))
                if (scenario === undefined) throw new Error('未知的测试场景')
                return {
                  async *stream() {
                    yield { type: 'thinking', text: '模拟思考' }
                    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }
                  },
                  async cancel() { allRunning.resolve() },
                  async wait() {
                    waiting += 1
                    if (waiting === cases.length) {
                      allRunning.resolve()
                    }
                    await allRunning.promise
                    return {
                      status: 'finished',
                      usage: {
                        inputTokens: 21,
                        outputTokens: 12,
                        cacheReadTokens: 16,
                        cacheWriteTokens: 3,
                        totalTokens: 33,
                        ...scenario.sdk,
                      },
                    }
                  },
                }
              },
              close() {},
            }
          },
        },
      })),
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const llm = new LlmRuntime(new Context())
    const route = { provider: 'cursor', model: 'default' }
    const dispose = llm.registerAdapter([route.provider], adapter)
    try {
      await Promise.all(cases.map(async ({ prompt, expected, direct }) => {
        const messages = [createMessage({
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        })]
        const prepared = direct ? undefined : await llm.prepareCall(route)
        const stream = prepared === undefined
          ? adapter.stream({ ...route, messages })
          : prepared.stream({ ...prepared.config, messages })
        const chunks = []
        for await (const chunk of stream) chunks.push(chunk)
        expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        expect.soft(chunks.filter(chunk => chunk.type === 'usage'), prompt).toStrictEqual([{
          type: 'usage',
          usage: { inputTokens: 5, outputTokens: 12, cacheReadTokens: 16, totalTokens: 33, ...expected },
        }])
      }))
    } finally {
      dispose()
    }
  })

  it.each([
    { label: '缺失', reported: false },
    { label: '真实为零', reported: true },
  ])('用量$label时，适配器保留缺失与真实零的区别', async ({ reported }) => {
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      contextTokens: () => 200_000,
      runtime: createCursorSdkRuntime(() => ({
        Cursor: { models: { list: async () => [] } },
        Agent: {
          async create() {
            return {
              async send() {
                return {
                  async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } } },
                  async cancel() {},
                  async wait() {
                    return reported
                      ? { status: 'finished', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } }
                      : { status: 'finished' }
                  },
                }
              },
              close() {},
            }
          },
        },
      })),
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({ shim, models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }] })
    const user = createMessage({ role: 'user', content: [{ type: 'text', text: 'offline' }], source: { kind: 'user' } })
    const chunks = []
    for await (const chunk of adapter.stream({ provider: 'cursor', model: 'default', messages: [user] })) chunks.push(chunk)
    expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual(reported ? [
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    ] : [])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('宿主提前停止读取时取消回环运行', async () => {
    const ended = Promise.withResolvers<void>()
    const cancel = vi.fn(async () => { ended.resolve() })
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send() {
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: '正在生成' }
                  await ended.promise
                },
                cancel,
                async wait() {
                  await ended.promise
                  return { status: 'cancelled' }
                },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter(['cursor'], createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    }))
    try {
      const stream = llm.stream({
        provider: 'cursor',
        model: 'default',
        messages: [createMessage({
          role: 'user',
          content: [{ type: 'text', text: '测试提前停止' }],
          source: { kind: 'user' },
        })],
      })
      let text = ''
      for await (const chunk of stream) {
        if (chunk.type !== 'text-delta') continue
        text = chunk.text
        break
      }
      expect(text).toBe('正在生成')
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    } finally {
      dispose()
    }
  })

  it('会话编号经适配器写进回环请求，相同内容的两个会话不共用 agent', async () => {
    const agents: string[] = []
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          const label = `agent-${agents.length + 1}`
          return {
            async send() {
              agents.push(label)
              return {
                async *stream() {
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
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const user = (text: string) => createMessage({
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    const assistant = createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'model', provider: 'cursor', model: 'default' },
    })
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      sessionId: brandString<Branded<'SessionId'>>('session-a'),
      messages: [user('SAME')],
    })) {
      // 读完才把这一轮停进会话池。
    }
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      sessionId: brandString<Branded<'SessionId'>>('session-b'),
      messages: [user('SAME')],
    })) {
      // 另一段会话。
    }
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      sessionId: brandString<Branded<'SessionId'>>('session-a'),
      messages: [user('SAME'), assistant, user('from-a')],
    })) {
      // 第一段会话的追问。
    }
    expect(agents).toEqual(['agent-1', 'agent-2', 'agent-1'])
  })

  it('工具失败经过适配器后仍写进重建文本', async () => {
    let prompt = ''
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              prompt = typeof text === 'string' ? text : text.text
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'noted' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const callId = ToolCallId('call-1')
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'read' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: callId,
          isError: true,
          content: [{ type: 'text', text: 'nope' }],
          source: { kind: 'tool', callId },
        }),
      ],
    })) {
      chunks.push(chunk)
    }
    expect(prompt).toContain('call-1 failed')
    expect(prompt).toContain('nope')
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'noted')).toBe(true)
  })

  it('跨模型回放改写带竖线的工具编号后仍保留失败状态', async () => {
    let prompt = ''
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              prompt = typeof text === 'string' ? text : text.text
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'noted' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const callId = ToolCallId('call_abc|item/1')
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'read' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'openai', model: 'gpt-4o' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: callId,
          isError: true,
          content: [{ type: 'text', text: 'nope' }],
          source: { kind: 'tool', callId },
        }),
      ],
    })) {
      // 只检查重建文本。
    }
    expect(prompt).toContain('call_abc_item_1 failed')
    expect(prompt).toContain('nope')
    expect(prompt).not.toContain('call_abc|item/1')
  })

  it('工具图片经宿主附件服务后交给支持图片的模型', async () => {
    let images: Array<{ data?: string }> = []
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              images = typeof text === 'string' ? [] : [...text.images ?? []]
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'seen' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const ref: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-1'),
      mediaType: 'image/png',
      bytes: 4,
      width: 1,
      height: 1,
    }
    const store = attachmentStoreFrom({
      async readImageRequest(image: ImageAttachmentRef) {
        return {
          variantId: ImageVariantId('img-1-v'),
          attachment: image,
          data: Uint8Array.from([1, 2, 3, 4]),
          mediaType: 'image/png' as const,
          bytes: 4,
          width: 1,
          height: 1,
          depth: 'uchar' as const,
          space: 'srgb' as const,
          hasAlpha: false,
        }
      },
    })
    if (store === undefined) throw new Error('attachment store')
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000, supportsImages: true }],
      resolveAttachments: () => store,
    })
    // 20 MiB 的 Base64 总预算分为 20 份，每份能容纳 768 KiB 原图数据。
    expect(adapter.imageRequestTarget('cursor', 'default', ref)).toMatchObject({
      maxImageBytes: 768 * 1024, imageTargetBytes: 768 * 1024,
    })
    const callId = ToolCallId('call-shot')
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'look' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: callId,
          content: [
            { type: 'text', text: 'shot' },
            { type: 'image', attachment: ref },
          ],
          source: { kind: 'tool', callId },
        }),
      ],
    })) {
      // 只检查交给本地 agent 的图片。
    }
    expect(images).toEqual([{ data: Buffer.from([1, 2, 3, 4]).toString('base64'), mimeType: 'image/png' }])
  })

  it('被跳过的中止轮次不会把后面的失败标记错位', async () => {
    let prompt = ''
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              prompt = typeof text === 'string' ? text : text.text
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'noted' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const skipped = ToolCallId('call-skip')
    const failed = ToolCallId('call_abc|item/1')
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'read' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: skipped, name: 'read', arguments: '{}' }],
          source: {
            kind: 'model',
            provider: 'cursor',
            model: 'default',
            replayState: {
              response: {
                kind: 'pi-ai',
                version: 2,
                api: 'openai-completions',
                provider: 'cursor',
                model: 'default',
                stopReason: 'aborted',
              },
              blocks: [{ type: 'tool-call' }],
            },
          },
        }),
        createMessage({
          role: 'tool',
          toolCallId: skipped,
          content: [{ type: 'text', text: 'skipped-ok' }],
          source: { kind: 'tool', callId: skipped },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: failed, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'openai', model: 'gpt-4o' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: failed,
          isError: true,
          content: [{ type: 'text', text: 'nope' }],
          source: { kind: 'tool', callId: failed },
        }),
      ],
    })) {
      // 只检查重建文本。
    }
    expect(prompt).toContain('call_abc_item_1 failed')
    expect(prompt).toContain('nope')
    expect(prompt).toContain('skipped-ok')
    expect(prompt).not.toContain('call-skip failed')
    expect(prompt).not.toContain('[Assistant]\nread call-skip')
  })

  it('被跳过且编号已改写的失败结果仍写回序列化编号', async () => {
    let prompt = ''
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              prompt = typeof text === 'string' ? text : text.text
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'noted' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000 }],
    })
    const failed = ToolCallId('call_abc|item/1')
    const kept = ToolCallId('call-ok')
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'read' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: failed, name: 'read', arguments: '{}' }],
          source: {
            kind: 'model',
            provider: 'openai',
            model: 'gpt-4o',
            replayState: {
              response: {
                kind: 'pi-ai',
                version: 2,
                api: 'openai-completions',
                provider: 'openai',
                model: 'gpt-4o',
                stopReason: 'aborted',
              },
              blocks: [{ type: 'tool-call' }],
            },
          },
        }),
        createMessage({
          role: 'tool',
          toolCallId: failed,
          isError: true,
          content: [{ type: 'text', text: 'nope' }],
          source: { kind: 'tool', callId: failed },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: kept, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: kept,
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'tool', callId: kept },
        }),
      ],
    })) {
      // 只检查失败标记落在改写后的编号上。
    }
    expect(prompt).toContain('call_abc_item_1 failed')
    expect(prompt).toContain('nope')
    expect(prompt).not.toContain('[Assistant]\nread call_abc_item_1')
    expect(prompt).not.toContain('call-ok failed')
  })

  it('只把当前这批工具图交给模型，用户原文里的同句说明仍保留', async () => {
    let prompt = ''
    let images: Array<{ data?: string }> = []
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              prompt = typeof text === 'string' ? text : text.text
              images = typeof text === 'string' ? [] : [...text.images ?? []]
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'seen' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const oldRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-old'),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const currentRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-now'),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const userRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-user'),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const bytes = new Map<string, number>([
      [String(oldRef.attachmentId), 9],
      [String(currentRef.attachmentId), 8],
      [String(userRef.attachmentId), 7],
    ])
    const store = attachmentStoreFrom({
      async readImageRequest(image: ImageAttachmentRef) {
        const value = bytes.get(String(image.attachmentId)) ?? 0
        return {
          variantId: ImageVariantId('img-v'),
          attachment: image,
          data: Uint8Array.from([value]),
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
    if (store === undefined) throw new Error('attachment store')
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000, supportsImages: true }],
      resolveAttachments: () => store,
    })
    const older = ToolCallId('call-old')
    const current = ToolCallId('call-now')
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'old' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: older, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: older,
          content: [
            { type: 'text', text: 'stale' },
            { type: 'image', attachment: oldRef },
          ],
          source: { kind: 'tool', callId: older },
        }),
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'now' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: current, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: current,
          content: [
            { type: 'text', text: 'fresh' },
            { type: 'image', attachment: currentRef },
          ],
          source: { kind: 'tool', callId: current },
        }),
        createMessage({
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from tool result:' },
            { type: 'text', text: 'keep-my-words' },
            { type: 'image', attachment: userRef },
          ],
          source: { kind: 'user' },
        }),
      ],
    })) {
      // 只检查交给本地 agent 的文本和图片。
    }
    expect(prompt).toContain('keep-my-words')
    expect(images.map(image => image.data)).toEqual([Buffer.from([7]).toString('base64')])
    expect(images.map(image => image.data)).not.toContain(Buffer.from([9]).toString('base64'))
    expect(images.map(image => image.data)).not.toContain(Buffer.from([8]).toString('base64'))
  })

  it('两批工具图都还在时，只发送紧挨着的这一批', async () => {
    let images: Array<{ data?: string }> = []
    const shim = createCursorShim({
      resolveApiKey: async () => 'crsr_test_key',
      runtime: {
        async listCatalog() { return [] },
        async createLocalAgent() {
          return {
            async send(text) {
              images = typeof text === 'string' ? [] : [...text.images ?? []]
              return {
                async *stream() {
                  yield { type: 'assistant' as const, text: 'seen' }
                },
                async cancel() {},
                async wait() { return { status: 'finished' } },
              }
            },
            close() {},
          }
        },
      },
      contextTokens: () => 200_000,
      supportsImages: () => true,
    })
    opened.push(shim)
    await shim.ready
    const oldRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-old'),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const currentRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-now'),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const store = attachmentStoreFrom({
      async readImageRequest(image: ImageAttachmentRef) {
        const value = String(image.attachmentId) === String(currentRef.attachmentId) ? 8 : 9
        return {
          variantId: ImageVariantId('img-v'),
          attachment: image,
          data: Uint8Array.from([value]),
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
    if (store === undefined) throw new Error('attachment store')
    const adapter = createCursorAdapter({
      shim,
      models: () => [{ id: 'default', name: 'Default', contextTokens: 200_000, supportsImages: true }],
      resolveAttachments: () => store,
    })
    const older = ToolCallId('call-old')
    const current = ToolCallId('call-now')
    for await (const _chunk of adapter.stream({
      provider: 'cursor',
      model: 'default',
      messages: [
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'old' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: older, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: older,
          content: [{ type: 'image', attachment: oldRef }],
          source: { kind: 'tool', callId: older },
        }),
        createMessage({
          role: 'user',
          content: [{ type: 'text', text: 'now' }],
          source: { kind: 'user' },
        }),
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: current, name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'cursor', model: 'default' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: current,
          content: [{ type: 'image', attachment: currentRef }],
          source: { kind: 'tool', callId: current },
        }),
      ],
    })) {
      // 只检查图片批次。
    }
    expect(images).toEqual([{ data: Buffer.from([8]).toString('base64'), mimeType: 'image/png' }])
  })
})
