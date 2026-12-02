/**
 * 唯一直接调用 `@cursor/sdk` 的模块。
 *
 * 测试换成运行时替身。这里用 `createRequire` 而不是静态导入，
 * 这样命令行入口的依赖图里不会出现包名导入。
 *
 * 本地 agent 固定只开放 MCP 工具、不加载设置来源。工作目录在插件数据目录下新建，用完就删。
 * 不传 systemPrompt。工单 09 才会复用会话。
 * 调用方传来回环 MCP 时才登记；工具始终只有 mcp，原生读写和 shell 不可用。
 *
 * @module dsh-cursor-connect/sdk-runtime
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import type { CursorBrowserLoginRuntime } from './auth.ts'
import { CURSOR_LOGIN_BACKEND, isBrowserCredential } from './auth-store.ts'
import { resolveDshHome } from './credentials.ts'
import type {
  CursorChatRuntime,
  CursorListedModel,
  CursorLocalAgent,
  CursorModelParameter,
  CursorModelSelection,
  CursorModelVariant,
  CursorPrompt,
  CursorPromptImage,
  CursorRunResult,
  CursorStreamEvent,
  CursorUsage,
} from './chat-runtime.ts'
import { hasUnsupportedLocalImage } from './chat-runtime.ts'
import type { CursorSdkRuntime } from './probe.ts'

type SdkLogin = typeof import('@cursor/sdk').Cursor.auth.login
type SdkCredentialStore = import('@cursor/sdk').SdkCredentialStore

interface CursorSdkModule {
  Cursor: {
    auth?: { login: SdkLogin }
    models: {
      list(options?: { apiKey?: string }): Promise<readonly unknown[]>
    }
  }
  InMemoryCredentialStore?: new () => SdkCredentialStore
  Agent?: {
    create(options: SdkCreateOptions): Promise<SdkAgent>
  }
}

interface SdkCreateOptions {
  name: string
  apiKey: string
  model: { id: string, params?: readonly { id: string, value: string }[], maxMode?: boolean }
  tools: ['mcp']
  mcpServers?: Record<string, { type: 'http', url: string }>
  local: {
    cwd: string
    settingSources: []
    enableAgentRetries: false
    hostMcpBridgeUrls?: string[]
  }
}

interface SdkAgent {
  send(message: string | { text: string, images?: ReadonlyArray<{ data: string, mimeType: string }> }): Promise<SdkRun>
  close(): void
}

interface SdkRun {
  stream(): AsyncIterable<unknown>
  cancel(): Promise<void>
  wait(): Promise<unknown>
}

/**
 * 从已安装的包读版本。
 *
 * `@cursor/sdk` 的 exports 不暴露 `package.json`，所以不能 `require` 那个子路径。
 * 只解析入口再往上找包清单，避免为了版本号把 SDK 本体加载进来。
 */
function installedSdkVersion(): string | null {
  try {
    const require = createRequire(import.meta.url)
    let dir = dirname(require.resolve('@cursor/sdk'))
    for (let hop = 0; hop < 6; hop += 1) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
          name?: unknown
          version?: unknown
        }
        if (pkg.name === '@cursor/sdk' && typeof pkg.version === 'string' && pkg.version !== '') {
          return pkg.version
        }
      } catch {
        // 这一层不是包根目录。
      }
      const parent = dirname(dir)
      if (parent === dir) return null
      dir = parent
    }
    return null
  } catch {
    return null
  }
}

function loadCursorSdk(): CursorSdkModule {
  const require = createRequire(import.meta.url)
  return require('@cursor/sdk') as CursorSdkModule
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function listedModel(value: unknown): CursorListedModel | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '') return undefined
  const model: CursorListedModel = { id: value.id }
  if (typeof value.displayName === 'string' && value.displayName !== '') model.displayName = value.displayName
  const parameters = modelParameters(value.parameters)
  if (parameters !== undefined) model.parameters = parameters
  const variants = modelVariants(value.variants)
  if (variants !== undefined) model.variants = variants
  return model
}

function modelParameters(value: unknown): readonly CursorModelParameter[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parameters: CursorModelParameter[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') continue
    const values = Array.isArray(item.values)
      ? item.values.flatMap(entry => {
        if (!isRecord(entry) || typeof entry.value !== 'string' || entry.value === '') return []
        const option: { value: string, displayName?: string } = { value: entry.value }
        if (typeof entry.displayName === 'string' && entry.displayName !== '') option.displayName = entry.displayName
        return [option]
      })
      : []
    const parameter: CursorModelParameter = { id: item.id, values }
    if (typeof item.displayName === 'string' && item.displayName !== '') parameter.displayName = item.displayName
    parameters.push(parameter)
  }
  return parameters.length === 0 ? undefined : parameters
}

