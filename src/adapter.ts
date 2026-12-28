/**
 * 把 Cursor 登记成走回环 shim 的 OpenAI completions provider。
 *
 * 鉴权是惰性的：pi-ai 的 auth 平面不持有 Cursor Key，
 * 每次请求的 apiKey 是 shim 的进程内令牌。
 * 不支持对话中途的系统消息，系统提示词由转写内联进首条用户消息。
 *
 * @module dsh-cursor-connect/adapter
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmAdapter,
  LlmConfigurableProvider,
  LlmDiscoveredModel,
  LlmModelDiscoveryRequest,
  LlmModelInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiAdapterOptions, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import type { AuthContext, CredentialStore, Model, Provider, ProviderStreams, StreamOptions, TranscriptContext } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import type { CatalogModel } from './catalog.ts'
import { maxOutputTokens } from './catalog.ts'
import { classifyCursorChatFailure } from './chat-error.ts'
import type { CursorModelSelection } from './chat-runtime.ts'
import { DSH_TOOL_PREFIX } from './mcp-bridge.ts'
import { CURSOR_ADAPTER_REQUEST_HEADER, type CursorAdapterModelSnapshot, type CursorShim } from './shim.ts'
import { CURSOR_PLUGIN_ID } from './status-paths.ts'
import { dataUrlImage, TOOL_RESULT_IMAGE_NOTE } from './transcript.ts'

export const CURSOR_PROVIDER = 'cursor'
export const CURSOR_PROVIDER_NAME = 'Cursor'

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

const IMAGE_BUDGETS = {
  maxRequestImageBytes: 20 * 1024 * 1024,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImagePixelBudget: 2048 * 2048,
  // 0.3 起按 20 份均分 Base64 请求预算，再应用单图原始字节上限。0.2 只读旧字段。
  requestImageBudgetCount: 20,
  maxImageBytes: 1024 * 1024,
  requestImageMaxBytes: 1024 * 1024,
} as const

const credentials: CredentialStore = {
  async read() { return undefined },
  async list() { return [] },
  async modify(_providerId, fn) { return fn(undefined) },
  async delete() {},
}

const authContext: AuthContext = {
  async env() { return undefined },
  async fileExists() { return false },
}

export type CursorAdapterSource = Pick<CursorShim, 'baseUrl' | 'secret' | 'identitySignal' | 'captureAdapterRequest'>

interface CursorRequestScope {
  requestId: string
  reasoningEffort: GenerateOptions['reasoningEffort']
}

interface CursorModelScope {
  readonly identitySignal: AbortSignal
  run<T>(callback: () => T): T
  model(provider: string, id: string): CatalogModel | undefined
  selection: ((model: string) => (reasoningEffort?: string) => CursorModelSelection) | undefined
}

/**
 * 适配器读的是活目录。shim 端口要等监听成功后才写进模型的 baseUrl。
 */
