import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SdkLoginOptions, StoredSdkCredentials } from '@cursor/sdk'
import { describe, expect, it, vi } from 'vitest'
import { resolveDshHome } from '../src/credentials.ts'
import { createCursorSdkRuntime, toCursorStreamEvent } from '../src/sdk-runtime.ts'
import { AUTH_FIXTURE_URL, browserCredential } from './auth-fixtures.ts'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') || path.endsWith('.tsx') ? [path] : []
  })
}

describe('SDK 运行时', () => {
  it('只读已安装的包清单，就能给出 SDK 版本', () => {
    expect(createCursorSdkRuntime().version()).toMatch(/^1\.4\.\d+$/)
  })

  it('浏览器授权调用官方接口，只使用 SDK 的内存凭据存储', async () => {
    class MemoryStore {
      private credential: StoredSdkCredentials | undefined
      async save(value: StoredSdkCredentials) { this.credential = value }
      async load() { return this.credential }
      async clear() { this.credential = undefined }
    }
    const credential = browserCredential()
    const login = vi.fn(async (options: SdkLoginOptions) => {
      options.onLoginUrl?.(AUTH_FIXTURE_URL)
      await options.store?.save(credential)
      return { apiKey: credential.apiKey, apiKeyExpiresAtMs: credential.apiKeyExpiresAtMs }
    })
    const signal = new AbortController().signal
    const onLoginUrl = vi.fn()
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { auth: { login }, models: { list: async () => [] } }, InMemoryCredentialStore: MemoryStore,
    }))
    await expect(runtime.login({ signal, onLoginUrl })).resolves.toEqual(credential)
    expect(login).toHaveBeenCalledWith(expect.objectContaining({ openBrowser: false, signal, store: expect.any(MemoryStore) }))
    expect(onLoginUrl).toHaveBeenCalledWith(AUTH_FIXTURE_URL)
  })

  it('列模型时把 Key 传给 Cursor.models.list', async () => {
    const list = vi.fn(async () => [{ id: 'composer-2' }, { id: '' }, { id: 'composer-2.5' }])
    const runtime = createCursorSdkRuntime(() => ({ Cursor: { models: { list } } }))
    await expect(runtime.listModels('crsr_test_key')).resolves.toEqual([
      { id: 'composer-2' },
      { id: 'composer-2.5' },
    ])
    expect(list).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledWith({ apiKey: 'crsr_test_key' })
  })

  it('列模型时保留声明参数和 Max 变体，创建 agent 时原样带上', async () => {
    const list = vi.fn(async () => [{
      id: 'composer-2.5',
      displayName: 'Composer',
      parameters: [{ id: 'fast', displayName: 'Fast', values: [{ value: 'true', displayName: 'On' }, { value: '' }] }],
      variants: [{ isDefault: true, isMaxMode: true, params: [{ id: 'fast', value: 'true' }] }],
    }])
    const create = vi.fn(async (_options: { model: { id: string } }) => ({
      async send() {
        return { async *stream() {}, async cancel() {}, async wait() { return { status: 'finished' } } }
      },
      close() {},
    }))
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list } },
      Agent: { create },
    }))
    await expect(runtime.listCatalog('crsr_test_key')).resolves.toEqual([{
      id: 'composer-2.5',
      displayName: 'Composer',
      parameters: [{ id: 'fast', displayName: 'Fast', values: [{ value: 'true', displayName: 'On' }] }],
      variants: [{ isDefault: true, isMaxMode: true, params: [{ id: 'fast', value: 'true' }] }],
    }])
    const agent = await runtime.createLocalAgent({
      apiKey: 'crsr_test_key',
      model: { id: 'composer-2.5', params: [{ id: 'fast', value: 'true' }], maxMode: true },
    })
    agent.close()
    expect(create.mock.calls[0]?.[0].model).toEqual({
      id: 'composer-2.5',
      params: [{ id: 'fast', value: 'true' }],
      maxMode: true,
    })
    const sent = vi.fn(async (_message: { text: string, images?: readonly { data: string, mimeType: string }[] }) => ({
      async *stream() {},
      async cancel() {},
      async wait() { return { status: 'finished' } },
    }))
    const imageRuntime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: {
        async create() {
          return {
            send: sent,
            close() {},
          }
        },
      },
    }))
    const imageAgent = await imageRuntime.createLocalAgent({
      apiKey: 'crsr_test_key',
      model: { id: 'composer-2.5' },
    })
    await imageAgent.send({
      text: '请解释这张图',
      images: [{ data: 'bbbb', mimeType: 'image/png' }],
    })
    imageAgent.close()
    expect(sent.mock.calls[0]?.[0]).toEqual({
      text: '请解释这张图',
      images: [{ data: 'bbbb', mimeType: 'image/png' }],
    })
    const rejected = vi.fn(async (_message: { text: string }) => ({
      async *stream() {},
      async cancel() {},
      async wait() { return { status: 'finished' } },
    }))
    const urlRuntime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: {
        async create() {
          return { send: rejected, close() {} }
        },
      },
    }))
    const urlAgent = await urlRuntime.createLocalAgent({
      apiKey: 'crsr_test_key',
      model: { id: 'composer-2.5' },
    })
    await expect(urlAgent.send({
      text: '请解释这张图',
      images: [{ url: 'https://example.test/pic.png' }],
    })).rejects.toThrow('url images are not supported')
    urlAgent.close()
    expect(rejected).not.toHaveBeenCalled()
  })

  it('思考和正文按增量转发，空思考和工具块丢掉', () => {
    expect(toCursorStreamEvent({ type: 'thinking', text: '先想' })).toEqual({ type: 'thinking', text: '先想' })
    expect(toCursorStreamEvent({ type: 'thinking', text: '', thinking_duration_ms: 12 })).toBeUndefined()
    expect(toCursorStreamEvent({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: '你' },
          { type: 'tool_use', text: 'ignore' },
          { type: 'text', text: '好' },
        ],
      },
    })).toEqual({ type: 'assistant', text: '你好' })
    expect(toCursorStreamEvent({
      type: 'usage',
      usage: {
        inputTokens: 4,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 5,
      },
    })?.type).toBe('usage')
    expect(toCursorStreamEvent({ type: 'usage', usage: { inputTokens: 1 } })).toBeUndefined()
    expect(toCursorStreamEvent({ type: 'summary', status: 'completed' })).toEqual({ type: 'summary' })
    expect(toCursorStreamEvent({ type: 'summary', status: 'completed', fallback: true })).toEqual({ type: 'summary', fallback: true })
    expect(toCursorStreamEvent({ type: 'summary', status: 'error', fallback: true })).toEqual({ type: 'summary', fallback: true })
    expect(toCursorStreamEvent({ type: 'summary', status: 'running' })).toBeUndefined()
    expect(toCursorStreamEvent({ type: 'summary', status: 'error' })).toBeUndefined()
  })

  it.each([
    ['正数', 7, { reasoningTokens: 7 }],
    ['等于输出量', 8, { reasoningTokens: 8 }],
    ['零', 0, { reasoningTokens: 0 }],
    ['缺失', undefined, {}],
    ['空值', null, {}],
    ['字符串', '7', {}],
    ['非有限数', Number.POSITIVE_INFINITY, {}],
    ['NaN', Number.NaN, {}],
    ['负数', -1, {}],
    ['小数', 1.5, {}],
    ['不安全整数', Number.MAX_SAFE_INTEGER + 1, {}],
    ['超过输出量', 9, {}],
  ] as const)('SDK 推理计数为%s时，只保留有效值且不改变其余用量', (_label, reported, details) => {
    const usage = {
      inputTokens: 15,
      outputTokens: 8,
      cacheReadTokens: 6,
      cacheWriteTokens: 2,
      totalTokens: 23,
    }
    const sdkUsage = reported === undefined ? usage : { ...usage, reasoningTokens: reported }
    expect(toCursorStreamEvent({ type: 'usage', usage: sdkUsage })).toStrictEqual({
      type: 'usage',
      usage: { ...usage, ...details },
    })
  })

  it('本地 agent 只用 MCP 工具、空设置来源和私有空目录', async () => {
    const create = vi.fn(async (options: {
      apiKey: string
      model: { id: string }
      tools: readonly string[]
      local: { cwd: string, settingSources: readonly string[], enableAgentRetries: boolean }
    }) => {
      void options
      return {
        async send() {
          return {
            async *stream() {},
            async cancel() {},
            async wait() { return { status: 'finished' } },
          }
        },
        close() {},
      }
    })
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: { create },
    }))
    const agent = await runtime.createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    const options = create.mock.calls[0]?.[0]
    if (options === undefined) throw new Error('agent was not created')
    try {
      expect(options.apiKey).toBe('crsr_test_key')
      expect(options.model).toEqual({ id: 'default' })
      expect(options.tools).toEqual(['mcp'])
      expect(options.local.settingSources).toEqual([])
      expect(options.local.enableAgentRetries).toBe(false)
      expect(Object.hasOwn(options, 'systemPrompt')).toBe(false)
      expect(options.local.cwd.startsWith(resolveDshHome())).toBe(true)
      expect(options.local.cwd).not.toBe(process.cwd())
      expect(existsSync(options.local.cwd)).toBe(true)
      expect(readdirSync(options.local.cwd)).toEqual([])
    } finally {
      agent.close()
    }
    expect(existsSync(options.local.cwd)).toBe(false)
  })

  it('有回环地址时把它登记成 HTTP MCP，工具仍然只有 mcp', async () => {
    const create = vi.fn(async (options: {
      tools: readonly string[]
      mcpServers?: Record<string, { type: string, url: string }>
      local: { settingSources: readonly string[], hostMcpBridgeUrls?: readonly string[] }
    }) => {
      void options
      return {
        async send() {
          throw new Error('unused')
        },
        close() {},
      }
    })
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: { create },
    }))
    const agent = await runtime.createLocalAgent({
      apiKey: 'crsr_test_key',
      model: { id: 'default' },
      mcpServers: { dsh: { url: 'http://127.0.0.1:9/token' } },
    })
    const options = create.mock.calls[0]?.[0]
    if (options === undefined) throw new Error('agent was not created')
    try {
      expect(options.tools).toEqual(['mcp'])
      expect(options.mcpServers).toEqual({
        dsh: { type: 'http', url: 'http://127.0.0.1:9/token' },
      })
      expect(options.local.hostMcpBridgeUrls).toEqual(['http://127.0.0.1:9/token'])
      expect(options.local.settingSources).toEqual([])
    } finally {
      agent.close()
    }
  })

  it('关闭 agent 失败时仍然删掉工作目录', async () => {
    let cwd = ''
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: {
        async create(options) {
          cwd = options.local.cwd
          return {
            async send() {
              throw new Error('unused')
            },
            close() {
              throw new Error('close failed')
            },
          }
        },
      },
    }))
    const agent = await runtime.createLocalAgent({ apiKey: 'crsr_test_key', model: { id: 'default' } })
    expect(cwd).not.toBe('')
    expect(() => agent.close()).not.toThrow()
    expect(existsSync(cwd)).toBe(false)
  })

  it('创建 agent 失败时删掉目录，并保留原来的错误', async () => {
    let cwd = ''
    const runtime = createCursorSdkRuntime(() => ({
      Cursor: { models: { list: async () => [] } },
      Agent: {
        async create(options) {
          cwd = options.local.cwd
          throw new Error('create failed')
        },
      },
    }))
    await expect(runtime.createLocalAgent({
      apiKey: 'crsr_test_key',
      model: { id: 'default' },
    })).rejects.toThrow('create failed')
    expect(cwd).not.toBe('')
    expect(existsSync(cwd)).toBe(false)
  })

  it('只有 sdk-runtime 提到 @cursor/sdk', () => {
    const hits = sourceFiles(join(import.meta.dirname, '../src')).filter((path) => {
      return readFileSync(path, 'utf8').includes('@cursor/sdk')
    }).map(path => path.replaceAll('\\', '/'))
    expect(hits).toEqual([expect.stringMatching(/\/src\/sdk-runtime\.ts$/)])
  })
})