function modelVariants(value: unknown): readonly CursorModelVariant[] | undefined {
  if (!Array.isArray(value)) return undefined
  const variants: CursorModelVariant[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const params = Array.isArray(item.params)
      ? item.params.flatMap(entry => {
        if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.value !== 'string') return []
        return [{ id: entry.id, value: entry.value }]
      })
      : []
    const variant: CursorModelVariant = { params }
    if (item.isDefault === true) variant.isDefault = true
    if (item.isMaxMode === true) variant.isMaxMode = true
    variants.push(variant)
  }
  return variants
}

function numberField(value: unknown, name: string): number | undefined {
  if (!isRecord(value)) return undefined
  const field = value[name]
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined
}

function usageOf(value: unknown): CursorUsage | undefined {
  const inputTokens = numberField(value, 'inputTokens')
  const outputTokens = numberField(value, 'outputTokens')
  const cacheReadTokens = numberField(value, 'cacheReadTokens')
  const cacheWriteTokens = numberField(value, 'cacheWriteTokens')
  const totalTokens = numberField(value, 'totalTokens')
  if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined
    || cacheWriteTokens === undefined || totalTokens === undefined) {
    return undefined
  }
  const usage: CursorUsage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens }
  const reasoningTokens = numberField(value, 'reasoningTokens')
  // SDK 将推理量定义为输出 token 的子集。
  if (reasoningTokens !== undefined && Number.isSafeInteger(reasoningTokens)
    && reasoningTokens >= 0 && reasoningTokens <= outputTokens) {
    usage.reasoningTokens = reasoningTokens
  }
  return usage
}