export function createCursorAdapter(source: {
  shim: CursorAdapterSource
  models: () => readonly CatalogModel[]
  prepareSelection?: (model: string) => (reasoningEffort?: string) => CursorModelSelection
  resolveAttachments?: PiAiAdapterOptions['resolveAttachments']
}): PiAiAdapter {
  const modelScope = new AsyncLocalStorage<readonly Model<'openai-completions'>[]>()
  const buildModels = (catalog: readonly CatalogModel[] = source.models()): Model<'openai-completions'>[] => {
    if (source.shim.baseUrl === '') return []
    const baseUrl = `${source.shim.baseUrl}/v1`
    return catalog.map(model => ({
      id: model.id,
      name: model.name,
      api: 'openai-completions' as const,
      provider: CURSOR_PROVIDER,
      baseUrl,
      input: model.supportsImages === true ? ['text' as const, 'image' as const] : ['text' as const],
      cost: NO_COST,
      contextWindow: model.contextTokens,
      maxTokens: maxOutputTokens(model.contextTokens),
      reasoning: model.thinkingLevelMap !== undefined,
      ...model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap },
      compat: {
        supportsDeveloperRole: false,
        supportsMidConvoSystemMessages: false,
      },
    }))
  }

  const requestScope = new AsyncLocalStorage<CursorRequestScope>()
  const base = createProvider({
    id: CURSOR_PROVIDER,
    name: CURSOR_PROVIDER_NAME,
    auth: {
      apiKey: {
        name: 'Cursor shim token',
        // 必须返回对象。返回 undefined 时，pi-ai 会报 provider 未配置。
        // 真正的令牌由 resolveApiKey 按请求交给 pi-ai，不进这条 auth 平面。
        async resolve({ credential }) {
          const apiKey = credential?.key
          return {
            auth: apiKey === undefined || apiKey.length === 0 ? {} : { apiKey },
            source: 'Cursor shim token',
          }
        },
      },
    },
    models: buildModels(),
    api: cursorProviderStreams(openAICompletionsApi(), requestScope),
  })

  const provider: Provider<'openai-completions'> = {
    ...base,
    getModels: () => [...(modelScope.getStore() ?? buildModels())],
  }

  const profile: ResolvedPiAiProviderProfile = {
    provider: CURSOR_PROVIDER,
    displayName: CURSOR_PROVIDER_NAME,
    streamIdleTimeoutMs: 300_000,
    ...IMAGE_BUDGETS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-cursor-connect retryPolicy'),
    piProvider: provider,
    modelErrors: new Map(),
    configuredMaxTokens: new Map(),
  }
  const profiles = new Map<string, ResolvedPiAiProviderProfile>([[CURSOR_PROVIDER, profile]])

  return new CursorPiAiAdapter({
    profiles: () => profiles,
    auth: { credentials, authContext },
    resolveApiKey: async () => source.shim.secret,
    prepareHeaders(request, headers) {
      // 会话编号只用来分开相同内容的对话，不进模型请求正文。
      if (request.sessionId !== undefined && request.sessionId !== '') {
        headers.set('x-session-id', request.sessionId)
      }
      return headers
    },
    ...source.resolveAttachments === undefined ? {} : { resolveAttachments: source.resolveAttachments },
  }, requestScope, source.shim, () => {
    const catalog = source.models()
    const models = buildModels(catalog)
    return {
      identitySignal: source.shim.identitySignal,
      run: callback => modelScope.run(models, callback),
      model: (provider, id) => provider === CURSOR_PROVIDER ? catalog.find(model => model.id === id) : undefined,
      selection: source.prepareSelection,
    }
  })
}

/** 直接调用和宿主准备的调用共用工具结果过滤、回合取消和用量映射。 */
class CursorPiAiAdapter extends PiAiAdapter {
  constructor(
    options: PiAiAdapterOptions,
    private readonly requestScope: AsyncLocalStorage<CursorRequestScope>,
    private readonly shim: CursorAdapterSource,
    private readonly captureModels: () => CursorModelScope,
  ) {
    super(options)
  }

  /** 目录胶囊由宿主传给当前标签渲染器，不依赖本插件先取得 single 槽。 */
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await super.listModels(provider)
    return models.map(model => ({
      ...model,
      badge: { text: CURSOR_PROVIDER_NAME, tone: 'neutral' },
    }))
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return (await this.prepareCall(provider, model, signal)).model
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const models = this.captureModels()
    const model = models.model(options.provider, options.model)
    const snapshot = modelSnapshot(model, models.selection)
    const request = cursorRequest(options, model?.defaultThinkingLevel)
    return this.streamWithRequest(super.stream(deduplicateToolResultBatches(request)), request, models, snapshot)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    // 默认档位、能力目录和 SDK 参数共同捕获，避免延迟派发时与新设置混用。
    const models = this.captureModels()
    const catalogModel = models.model(provider, model)
    const snapshot = modelSnapshot(catalogModel, models.selection)
    const defaultLevel = catalogModel?.defaultThinkingLevel
    const prepared = await models.run(() => super.prepareCall(provider, model, signal))
    const info = prepared.model
    const reasoning = info.reasoning
    const defaultEffort = reasoning?.efforts.find(effort => effort.id === defaultLevel)?.id
    // DSH 0.3 会从 pi-ai 推断默认 off 并写进调用配置。自定义档位无法映射时，
    // 保留可手选的档位，省略默认值，交给已捕获的 Cursor 参数解析器决定。
    const resolved = reasoning === undefined ? info : {
      ...info,
      reasoning: { efforts: reasoning.efforts, ...defaultEffort === undefined ? {} : { defaultEffort } },
    }
    return {
      ...prepared,
      model: resolved,
      stream: options => {
        const request = cursorRequest(options, defaultEffort)
        return this.streamWithRequest(prepared.stream(deduplicateToolResultBatches(request)), request, models, snapshot)
      },
    }
  }

  private async *streamWithRequest(
    stream: AsyncIterable<StreamChunk>,
    options: GenerateOptions,
    models: CursorModelScope,
    snapshot: CursorAdapterModelSnapshot | undefined,
  ): AsyncGenerator<StreamChunk> {
    const iterator = stream[Symbol.asyncIterator]()
    // 保留准备时身份和宿主回合的信号。pi-ai 的流结束时会取消它自己的信号。
    const signal = options.signal === undefined
      ? models.identitySignal
      : AbortSignal.any([options.signal, models.identitySignal])
    const capture = this.shim.captureAdapterRequest(signal, snapshot, toolReminders(options.messages))
    const scope: CursorRequestScope = { requestId: capture.requestId, reasoningEffort: options.reasoningEffort }
    try {
      while (true) {
        // 宿主按需迭代，ProviderStreams 在消费流时才开始工作。
        const result = await models.run(() => this.requestScope.run(scope, () => iterator.next()))
        if (result.done) return
        const chunk = result.value
        if (chunk.type === 'finish' && chunk.reason.kind === 'error'
          && chunk.reason.failure.code === 'INVALID_REQUEST') {
          const failure = classifyCursorChatFailure(chunk.reason.failure.message)
          if (failure.code === 'model_region_unavailable' || failure.kind === 'policy') {
            // 宿主已有分类，只清除 pi-ai 包装的 HTTP/JSON 文本，不透传 SDK 异常原文。
            yield {
              ...chunk,
              reason: {
                ...chunk.reason,
                failure: { ...chunk.reason.failure, message: failure.message },
              },
            }
            continue
          }
        }
        if (chunk.type === 'usage') {
          // 正常结束时，累计用量通过本次请求独立传回，避免 pi-ai 将其视为单次上下文。
          // 缺少 SDK 样本时忽略 pi-ai 生成的零值。缓存读取已包括在输入里。
          const usage = capture.usage
          if (usage === undefined) continue
          // DSH 按输入和输出分项判断窗口与压缩，回合详情另读 totalTokens。
          // 多次调用合并时，所有分项须来自同一次调用，缺失的明细不能用汇总值代替。
          const last = capture.lastCallUsage
          const cacheReadTokens = last?.cacheReadTokens ?? usage.prompt_tokens_details.cached_tokens
          const reasoningTokens = last === undefined ? usage.completion_tokens_details?.reasoning_tokens : last.reasoningTokens
          yield {
            type: 'usage',
            usage: {
              inputTokens: (last?.inputTokens ?? usage.prompt_tokens) - cacheReadTokens,
              outputTokens: last?.outputTokens ?? usage.completion_tokens,
              totalTokens: usage.total_tokens,
              ...cacheReadTokens > 0 ? { cacheReadTokens } : {},
              ...reasoningTokens === undefined ? {} : { reasoningTokens },
            },
          }
          continue
        }
        yield chunk
      }
    } finally {
      capture.dispose()
      await iterator.return?.()
    }
  }
}

/** 未接入目录的适配器调用保留 shim 原有解析行为。 */
function modelSnapshot(
  model: CatalogModel | undefined,
  prepare: CursorModelScope['selection'],
): CursorAdapterModelSnapshot | undefined {
  if (model === undefined || prepare === undefined) return undefined
  return {
    modelId: model.id,
    contextTokens: model.contextTokens,
    supportsImages: model.supportsImages === true,
    selection: prepare(model.id),
  }
}

/** 两个调用入口都按本轮清单提供工具，思考档位优先采用会话手动选择。 */
function cursorRequest(options: GenerateOptions, defaultLevel: string | undefined): GenerateOptions {
  const request = withoutDeferredTools(options)
  if (request.reasoningEffort !== undefined || defaultLevel === undefined) return request
  return { ...request, reasoningEffort: ReasoningEffortId(defaultLevel) }
}

/**
 * 路由未声明 toolUpdate 时，DSH 0.3 会移除 deferLoading 标记。
 * 历史仅用于找回每个工具最近的标记，是否仍在本轮、参数与排列顺序都以当前清单为准。
 */