function assistantText(value: Record<string, unknown>): string {
  if (!isRecord(value.message) || !Array.isArray(value.message.content)) return ''
  const parts: string[] = []
  for (const block of value.message.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

/**
 * 把一条 SDK 流事件收成 shim 用的事件。
 * 思考完成标记（空文本）和工具块在工单 05 里不转发。
 */
export function toCursorStreamEvent(value: unknown): CursorStreamEvent | undefined {
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'thinking' && typeof value.text === 'string' && value.text !== '') {
    return { type: 'thinking', text: value.text }
  }
  if (value.type === 'assistant') {
    const text = assistantText(value)
    return text === '' ? undefined : { type: 'assistant', text }
  }
  if (value.type === 'usage') {
    const usage = usageOf(value.usage)
    return usage === undefined ? undefined : { type: 'usage', usage }
  }
  if (value.type === 'summary') {
    // error 且没有 fallback 时对话还在。running 还没写完，不能先当成已经压缩。
    // completed，或 fallback 已经留下删减后的记录，之后都不能再复用。
    if (value.status === 'completed' || value.fallback === true) return { type: 'summary' }
    return undefined
  }
  if (value.type === 'status' && typeof value.status === 'string') {
    if (typeof value.message === 'string' && value.message !== '') {
      return { type: 'status', status: value.status, message: value.message }
    }
    return { type: 'status', status: value.status }
  }
  return undefined
}

function runResult(value: unknown): CursorRunResult {
  if (!isRecord(value) || typeof value.status !== 'string') {
    return { status: 'error', errorMessage: 'cursor run failed' }
  }
  const result: CursorRunResult = { status: value.status }
  if (isRecord(value.error)) {
    if (typeof value.error.name === 'string' && value.error.name !== '') result.errorName = value.error.name
    if (typeof value.error.status === 'number') result.errorStatus = value.error.status
    if (typeof value.error.code === 'string' && value.error.code !== '') result.errorCode = value.error.code
    if (typeof value.error.message === 'string' && value.error.message !== '') result.errorMessage = value.error.message
  }
  const usage = usageOf(value.usage)
  if (usage !== undefined) result.usage = usage
  return result
}

function sdkModel(selection: CursorModelSelection): SdkCreateOptions['model'] {
  const model: SdkCreateOptions['model'] = { id: selection.id }
  if (selection.params !== undefined && selection.params.length > 0) {
    model.params = selection.params.map(param => ({ id: param.id, value: param.value }))
  }
  if (selection.maxMode === true) model.maxMode = true
  return model
}

function sdkImages(images: readonly CursorPromptImage[]): Array<{ data: string, mimeType: string }> {
  const mapped: Array<{ data: string, mimeType: string }> = []
  for (const image of images) {
    if (image.data !== undefined && image.mimeType !== undefined) {
      mapped.push({ data: image.data, mimeType: image.mimeType })
    }
  }
  return mapped
}

function sdkMessage(prompt: string | CursorPrompt): string | { text: string, images: Array<{ data: string, mimeType: string }> } {
  if (typeof prompt === 'string') return prompt
  if (hasUnsupportedLocalImage(prompt.images ?? [])) {
    throw new Error('url images are not supported')
  }
  const images = sdkImages(prompt.images ?? [])
  if (images.length === 0) return prompt.text
  return { text: prompt.text, images }
}

function wrapAgent(agent: SdkAgent, cwd: string): CursorLocalAgent {
  return {
    async send(prompt) {
      const run = await agent.send(sdkMessage(prompt))
      return {
        async *stream() {
          for await (const event of run.stream()) {
            const mapped = toCursorStreamEvent(event)
            if (mapped !== undefined) yield mapped
          }
        },
        cancel: () => run.cancel(),
        async wait() {
          return runResult(await run.wait())
        },
      }
    },
    close() {
      try {
        agent.close()
      } catch {
        // 关闭失败不能挡住目录删除，也不能从 finally 里盖住对话错误。
      }
      try {
        rmSync(cwd, { recursive: true, force: true })
      } catch {
        // 删不掉时留下的是空目录，不把清理失败当成模型错误。
      }
    },
  }
}

/** 生产环境的 SDK 运行时。Key 只作为参数传入，不改进程环境变量。 */
export function createCursorSdkRuntime(
  load: () => CursorSdkModule = loadCursorSdk,
): CursorSdkRuntime & CursorChatRuntime & CursorBrowserLoginRuntime {
  return {
    version: installedSdkVersion,
    async login({ signal, onLoginUrl }) {
      const sdk = load()
      if (sdk.Cursor.auth === undefined || sdk.InMemoryCredentialStore === undefined) {
        throw new Error('cursor browser login unavailable')
      }
      const store = new sdk.InMemoryCredentialStore()
      await sdk.Cursor.auth.login({
        store, signal, onLoginUrl, openBrowser: false,
        backendUrl: CURSOR_LOGIN_BACKEND, websiteUrl: 'https://cursor.com', apiKeyName: 'DSH Cursor Connect',
      })
      signal.throwIfAborted()
      const credentials = await store.load()
      if (!isBrowserCredential(credentials)) throw new Error('invalid cursor login response')
      return credentials
    },
    async listModels(apiKey) {
      const models = await this.listCatalog(apiKey)
      return models.map(model => ({ id: model.id }))
    },
    async listCatalog(apiKey) {
      const sdk = load()
      const models = await sdk.Cursor.models.list({ apiKey })
      return models.flatMap(model => {
        const listed = listedModel(model)
        return listed === undefined ? [] : [listed]
      })
    },
    async createLocalAgent(input) {
      const root = join(resolveDshHome(), 'dsh-cursor-connect', 'agents')
      mkdirSync(root, { recursive: true })
      const cwd = mkdtempSync(join(root, 'run-'))
      try {
        const sdk = load()
        if (sdk.Agent === undefined) throw new Error('cursor agent unavailable')
        const mcpServers = input.mcpServers === undefined
          ? undefined
          : Object.fromEntries(Object.entries(input.mcpServers).map(([name, server]) => [
              name,
              { type: 'http' as const, url: server.url },
            ]))
        const bridgeUrls = mcpServers === undefined ? [] : Object.values(mcpServers).map(server => server.url)
        const agent = await sdk.Agent.create({
          name: 'dsh-cursor-connect',
          apiKey: input.apiKey,
          model: sdkModel(input.model),
          tools: ['mcp'],
          ...mcpServers === undefined ? {} : { mcpServers },
          local: {
            cwd,
            settingSources: [],
            enableAgentRetries: false,
            ...bridgeUrls.length === 0 ? {} : { hostMcpBridgeUrls: bridgeUrls },
          },
        })
        return wrapAgent(agent, cwd)
      } catch (error) {
        try {
          rmSync(cwd, { recursive: true, force: true })
        } catch {
          // 创建已经失败。删目录失败不能盖住原来的错误。
        }
        throw error
      }
    },
  }
}