function withoutDeferredTools(options: GenerateOptions): GenerateOptions {
  const { tools, toolHistory } = options
  if (tools === undefined || tools.length === 0) return options
  const deferred = new Map(toolHistory?.tools.map(tool => [tool.name, tool.deferLoading]))
  for (const update of toolHistory?.updates ?? []) {
    for (const tool of update.additions) {
      deferred.set(tool.name, tool.deferLoading)
    }
  }
  let hasDeferredMcp = false
  const visible = tools.filter(tool => {
    if (tool.deferLoading !== true && deferred.get(tool.name) !== true) return true
    if (tool.name.startsWith('mcp__')) {
      hasDeferredMcp = true
    }
    return false
  })
  if (visible.length === tools.length) return options
  const index = visible.findIndex(tool => tool.name === 'mcp_execute_tool')
  const execute = visible[index]
  if (hasDeferredMcp && execute !== undefined) {
    const discovery = ['mcp_search_tools', 'mcp_describe_tool']
      .filter(name => visible.some(tool => tool.name === name))
      .map(name => `${DSH_TOOL_PREFIX}${name}`)
    const first = discovery.length === 0 ? '' : `Use ${discovery.join(' then ')} first. `
    const hint = `${first}Pass the exact mcp__<server>__<tool> name and matching arguments here. `
      + 'For long tasks, prefer a short wait if supported, then poll the returned job ID. '
      + 'Do not restart a job just because a call timed out.'
    visible[index] = { ...execute, description: `${execute.description}\n${hint}` }
  }
  return { ...options, tools: visible }
}

// 这些来源由 DSH 的消息生产者声明。pi-ai 序列化以后只剩 user 角色，无法再区分用户输入。
const TOOL_REMINDER_SOURCES = new Set(['time-context', 'runtime-context', 'tool-jobs'])

/** 仅记录紧跟工具结果的纯文本通知。遇到真实输入、摘要或未知来源时保留完整重建语义。 */
function toolReminders(messages: GenerateOptions['messages']): string[] {
  const texts: string[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'tool') {
      return texts.length > 0 && hasCompleteToolBatch(messages, index) ? texts.reverse() : []
    }
    if (message?.role !== 'user' || !TOOL_REMINDER_SOURCES.has(message.source?.kind ?? '')) return []
    const [block] = message.content
    if (message.content.length !== 1 || block?.type !== 'text' || block.text === '') return []
    texts.push(block.text)
  }
  return []
}

/** pi-ai 会给缺失的并行结果合成占位。附加提醒前先核对宿主实际收到的编号。 */
function hasCompleteToolBatch(messages: GenerateOptions['messages'], last: number): boolean {
  const results = new Set<string>()
  for (let cursor = last; cursor >= 0; cursor -= 1) {
    const message = messages[cursor]
    if (message?.role === 'tool') {
      results.add(message.toolCallId)
      continue
    }
    if (message?.role !== 'assistant') return false
    const calls = message.content.filter(block => block.type === 'tool-call')
    return calls.length === results.size && calls.every(call => results.delete(call.id))
  }
  return false
}

/** 同批每个调用只保留首份结果，文本、图片和失败状态一起保留或排除。 */
function deduplicateToolResultBatches(options: GenerateOptions): GenerateOptions {
  const seen = new Set<string>()
  const messages = options.messages.filter(message => {
    if (message.role !== 'tool') {
      seen.clear()
      return true
    }
    if (seen.has(message.toolCallId)) return false
    seen.add(message.toolCallId)
    return true
  })
  return messages.length === options.messages.length ? options : { ...options, messages }
}

/** 写回工具失败标记，并让同一次回环响应关联到当前适配器调用。 */
function cursorProviderStreams(streams: ProviderStreams, requestScope: AsyncLocalStorage<CursorRequestScope>): ProviderStreams {
  const cursorOptions = (context: TranscriptContext, options?: StreamOptions): StreamOptions => {
    const scope = requestScope.getStore()
    return {
      ...options,
      ...scope === undefined ? {} : {
        headers: { ...options?.headers, [CURSOR_ADAPTER_REQUEST_HEADER]: scope.requestId },
      },
      async onPayload(payload, current) {
        // pi-ai 的 OpenAI 序列化会丢掉 toolResult.isError，重建文本需要这个标记。
        const replaced = await options?.onPayload?.(payload, current)
        const annotated = annotateFailedTools(replaced ?? payload, context)
        // pi-ai 把未指定与显式 off 合并处理；回环必须保留两者的区别，才能跟随插件默认。
        if (scope === undefined || scope.reasoningEffort !== undefined
          || typeof annotated !== 'object' || annotated === null || !('reasoning_effort' in annotated)) return annotated
        const { reasoning_effort: _effort, ...rest } = annotated
        return rest
      },
    }
  }
  return {
    ...streams,
    stream(model, context, options) {
      return streams.stream(model, context, cursorOptions(context, options))
    },
    // 宿主走 streamSimple，回调须传入这一入口。
    streamSimple(model, context, options) {
      return streams.streamSimple(model, context, cursorOptions(context, options))
    },
  }
}

interface TaggedImage {
  id: string
  data: string
  mimeType: string
}

function annotateFailedTools(payload: unknown, context: TranscriptContext): unknown {
  if (typeof payload !== 'object' || payload === null || !('messages' in payload)) return payload
  const messages = payload.messages
  if (!Array.isArray(messages)) return payload
  const serializedByOriginal = serializedIdsByOriginal(context, messages)
  const failed = new Set<string>()
  const imagesById = new Map<string, TaggedImage[]>()
  for (const message of context.messages) {
    if (message.role !== 'toolResult') continue
    const id = serializedByOriginal.get(message.toolCallId) ?? message.toolCallId
    if (message.isError === true) failed.add(id)
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type !== 'image') continue
      const images = imagesById.get(id) ?? []
      images.push({ id, data: block.data, mimeType: block.mimeType })
      imagesById.set(id, images)
    }
  }
  if (failed.size === 0 && imagesById.size === 0) return payload
  return {
    ...payload,
    messages: messages.map((message, index) => annotateMessage(message, messages, index, failed, imagesById)),
  }
}

/**
 * pi-ai 会整段跳过 error/aborted 的助手轮次。
 * 只把仍会写进 assistant.tool_calls 的调用按顺序对上序列化编号。
 */
function serializedIdsByOriginal(context: TranscriptContext, messages: readonly unknown[]): Map<string, string> {
  const originalIds: string[] = []
  for (const message of context.messages) {
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'toolCall') originalIds.push(block.id)
    }
  }
  const serializedIds = payloadToolCallIds(messages)
  const mapped = new Map<string, string>()
  const count = Math.min(originalIds.length, serializedIds.length)
  for (let index = 0; index < count; index += 1) {
    const original = originalIds[index]
    const serialized = serializedIds[index]
    if (original !== undefined && serialized !== undefined) mapped.set(original, serialized)
  }
  // 被跳过的助手轮次没有 tool_calls，但工具结果还在，而且编号可能已经改写。
  const payloadResultIds = payloadToolResultIds(messages)
  let payloadIndex = 0
  for (const message of context.messages) {
    if (message.role !== 'toolResult') continue
    const known = mapped.get(message.toolCallId)
    if (known !== undefined) {
      while (payloadIndex < payloadResultIds.length && payloadResultIds[payloadIndex] !== known) payloadIndex += 1
      if (payloadIndex < payloadResultIds.length) payloadIndex += 1
      continue
    }
    const serialized = payloadResultIds[payloadIndex]
    if (serialized === undefined) continue
    mapped.set(message.toolCallId, serialized)
    payloadIndex += 1
  }
  return mapped
}

function payloadToolResultIds(messages: readonly unknown[]): string[] {
  const ids: string[] = []
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const record = message as { role?: unknown, tool_call_id?: unknown }
    if (record.role === 'tool' && typeof record.tool_call_id === 'string') ids.push(record.tool_call_id)
  }
  return ids
}

function payloadToolCallIds(messages: readonly unknown[]): string[] {
  const ids: string[] = []
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const record = message as { role?: unknown, tool_calls?: unknown }
    if (record.role !== 'assistant' || !Array.isArray(record.tool_calls)) continue
    for (const call of record.tool_calls) {
      if (typeof call === 'object' && call !== null && 'id' in call && typeof call.id === 'string') ids.push(call.id)
    }
  }
  return ids
}

function annotateMessage(
  message: unknown,
  messages: readonly unknown[],
  index: number,
  failed: ReadonlySet<string>,
  imagesById: ReadonlyMap<string, readonly TaggedImage[]>,
): unknown {
  if (typeof message !== 'object' || message === null) return message
  const record = message as { role?: unknown, tool_call_id?: unknown, content?: unknown }
  if (record.role === 'tool' && typeof record.tool_call_id === 'string' && failed.has(record.tool_call_id)) {
    return { ...record, is_error: true }
  }
  const batchIds = precedingToolIds(messages, index)
  const batchImages = batchIds.flatMap(id => imagesById.get(id) ?? [])
  if (!isSyntheticImageBatch(record, batchImages)) return message
  const content: unknown[] = []
  for (const image of batchImages) {
    content.push({ type: 'text', text: `tool image ${image.id}` })
    content.push({
      type: 'image_url',
      image_url: { url: `data:${image.mimeType};base64,${image.data}` },
    })
  }
  return { ...record, dsh_tool_image_carrier: true, content }
}

/** 紧挨在这条用户消息前面的工具结果编号，按对话顺序。 */
function precedingToolIds(messages: readonly unknown[], index: number): string[] {
  const ids: string[] = []
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor]
    if (typeof message !== 'object' || message === null) break
    const record = message as { role?: unknown, tool_call_id?: unknown }
    if (record.role !== 'tool') break
    if (typeof record.tool_call_id === 'string' && record.tool_call_id !== '') ids.push(record.tool_call_id)
  }
  ids.reverse()
  return ids
}

/**
 * 合成图片消息必须紧跟这一批工具结果，正文只有固定说明，图片字节也和这批一致。
 * 用户自己写下同一句说明时，原文字和图片都留下。
 */
function isSyntheticImageBatch(
  message: { role?: unknown, content?: unknown },
  batchImages: readonly TaggedImage[],
): boolean {
  if (message.role !== 'user' || !Array.isArray(message.content) || batchImages.length === 0) return false
  const found: string[] = []
  let sawNote = false
  for (const part of message.content) {
    if (typeof part !== 'object' || part === null || !('type' in part)) return false
    if (part.type === 'text') {
      if (!('text' in part) || part.text !== TOOL_RESULT_IMAGE_NOTE) return false
      sawNote = true
      continue
    }
    if (part.type !== 'image_url' || !('image_url' in part)) return false
    const url = part.image_url
    if (typeof url !== 'object' || url === null || !('url' in url) || typeof url.url !== 'string') return false
    const image = dataUrlImage(url.url)
    if (image === undefined) return false
    found.push(image.data)
  }
  if (!sawNote || found.length !== batchImages.length) return false
  return found.every((data, imageIndex) => data === batchImages[imageIndex]?.data)
}

interface AdapterHandle {
  (): void
  replace(providers: string[]): void
}

export interface CursorLlmHost {
  registerAdapter(providers: string[], adapter: LlmAdapter): AdapterHandle
  registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): () => void
  registerModelDiscovery(
    settingsNs: string,
    discover: (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>,
  ): () => void
}

export interface CursorProviderRegistration {
  dispose(): void
  notify(): void
}

/**
 * 登记 provider、可配置目录和模型发现。中途失败时放开已经拿到的句柄。
 */
export function registerCursorProvider(
  llm: CursorLlmHost,
  adapter: LlmAdapter,
  discover: (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>,
): CursorProviderRegistration {
  const releases: Array<() => void> = []
  try {
    const adapterHandle = llm.registerAdapter([CURSOR_PROVIDER], adapter)
    releases.push(adapterHandle)
    releases.push(llm.registerConfigurableProviders([{
      provider: CURSOR_PROVIDER,
      displayName: CURSOR_PROVIDER_NAME,
      settingsNs: CURSOR_PLUGIN_ID,
      settingsPath: [],
      declared: false,
    }]))
    releases.push(llm.registerModelDiscovery(CURSOR_PLUGIN_ID, discover))
    return {
      dispose() {
        for (const release of releases.splice(0)) {
          try { release() } catch {
            // 宿主卸载时句柄可能已经放过一次。
          }
        }
      },
      notify() {
        adapterHandle.replace([CURSOR_PROVIDER])
      },
    }
  } catch (error) {
    for (const release of releases.splice(0)) {
      try { release() } catch {
        // 回滚时句柄可能已经无效。原始登记错误继续抛出。
      }
    }
    throw error
  }
}

/** 让宿主上下文上的 llm 服务满足登记接口。 */
export function llmHostOf(ctx: Context): CursorLlmHost {
  return ctx.llm
}
