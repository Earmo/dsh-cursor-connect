/**
 * 回环上的 OpenAI completions 端点。
 *
 * 安全模型和 qoder 的 shim 一致：只收 127.0.0.1 的 Host、回环 Origin、
 * JSON 正文、常量时间比对的进程内令牌，以及有上限的请求体。
 * 首字节之前的失败返回 JSON；流开始之后的失败留在 SSE 里。
 * 客户端断开时取消这一轮 Cursor 运行。工具回交后继续监听 DSH 回合的取消信号。
 *
 * 工具回交：Cursor 调 dsh__ 工具时先把调用交回 DSH，同一轮运行挂起；
 * 下一请求按 tool_call_id 结算后继续输出。对不上的结果忽略。
 * 结算前要核对旧历史前缀、交回的助手正文和工具参数。历史开头或中间插入消息时整段重建。
 * 适配器写回的工具图片仍算这一轮的结果，不当成新的用户消息。
 * 正常压缩允许同一次运行接回结果。降级裁剪、HTTP 超时或断连时按当前历史重建。
 * 长工具使用 SDK 进程内回调，仅负责挂起和回传，所有工具仍由 DSH 审批和执行。
 * 多轮对话按上下文指纹复用同一个 agent，只发送新增的用户消息。
 * 系统提示词、历史或分支摘要变了就整段重建。Cursor 压缩完成后这条 agent 不再复用。
 * 认证失败先重建一次再报 Key 无效。
 *
 * @module dsh-cursor-connect/shim
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { withAbortSignal } from './abortable.ts'
import { classifyCursorChatFailure, cursorChatFailureBody } from './chat-error.ts'
import { cursorKeyFingerprint } from './credentials.ts'
import { hasJsonContentType } from './json-content-type.ts'
import { loopbackHostHeader, loopbackOrigin, remoteIsLoopback } from './loopback.ts'
import { createMcpBridge, defaultTimeoutClock, type BridgeTool, type DispatchedToolCall, type McpBridge, type TimeoutClock, type TimeoutHandle, type ToolContentPart, type ToolRun } from './mcp-bridge.ts'
import { readHttpBody } from './read-body.ts'
import type { CursorChatFailure } from './chat-error.ts'
import type { CursorChatRuntime, CursorLocalAgent, CursorModelSelection, CursorPromptImage, CursorRunHandle, CursorStreamEvent, CursorUsage } from './chat-runtime.ts'
import { hasUnsupportedLocalImage } from './chat-runtime.ts'
import { continuationMismatchReason, continuationReferenceNote, DEFAULT_IDLE_RELEASE_MS, fingerprintMessages, modelSelectionKey, planFollowUp, type ContextFingerprint, type ContinuationMismatch, type FollowUp, type IssuedToolCall } from './session-pool.ts'
import { continuationToolImages, continuationToolImagesByCall, continuationToolMessages, dataUrlImage, incrementalTranscript, latestUserImages, rebuildTranscript, userFollowsToolResult } from './transcript.ts'
import type { TranscriptMessage } from './transcript.ts'

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
/** 取消运行最多再等这么久。到点仍未结束就写 MCP 响应并关闭 agent。 */
export const DEFAULT_CANCEL_DEADLINE_MS = 5_000
/** 待重建和已重建的调用编号最多保留 30 分钟。 */
export const DEFAULT_REBUILD_MARK_TTL_MS = 30 * 60 * 1000
export const DEFAULT_REBUILD_MARK_LIMIT = 64
export const CURSOR_ADAPTER_REQUEST_HEADER = 'x-dsh-cursor-request-id'

/** 适配器准备调用时捕获的模型组合，不从 HTTP 正文接受。 */
export interface CursorAdapterModelSnapshot {
  modelId: string
  contextTokens: number
  supportsImages: boolean
  selection: (reasoningEffort?: string) => CursorModelSelection
}

interface AdapterRequest {
  readonly signal: AbortSignal | undefined
  readonly model: CursorAdapterModelSnapshot | undefined
  readonly reminders: readonly string[]
  usage: ChatChunk['usage']
  lastCallUsage: Readonly<CursorUsage> | undefined
}

export interface CursorAdapterRequestCapture {
  readonly requestId: string
  readonly usage: ChatChunk['usage']
  readonly lastCallUsage?: Readonly<CursorUsage> | undefined
  dispose(): void
}

export interface CursorShim {
  ready: Promise<void>
  readonly baseUrl: string
  readonly secret: string
  readonly port: number
  /** 捕获当前身份，身份切换后旧信号取消，延迟派发不可借用新身份。 */
  readonly identitySignal: AbortSignal
  /** 回环 MCP 的根地址，路径里带令牌。ready 成功之后才可用。 */
  readonly mcpUrl: string
  /** 在进程内关联回合信号、已知来源的宿主提醒和本次用量，适配器结束读取时释放。 */
  captureAdapterRequest(signal?: AbortSignal, model?: CursorAdapterModelSnapshot, reminders?: readonly string[]): CursorAdapterRequestCapture
  invalidateIdentity?(): void
  close(): Promise<void>
}

export { remoteIsLoopback } from './loopback.ts'

export type CursorRebuildReason = ContinuationMismatch
  | 'model-changed'
  | 'identity-changed'
  | 'model-selection-changed'
  | 'cursor-compacted'
  | 'user-after-tool-result'

export interface CursorShimOptions {
  /** 当前生效的 Cursor Key；客户端断开或卸载时取消，缺少 Key 时拒绝调用运行时。 */
  resolveApiKey: (signal: AbortSignal) => Promise<string | undefined>
  onCredentialRejected?(apiKey: string): void
  browserAuthentication?(): boolean
  runtime: CursorChatRuntime
  /** 这个模型的重建预算。目录不认识时由调用方给默认值。 */
  contextTokens: (modelId: string) => number
  /**
   * 把目录里选好的参数收成 SDK 的模型选择。
   * 缺省时只传模型 id，兼容还没接目录的调用。
   */
  modelSelection?: (modelId: string, request: { reasoningEffort?: string }) => CursorModelSelection
  /** 缺省或 false 时拒绝用户图片，工具结果只交回文本。 */
  supportsImages?: (modelId: string) => boolean
  requestBodyLimit?: number
  /** 并行工具调用合成一批前等待的毫秒数。缺省 40。 */
  toolBatchWindowMs?: number
  /** HTTP 工具挂起上限。进程内回调使用单独的上限。 */
  pendingTimeoutMs?: number
  /** 挂起调用的计时器。缺省使用全局定时器，不替换它。 */
  timeoutClock?: TimeoutClock
  /** run.cancel 的最长等待。缺省 5 秒。 */
  cancelDeadlineMs?: number
  /** 待重建和已重建的调用编号的保留时间。缺省 30 分钟。 */
  rebuildMarkTtlMs?: number
  /** 调用编号上限，缺省 64。优先淘汰已重建的编号，进行中的认领不计入。 */
  rebuildMarkLimit?: number
  /** 没有挂起调用时，会话空闲多久后释放。缺省 5 分钟。 */
  idleReleaseMs?: number
  /** 客户端中止了还在创建的这一轮。测试用它等待断连，而不是固定睡眠。 */
  onClientLeft?: () => void
  /** MCP 已经挂起一次工具调用。测试用它等待服务端收到请求。 */
  onCallAccepted?: () => void
  /** 只报告拒绝工具续接的原因码；不传正文、凭据、调用编号或指纹。 */
  onRebuild?: (reason: CursorRebuildReason) => void
}

interface ChatChunk {
  id: string
  object: 'chat.completion.chunk'
  created: number
  model: string
  choices: [{
    index: 0
    delta: {
      role?: 'assistant'
      content?: string
      reasoning_content?: string
      tool_calls?: Array<{
        index: number
        id: string
        type: 'function'
        function: { name: string, arguments: string }
      }>
    }
    finish_reason: string | null
  }]
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    prompt_tokens_details: { cached_tokens: number }
    completion_tokens_details?: { reasoning_tokens: number }
  }
  error?: { message: string, code: string, type: 'cursor_error' }
}

type ReportableUsage = Readonly<Pick<CursorUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'reasoningTokens'>>

/**
 * 在 127.0.0.1 的随机端口上听 `/v1/chat/completions`。
 * ready 成功之后 baseUrl 才可用。
 */
export function createCursorShim(options: CursorShimOptions): CursorShim {
  const secret = randomBytes(32).toString('base64url')
  const secretBytes = Buffer.from(secret)
  const limit = options.requestBodyLimit ?? REQUEST_BODY_LIMIT
  const clock = options.timeoutClock ?? defaultTimeoutClock()
  const cancelDeadlineMs = options.cancelDeadlineMs ?? DEFAULT_CANCEL_DEADLINE_MS
  const rebuildMarkTtlMs = options.rebuildMarkTtlMs ?? DEFAULT_REBUILD_MARK_TTL_MS
  const rebuildMarkLimit = options.rebuildMarkLimit ?? DEFAULT_REBUILD_MARK_LIMIT
  const idleReleaseMs = options.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS
  const bridge: McpBridge = createMcpBridge({
    ...options.toolBatchWindowMs === undefined ? {} : { batchWindowMs: options.toolBatchWindowMs },
    ...options.pendingTimeoutMs === undefined ? {} : { pendingTimeoutMs: options.pendingTimeoutMs },
    timeoutClock: clock,
    ...options.onCallAccepted === undefined ? {} : { onCallAccepted: options.onCallAccepted },
  })
  const sessions: LiveRun[] = []
  const retiring = new Set<LiveRun>()
  const cleanups = new Map<LiveRun, Promise<void>>()
  const cancelTasks = new WeakMap<CursorRunHandle, Promise<void>>()
  const starting: StartingRun[] = []
  const credentialWaits = new Map<ServerResponse, AbortController>()
  const rebuildMarks = new Map<string, RebuildMark>()
  const stoppedToolCalls = new Map<string, { sessionId: string, at: number }>()
  const adapterRequests = new Map<string, AdapterRequest>()
  let baseUrl = ''
  let port = 0
  let listening = false
  let identity = new AbortController()
  let identityChanged = false
  let closeRequested = false
  let closeTask: Promise<void> | undefined
  let shutdown: () => Promise<void> = () => Promise.resolve()

  const httpReady = new Promise<void>((resolve, reject) => {
    const server = createServer((req, res) => {
      void handleRequest(req, res).catch(error => {
        if (res.headersSent || res.destroyed) return
        if (closeRequested) {
          finishCredentialCancelled(res)
          return
        }
        const failure = classifyCursorChatFailure(error)
        writeJson(res, failure.status, cursorChatFailureBody(failure))
      })
    })
    server.on('error', reject)
    shutdown = () => new Promise((resolveClose, rejectClose) => {
      server.close((error) => {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (error && code !== 'ERR_SERVER_NOT_RUNNING') rejectClose(error)
        else resolveClose()
      })
    })
    server.listen(0, '127.0.0.1', () => {
      listening = true
      if (closeRequested) {
        void shutdown().then(() => resolve(), reject)
        return
      }
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('cursor shim has no port'))
        return
      }
      port = address.port
      baseUrl = `http://127.0.0.1:${address.port}`
      resolve()
    })
  })
  const ready = Promise.all([httpReady, bridge.ready]).then(() => undefined)

  const closeServer = (): Promise<void> => {
    if (closeTask !== undefined) return closeTask
    closeRequested = true
    adapterRequests.clear()
    rebuildMarks.clear()
    stoppedToolCalls.clear()
    for (const [res, controller] of credentialWaits) {
      controller.abort()
      finishCredentialCancelled(res)
    }
    for (const run of starting) stopStarting(run)
    const startingTasks = starting.map(run => run.done)
    const running = [...cleanups.values()]
    const idle = [...sessions, ...retiring].filter(session => !cleanups.has(session))
    sessions.splice(0)
    // 创建或发送一直不返回时，只等到取消截止，迟到的 agent 由 startRun 自己关掉。
    const boundedStart = withDeadline(Promise.all(startingTasks).then(() => undefined, () => undefined))
    closeTask = Promise.all([
      Promise.all([boundedStart, ...running, ...idle.map(session => beginCleanup(session, true))]),
      bridge.close(),
      listening ? shutdown() : httpReady.then(() => undefined, () => undefined),
    ]).then(() => undefined)
    return closeTask
  }

  function stopStarting(run: StartingRun): void {
    run.stopped = true
    run.toolRun.cancel()
    endChatResponse(run.res)
  }

  function invalidateIdentity(): void {
    if (closeRequested) return
    identityChanged = true
    const expired = identity
    identity = new AbortController()
    for (const [id, { source }] of rebuildMarks) rememberStoppedCalls(source.sessionId, new Set([id]))
    rebuildMarks.clear()
    for (const run of [...sessions, ...retiring]) {
      rememberStoppedCalls(run.sessionId, new Set(run.issuedCalls.map(call => call.id)))
      void abandon(run, true)
    }
    expired.abort()
    for (const [res, controller] of credentialWaits) {
      controller.abort()
      finishCredentialCancelled(res)
    }
    for (const run of starting) stopStarting(run)
  }

  function captureAdapterRequest(
    signal?: AbortSignal,
    model?: CursorAdapterModelSnapshot,
    reminders: readonly string[] = [],
  ): CursorAdapterRequestCapture {
    const requestId = randomUUID()
    const captured: AdapterRequest = {
      signal: signal === undefined ? identity.signal : AbortSignal.any([signal, identity.signal]),
      model,
      reminders,
      usage: undefined,
      lastCallUsage: undefined,
    }
    if (!closeRequested) {
      adapterRequests.set(requestId, captured)
    }
    return {
      requestId,
      get usage() { return captured.usage },
      get lastCallUsage() { return captured.lastCallUsage },
      dispose() { adapterRequests.delete(requestId) },
    }
  }

  function adapterRequestFor(req: IncomingMessage): AdapterRequest | undefined {
    const id = req.headers[CURSOR_ADAPTER_REQUEST_HEADER]
    return typeof id === 'string' ? adapterRequests.get(id) : undefined
  }

  async function resolveChatApiKey(res: ServerResponse): Promise<string | undefined> {
    const controller = new AbortController()
    const interrupt = (): void => { controller.abort() }
    credentialWaits.set(res, controller)
    res.once('close', interrupt)
    try {
      // 取消只结束本次请求的等待，不能提前结算正在进行的凭据写入。
      return await withAbortSignal(controller.signal, signal => options.resolveApiKey(signal))
    } catch (error) {
      if (controller.signal.aborted) return undefined
      throw error
    } finally {
      res.off('close', interrupt)
      credentialWaits.delete(res)
    }
  }

  function canContinueChat(res: ServerResponse, signal: AbortSignal | undefined): boolean {
    if (closeRequested || signal?.aborted === true) {
      finishCredentialCancelled(res)
      return false
    }
    return !res.destroyed
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!loopbackHostHeader(headerText(req.headers.host)) || !remoteIsLoopback(req.socket.remoteAddress)) {
      writeJson(res, 403, { error: { message: 'bad host', code: 'host_not_allowed' } })
      return
    }
    if (!loopbackOrigin(headerText(req.headers.origin))) {
      writeJson(res, 403, { error: { message: 'Origin must be a loopback origin', code: 'origin_not_allowed' } })
      return
    }
    if (!authorized(req.headers.authorization, secretBytes)) {
      writeJson(res, 401, { error: { message: 'invalid api key', code: 'invalid_api_key' } })
      return
    }
    if (req.method !== 'GET' && !hasJsonContentType(req.headersDistinct['content-type'])) {
      writeJson(res, 415, { error: { message: 'unsupported media type', code: 'invalid_request_error' } })
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      await handleChat(req, res)
      return
    }
    writeJson(res, 404, { error: { message: 'not found', code: 'invalid_request_error' } })
  }

  async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const adapterRequest = adapterRequestFor(req)
    const signal = adapterRequest?.signal ?? identity.signal
    let raw: string
    try {
      raw = await readHttpBody(req, limit)
    } catch (error) {
      if (error instanceof Error && error.message === 'request body too large') {
        writeJson(res, 413, { error: { message: 'request body too large', code: 'invalid_request_error' } })
        req.destroy()
        return
      }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      writeJson(res, 400, { error: { message: 'invalid JSON body', code: 'invalid_request_error' } })
      return
    }
    if (typeof parsed !== 'object' || parsed === null) {
      writeJson(res, 400, { error: { message: 'invalid JSON body', code: 'invalid_request_error' } })
      return
    }
    const body = parsed as Record<string, unknown>
    if (body.stream !== true) {
      writeJson(res, 400, { error: { message: 'only streaming is supported', code: 'invalid_request_error' } })
      return
    }
    const modelId = typeof body.model === 'string' ? body.model : ''
    if (modelId === '') {
      writeJson(res, 400, { error: { message: 'model is required', code: 'invalid_request_error' } })
      return
    }
    const messages = transcriptMessages(body.messages)
    if (messages === undefined) {
      writeJson(res, 400, { error: { message: 'messages is required', code: 'invalid_request_error' } })
      return
    }

    if (!canContinueChat(res, signal)) return
    const apiKey = await resolveChatApiKey(res)
    if (!canContinueChat(res, signal)) return
    if (apiKey === undefined) {
      const message = options.browserAuthentication?.() === true ? 'sign in with Cursor again' : 'api key is not configured'
      writeJson(res, 401, cursorChatFailureBody({ message, code: 'missing_api_key' }))
      return
    }
    const sessionId = requestSessionId(req)
    const snapshot = adapterRequest?.model?.modelId === modelId ? adapterRequest.model : undefined
    const supportsImages = snapshot?.supportsImages ?? (options.supportsImages?.(modelId) === true)
    // 续接只看本批工具和图片。保留完整消息计算历史指纹，重建时仍按原顺序发送全部提醒。
    const reminders = matchingToolReminders(messages, adapterRequest?.reminders)
    const toolContext = reminders.length === 0 ? messages : messages.slice(0, -reminders.length)
    const trailingMessages = continuationToolMessages(toolContext)
    const trailing = collectToolResults(trailingMessages, supportsImages)
    const current = trailing.length > 0 ? trailing : collectToolResults(messages, supportsImages)
    const matched = findSession(sessions, current)
    const readImages = latestUserImages(toolContext)
    const images = readImages.images
    const contextTokens = snapshot?.contextTokens ?? options.contextTokens(modelId)
    // 已匹配的工具续答不需要转写整段历史，只有决定重建时才承担这项开销。
    const rebuilt = matched === undefined ? rebuildTranscript(toolContext, contextTokens, reminders) : undefined
    if (readImages.invalid) {
      writeJson(res, 400, { error: { message: 'image could not be read', code: 'invalid_request_error' } })
      return
    }
    if (images.length > 0 && !supportsImages) {
      writeJson(res, 400, { error: { message: 'model does not accept images', code: 'invalid_request_error' } })
      return
    }
    if (hasUnsupportedLocalImage(images)) {
      writeJson(res, 400, { error: { message: 'url images are not supported', code: 'invalid_request_error' } })
      return
    }
    if (rebuilt?.prompt === '' && images.length === 0) {
      writeJson(res, 400, { error: { message: 'messages is required', code: 'invalid_request_error' } })
      return
    }
    const effort = requestReasoningEffort(body)
    const request = effort === undefined ? {} : { reasoningEffort: effort }
    const selection = snapshot?.selection(effort) ?? options.modelSelection?.(modelId, request) ?? { id: modelId }
    if (selection.unmatchedThinkingCombination === true) {
      writeJson(res, 400, { error: { message: 'model thinking combination is not declared', code: 'invalid_request_error' } })
      return
    }
    if (selection.omittedParamIds !== undefined && selection.omittedParamIds.length > 0) {
      writeJson(res, 400, { error: { message: 'model parameters need Max', code: 'invalid_request_error' } })
      return
    }

    const fingerprint = fingerprintMessages(messages)
    const selectionKey = modelSelectionKey(selection)
    const owned = matched !== undefined && matched.sessionId === sessionId ? matched : undefined
    const mismatch: CursorRebuildReason | undefined = owned === undefined ? undefined
      : owned.modelId !== modelId ? 'model-changed'
        : owned.apiKey !== apiKey ? 'identity-changed'
          : owned.selectionKey !== selectionKey ? 'model-selection-changed'
            : owned.compaction === 'trimmed' ? 'cursor-compacted'
              : userFollowsToolResult(toolContext) ? 'user-after-tool-result'
                : continuationMismatchReason(
                  owned.pendingFingerprint ?? owned.fingerprint,
                  fingerprint,
                  toolContext,
                  owned.turnText,
                  owned.issuedCalls,
                )
    const canSettle = owned !== undefined && mismatch === undefined
    let sawAuth = false
    if (canSettle && owned !== undefined) {
      const referenceNote = continuationReferenceNote(owned.pendingFingerprint ?? owned.fingerprint, fingerprint, messages, owned.turnText)
      owned.toolRun.replaceTools(requestedTools(body.tools))
      owned.pendingFingerprint = fingerprint
      owned.isIncrementalSend = false
      // drive 失败时会清理原回合。保留它的停止信号，只允许已结算的结果整批重试。
      const continuationSignal = owned.hostStop?.signal
      const continuationIds = settleMatching(
        owned, current, supportsImages ? continuationToolImagesByCall(toolContext) : undefined, referenceNote, reminders,
      )
      const outcome = await drive(res, owned, modelId, () => undefined, signal)
      if (outcome === 'failed' && !owned.started && continuationSignal?.aborted !== true && signal?.aborted !== true
        && isRetryableContinuationFailure(owned.failure)) {
        rememberRebuildIds(
          owned.sessionId,
          combineAbortSignals(continuationSignal, signal),
          continuationIds,
          cursorKeyFingerprint(owned.apiKey),
          new Set(continuationIds),
        )
      }
      if (outcome !== 'auth-retry') return
      const retry = await finishAuth(res, owned, true, () => undefined, signal)
      if (retry !== 'auth') return
      sawAuth = true
    } else if (owned !== undefined) {
      await abandon(owned, true)
    }

    // 等待旧运行取消时，回合可能已停止或客户端已断开。
    if (!canContinueChat(res, signal)) return
    if (owned === undefined && trailing.some(({ id }) => wasStopped(sessionId, id))) {
      writeIgnored(res, modelId)
      return
    }
    const claim: RebuildClaim = owned === undefined
      ? claimRebuild(trailing, echoedCallIds(messages, trailingMessages), sessionId, apiKey, signal)
      : { kind: 'none' }
    const runSignal = claim.kind === 'claimed' ? combineAbortSignals(claim.signal, signal) : signal
    if (claim.kind === 'ignored' || (claim.kind === 'none' && owned === undefined
      && trailing.length > 0 && (identityChanged || options.browserAuthentication?.() === true
        || sessions.some(sessionBlocksStrayToolResult)))) {
      writeIgnored(res, modelId)
      return
    }
    let claimSettled = false
    const settleClaim = (outcome: DriveResult, visible = false): void => {
      if (claim.kind !== 'claimed' || claimSettled) return
      claimSettled = true
      finishRebuildClaim(claim.marks, outcome === 'continued' || outcome === 'tools' || (outcome === 'failed' && visible))
    }
    const tools = requestedTools(body.tools)
    const history = claim.kind === 'claimed'
      ? filterRecoveryResults(toolContext, trailingMessages, claim.keptResultIds)
      : toolContext
    const transcript = history === toolContext && rebuilt !== undefined ? rebuilt : rebuildTranscript(history, contextTokens, reminders)
    const promptImages = supportsImages
      ? [...images, ...continuationToolImages(toolContext, new Set(transcript.keptToolResults))]
      : images
    const sendFull = (canRetry: boolean): Promise<'done' | 'auth'> => startRun(
      res,
      modelId,
      transcript.prompt,
      promptImages,
      apiKey,
      selection,
      tools,
      settleClaim,
      fingerprint,
      canRetry,
      sessionId,
      runSignal,
    )
    if (!sawAuth && claim.kind !== 'claimed') {
      const pooled = claimParked(messages, fingerprint, modelId, apiKey, selection, sessionId)
      const incrementalText = incrementalTranscript(messages)
      if (pooled?.plan.kind === 'reuse' && (incrementalText !== '' || images.length > 0)) {
        const referenceNote = continuationReferenceNote(pooled.session.fingerprint, fingerprint, messages, pooled.session.assistantText)
        const resumed = await resumeRun(
          res,
          pooled.session,
          modelId,
          referenceNote === '' ? incrementalText : `${referenceNote}\n\n${incrementalText}`,
          images,
          tools,
          fingerprint,
          true,
          signal,
        )
        if (resumed !== 'auth') return
        sawAuth = true
      } else if (pooled !== undefined) {
        await abandon(pooled.session, true)
      }
    }

    if (!canContinueChat(res, runSignal)) {
      settleClaim('disconnected')
      return
    }
    if (mismatch !== undefined) {
      try {
        options.onRebuild?.(mismatch)
      } catch {
        // 诊断回调失败不能阻止完整历史及当前工具结果继续发送。
      }
    }
    try {
      // 已经失败过一次时，这次完整发送就是那一次重建，不再往后重试。
      if (sawAuth) {
        await sendFull(false)
      } else {
        const launched = await sendFull(true)
        if (launched === 'auth') await sendFull(false)
      }
    } catch (error) {
      settleClaim('failed')
      throw error
    }
  }

  function dropSession(session: LiveRun): void {
    const index = sessions.indexOf(session)
    if (index !== -1) sessions.splice(index, 1)
  }

  function resetDrive(session: LiveRun): void {
    session.failure = undefined
    session.unsuccessful = false
    session.turnText = ''
    session.issuedCalls = []
  }

  function disarmIdle(session: LiveRun): void {
    const timer = session.idleTimer
    if (timer === undefined) return
    session.idleTimer = undefined
    clock.clearTimeout(timer)
  }

  function armIdle(session: LiveRun): void {
    disarmIdle(session)
    const timer = clock.setTimeout(() => {
      session.idleTimer = undefined
      if (session.closed || session.busy || session.awaitingTools || !session.parked || session.attached !== undefined) return
      void abandon(session, true).catch(() => {
        // 空闲释放失败时，卸载仍会关掉还留在名单里的 agent。
      })
    }, idleReleaseMs)
    timer.unref?.()
    session.idleTimer = timer
  }

  function parkSession(session: LiveRun): void {
    releaseHostStop(session)
    if (!session.toolRun.park()) {
      void abandon(session, false)
      return
    }
    if (session.pendingFingerprint !== undefined) {
      session.fingerprint = session.pendingFingerprint
    }
    session.assistantText = session.turnText
    session.parked = true
    session.busy = false
    session.awaitingTools = false
    session.attached = undefined
    armIdle(session)
  }

  function sessionBlocksStrayToolResult(session: LiveRun): boolean {
    return !session.closed && (session.awaitingTools || session.busy)
  }

  function claimParked(
    messages: readonly TranscriptMessage[],
    next: ContextFingerprint,
    modelId: string,
    apiKey: string,
    selection: CursorModelSelection,
    sessionId: string,
  ): { session: LiveRun, plan: FollowUp } | undefined {
    const matches: { session: LiveRun, plan: FollowUp }[] = []
    for (const session of sessions) {
      if (session.closed || !session.parked || session.busy || session.fingerprint === undefined) continue
      if (session.sessionId !== sessionId) continue
      const plan = planFollowUp({
        fingerprint: session.fingerprint,
        incrementalSends: session.incrementalSends,
        assistantText: session.assistantText,
        modelId: session.modelId,
        apiKey: session.apiKey,
        selectionKey: session.selectionKey,
      }, messages, next, modelId, apiKey, modelSelectionKey(selection))
      if (plan === undefined) continue
      matches.push({ session, plan })
    }
    // 内容相同但分不清是哪一段对话时，不把追问交给池里的第一个 agent。
    if (matches.length !== 1) return undefined
    const chosen = matches[0]
    if (chosen === undefined) return undefined
    chosen.session.busy = true
    chosen.session.parked = false
    disarmIdle(chosen.session)
    return chosen
  }

  async function finishAuth(
    res: ServerResponse,
    session: LiveRun,
    canRetry: boolean,
    settleClaim: (outcome: DriveResult) => void,
    signal: AbortSignal | undefined,
  ): Promise<'done' | 'auth'> {
    const failure = session.failure ?? classifyCursorChatFailure({ name: 'AuthenticationError', status: 401 })
    // 这次响应还要留给重建后的那一轮，不能在关掉旧 agent 时写成取消。
    session.attached = undefined
    await abandon(session, true)
    if (!canContinueChat(res, signal)) {
      settleClaim('disconnected')
      return 'done'
    }
    if (canRetry && !res.headersSent && !res.destroyed) return 'auth'
    settleClaim('failed')
    if (!res.headersSent && !res.destroyed) {
      writeJson(res, failure.status, cursorChatFailureBody(failure))
      if (failure.credentialRejected === true) options.onCredentialRejected?.(session.apiKey)
    }
    return 'done'
  }

  function closeAgent(session: LiveRun): void {
    if (session.agentClosed) return
    session.agentClosed = true
    releaseHostStop(session)
    retiring.delete(session)
    try {
      session.agent.close()
    } catch {
      // 关闭失败不能挡住取消，也不能盖住原来的对话错误。
    }
  }

  function retireForRebuild(session: LiveRun): Promise<void> {
    if (!retiring.has(session)) {
      // 超时取消尚未完成时，宿主停止仍可立即结束挂起调用。
      session.closed = true
      dropSession(session)
      retiring.add(session)
      releaseAttached(session)
    }
    // 不走 abandon：那里会先结束 MCP 调用再取消运行，模型会先看见工具失败。
    // agent 留在 retiring，卸载时还能关掉；取消写完响应后再关。
    return sharedCancel(session.run)
  }

  function sharedCancel(run: CursorRunHandle): Promise<void> {
    const existing = cancelTasks.get(run)
    if (existing !== undefined) return existing
    const task = withDeadline(run.cancel().then(() => undefined, () => {
      // 取消失败或重复取消都只结束这一次等待。
    }))
    cancelTasks.set(run, task)
    return task
  }

  function beginCleanup(session: LiveRun, cancelRun: boolean): Promise<void> {
    const existing = cleanups.get(session)
    if (existing !== undefined) return existing
    if (session.agentClosed) return Promise.resolve()
    disarmIdle(session)
    session.closed = true
    dropSession(session)
    retiring.add(session)
    const task = (async (): Promise<void> => {
      try {
        releaseAttached(session)
        session.toolRun.cancel()
        if (cancelRun) await sharedCancel(session.run)
      } finally {
        closeAgent(session)
      }
    })()
    const settled = task.catch(() => {
      // 清理步骤失败时 agent 已在 finally 里关闭。这里接住拒绝，避免卸载漏掉它。
    })
    cleanups.set(session, settled)
    void settled.finally(() => {
      cleanups.delete(session)
      retiring.delete(session)
    })
    return settled
  }

  function abandon(session: LiveRun, cancelRun: boolean): Promise<void> {
    return beginCleanup(session, cancelRun)
  }

  async function startRun(
    res: ServerResponse,
    modelId: string,
    prompt: string,
    images: readonly CursorPromptImage[],
    apiKey: string,
    selection: CursorModelSelection,
    tools: readonly BridgeTool[],
    settleClaim: (outcome: DriveResult, visible?: boolean) => void,
    fingerprint: ContextFingerprint,
    canRetry: boolean,
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<'done' | 'auth'> {
    if (!canContinueChat(res, signal)) {
      settleClaim('disconnected')
      endChatResponse(res)
      return 'done'
    }
    const toolRun = bridge.openRun(tools)
    // SDK 创建 agent 时就可能列出 HTTP 工具。提前分配通道，防止同名工具出现两次。
    const localTools = options.runtime.supportsLocalTools ? toolRun.bindLocalTools() : undefined
    const gate = trackStart(res, toolRun)
    const mcpUrl = toolRun.url
    let agent: CursorLocalAgent | undefined
    let run: CursorRunHandle | undefined
    let clientGone = false
    const onClose = (): void => {
      clientGone = true
      try {
        options.onClientLeft?.()
      } catch {
        // 观察者失败不能挡住创建结束后的关闭。
      }
    }
    res.on('close', onClose)
    // 响应关闭或客户端中止请求，都表示这一轮已经离开。请求体读完时的 close 不算。
    res.req.on('aborted', onClose)
    try {
      agent = await options.runtime.createLocalAgent({
        apiKey,
        model: selection,
        mcpServers: { dsh: { url: mcpUrl } },
      })
      if (clientGone || gate.stopped || !canContinueChat(res, signal)) {
        toolRun.cancel()
        agent.close()
        settleClaim('disconnected')
        endChatResponse(res)
        return 'done'
      }
      run = await agent.send(images.length > 0 ? { text: prompt, images } : prompt, localTools)
      if (clientGone || gate.stopped || !canContinueChat(res, signal)) {
        toolRun.cancel()
        await sharedCancel(run)
        agent.close()
        settleClaim('disconnected')
        endChatResponse(res)
        return 'done'
      }
      const session: LiveRun = {
        agent,
        run,
        toolRun,
        modelId,
        apiKey,
        iterator: run.stream()[Symbol.asyncIterator](),
        pendingStream: undefined,
        pendingBatch: undefined,
        usage: {},
        failure: undefined,
        attached: undefined,
        started: false,
        closed: false,
        handingOff: false,
        agentClosed: false,
        parked: false,
        busy: true,
        awaitingTools: false,
        fingerprint: undefined,
        pendingFingerprint: fingerprint,
        incrementalSends: 0,
        assistantText: '',
        turnText: '',
        isIncrementalSend: false,
        idleTimer: undefined,
        selectionKey: modelSelectionKey(selection),
        sessionId,
        issuedCalls: [],
        hostStop: undefined,
        compaction: 'none',
      }
      toolRun.whenTimedOut((ids) => {
        rememberRebuild(session, ids)
        return retireForRebuild(session)
      })
      toolRun.afterTimedOut(() => {
        closeAgent(session)
      })
      toolRun.whenCancelled((ids) => {
        rememberRebuild(session, ids)
        void abandon(session, true).catch(() => {
          // 桥已经把调用标成取消。这里只负责停掉 agent。
        })
      })
      sessions.push(session)
      res.off('close', onClose)
      res.req.off('aborted', onClose)
      const outcome = await drive(res, session, modelId, settleClaim, signal)
      if (outcome === 'auth-retry') return finishAuth(res, session, canRetry, settleClaim, signal)
      return 'done'
    } catch (error) {
      const doomed = sessions.find(item => item.agent === agent)
      const failure = classifyCursorChatFailure(error)
      const retryAuth = canRetry && failure.kind === 'auth' && !clientGone && !res.destroyed && !res.headersSent
      if (doomed !== undefined) await abandon(doomed, true)
      else {
        toolRun.cancel()
        if (run !== undefined) await sharedCancel(run)
        try {
          agent?.close()
        } catch {
          // 关闭失败不能换掉即将抛出的创建错误。
        }
      }
      if (retryAuth) return 'auth'
      settleClaim('failed')
      if (clientGone || res.destroyed || res.headersSent) return 'done'
      if (failure.credentialRejected === true && signal?.aborted !== true) {
        writeJson(res, failure.status, cursorChatFailureBody(failure))
        options.onCredentialRejected?.(apiKey)
        return 'done'
      }
      throw error
    } finally {
      gate.finish()
      const index = starting.indexOf(gate)
      if (index !== -1) starting.splice(index, 1)
      res.off('close', onClose)
      res.req.off('aborted', onClose)
    }
  }

  async function resumeRun(
    res: ServerResponse,
    session: LiveRun,
    modelId: string,
    prompt: string,
    images: readonly CursorPromptImage[],
    tools: readonly BridgeTool[],
    fingerprint: ContextFingerprint,
    canRetry: boolean,
    signal: AbortSignal | undefined,
  ): Promise<'done' | 'auth'> {
    if (!canContinueChat(res, signal)) {
      await abandon(session, true)
      endChatResponse(res)
      return 'done'
    }
    session.toolRun.replaceTools(tools)
    session.busy = true
    session.parked = false
    session.awaitingTools = false
    session.modelId = modelId
    session.pendingFingerprint = fingerprint
    session.isIncrementalSend = true
    disarmIdle(session)
    const gate = trackStart(res, session.toolRun)
    let clientGone = false
    const onClose = (): void => {
      clientGone = true
      try {
        options.onClientLeft?.()
      } catch {
        // 观察者失败不能挡住发送结束后的关闭。
      }
    }
    res.on('close', onClose)
    res.req.on('aborted', onClose)
    try {
      const localTools = options.runtime.supportsLocalTools ? session.toolRun.bindLocalTools() : undefined
      const run = await session.agent.send(images.length > 0 ? { text: prompt, images } : prompt, localTools)
      if (clientGone || gate.stopped || !canContinueChat(res, signal)) {
        await sharedCancel(run)
        if (!session.agentClosed) await abandon(session, true)
        endChatResponse(res)
        return 'done'
      }
      session.run = run
      session.iterator = run.stream()[Symbol.asyncIterator]()
      session.pendingStream = undefined
      session.usage = {}
      res.off('close', onClose)
      res.req.off('aborted', onClose)
      const outcome = await drive(res, session, modelId, () => undefined, signal)
      if (outcome === 'auth-retry') return finishAuth(res, session, canRetry, () => undefined, signal)
      return 'done'
    } catch (error) {
      if (!session.agentClosed) await abandon(session, true)
      const unload = gate.stopped || closeRequested || clientGone || res.headersSent || res.destroyed
      if (canRetry && !unload && classifyCursorChatFailure(error).kind === 'auth') {
        return 'auth'
      }
      if (clientGone || res.destroyed || res.headersSent) return 'done'
      throw error
    } finally {
      gate.finish()
      const index = starting.indexOf(gate)
      if (index !== -1) starting.splice(index, 1)
      res.off('close', onClose)
      res.req.off('aborted', onClose)
    }
  }

  async function drive(
    res: ServerResponse,
    session: LiveRun,
    modelId: string,
    settleClaim: (outcome: DriveResult, visible?: boolean) => void,
    signal: AbortSignal | undefined,
  ): Promise<DriveResult> {
    session.attached = res
    session.handingOff = false
    session.started = false
    session.busy = true
    session.parked = false
    session.awaitingTools = false
    resetDrive(session)
    disarmIdle(session)
    let clientGone = false
    let ending = false
    const onClose = (): void => {
      if (ending || session.handingOff) return
      clientGone = true
      void abandon(session, true).catch(() => {
        // 客户端已经离开。清理失败不能再写响应。
      })
    }
    res.on('close', onClose)
    try {
      const pause = await readUntilPause(res, session, modelId, signal, () => clientGone || session.closed)
      if (pause.kind === 'tools' && !session.closed) {
        session.awaitingTools = true
        if (session.isIncrementalSend) {
          session.incrementalSends += 1
          session.isIncrementalSend = false
        }
        settleClaim('tools')
        return 'tools'
      }
      if (session.closed || clientGone || res.destroyed) {
        releaseAttached(session)
        settleClaim('disconnected')
        return 'disconnected'
      }
      // 已经向这次响应写过正文或工具调用时，不能再悄悄换成另一次重建。
      if (session.failure?.kind === 'auth' && !session.started) return 'auth-retry'
      ending = true
      const outcome: DriveResult = session.unsuccessful === true || session.failure !== undefined ? 'failed' : 'continued'
      settleClaim(outcome, session.started && session.failure !== undefined)
      writeFinal(res, session, modelId, pause.id, pause.created)
      if (outcome === 'failed') {
        if (session.failure?.credentialRejected === true) options.onCredentialRejected?.(session.apiKey)
        void abandon(session, true).catch(() => {
          // 失败响应已经发出。取消仍由卸载名单里的清理任务收口。
        })
        return outcome
      }
      if (session.isIncrementalSend) {
        session.incrementalSends += 1
        session.isIncrementalSend = false
      }
      if (session.compaction !== 'none') {
        void abandon(session, false).catch(() => {
          // 压缩后的 agent 不能再复用。响应已经写完，关闭失败留在卸载时收口。
        })
        return outcome
      }
      parkSession(session)
      return outcome
    } catch (error) {
      if (session.closed || clientGone || res.destroyed) {
        settleClaim('disconnected')
        return 'disconnected'
      }
      const classified = classifyCursorChatFailure(error)
      session.failure = retainFailure(session.failure, classified)
      ending = true
      if (!session.started && session.failure.kind === 'auth') return 'auth-retry'
      settleClaim('failed', session.started)
      writeFinal(res, session, modelId, 'chatcmpl-cursor', Math.floor(Date.now() / 1000))
      if (session.failure.credentialRejected === true) options.onCredentialRejected?.(session.apiKey)
      void abandon(session, true).catch(() => {
        // 错误响应已经可见。清理任务独立跟踪，不挡住重试。
      })
      return 'failed'
    } finally {
      ending = true
      res.off('close', onClose)
    }
  }

  async function readUntilPause(
    res: ServerResponse,
    session: LiveRun,
    modelId: string,
    signal: AbortSignal | undefined,
    isGone: () => boolean,
  ): Promise<Pause> {
    const id = 'chatcmpl-cursor'
    const created = Math.floor(Date.now() / 1000)
    let sawRole = false
    while (!isGone()) {
      session.pendingBatch ??= observeRejection(session.toolRun.nextBatch())
      session.pendingStream ??= observeRejection(nextStreamOutput(session))
      const winner = await Promise.race([
        session.pendingBatch.then(batch => ({ kind: 'batch' as const, batch })),
        session.pendingStream.then(step => ({ kind: 'stream' as const, step })),
      ])
      if (isGone()) return { kind: 'done', id, created }
      if (winner.kind === 'batch') {
        session.pendingBatch = undefined
        if (winner.batch === undefined || !watchHostStop(session, winner.batch, signal)) return { kind: 'done', id, created }
        writeChunk(res, toolCallsChunk(id, created, modelId, winner.batch, sawRole))
        session.toolRun.markIssued(winner.batch)
        session.issuedCalls = winner.batch.map(call => ({
          id: call.id,
          name: call.name,
          arguments: call.argumentsJson,
        }))
        session.started = true
        sawRole = true
        // 正常结束这段 SSE。回合仍在等待 DSH 工具，本轮的停止监听继续有效。
        session.handingOff = true
        const usage = takeUnreportedUsage(session, adapterRequestFor(res.req))
        writeUsageChunk(res, finishChunk(id, created, modelId, 'tool_calls', usage))
        writeDone(res)
        session.attached = undefined
        return { kind: 'tools', id, created }
      }
      session.pendingStream = undefined
      if (winner.step.done) {
        if (!isGone()) {
          const result = await session.run.wait()
          if (result.usage !== undefined) {
            observeUsage(session.usage, result.usage)
          }
          if (result.status === 'cancelled') {
            session.unsuccessful = true
          } else if (result.status === 'error') {
            session.unsuccessful = true
            const failure = classifyCursorChatFailure({
              ...result.errorName === undefined ? {} : { name: result.errorName },
              ...result.errorStatus === undefined ? {} : { status: result.errorStatus },
              ...result.errorCode === undefined ? {} : { code: result.errorCode },
              message: result.errorMessage ?? '',
            })
            // 终态可能只有通用错误，保留流中已经提供的明确失败原因。
            session.failure = retainFailure(session.failure, failure)
          }
        }
        return { kind: 'done', id, created }
      }
      const event = winner.step.value
      if (event.type === 'thinking' && event.text !== '') {
        writeChunk(res, deltaChunk(id, created, modelId, { reasoning_content: event.text }, sawRole))
        session.started = true
        sawRole = true
      } else if (event.type === 'assistant' && event.text !== '') {
        session.turnText += event.text
        writeChunk(res, deltaChunk(id, created, modelId, { content: event.text }, sawRole))
        session.started = true
        sawRole = true
      } else if (event.type === 'status' && event.status.toLowerCase() === 'error') {
        session.failure = retainFailure(session.failure, classifyCursorChatFailure({ message: event.message ?? '' }))
      }
    }
    return { kind: 'done', id, created }
  }

  function writeFinal(
    res: ServerResponse,
    session: LiveRun,
    modelId: string,
    id: string,
    created: number,
  ): void {
    const failure = session.failure
    const reason = failure === undefined ? 'stop' : wireFinishReason(failure)
    const captured = adapterRequestFor(res.req)
    const final = finishChunk(id, created, modelId, reason, takeUnreportedUsage(session, captured))
    if (failure !== undefined && !session.started) {
      // 首字节前发生的错误没有 SSE 结束帧，但 SDK 仍可能报告实际用量。
      if (captured !== undefined) captured.usage = final.usage
      writeJson(res, failure.status, cursorChatFailureBody(failure))
      return
    }
    writeUsageChunk(res, final)
    writeDone(res)
  }

  function writeUsageChunk(res: ServerResponse, chunk: ChatChunk): void {
    const captured = adapterRequestFor(res.req)
    // Cursor 一次运行可包含多次模型调用。pi-ai 会将 stop 帧的累计输入当成单次窗口占用，
    // 在已收到完整答复时误报溢出。仅适配器的正常结束帧改用进程内计量，直连和错误帧保持原样。
    const { usage, ...withoutUsage } = chunk
    const separate = captured !== undefined && chunk.choices[0].finish_reason === 'stop'
    if (!writeChunk(res, separate ? withoutUsage : chunk)) return
    if (captured !== undefined) captured.usage = usage
  }

  function watchHostStop(session: LiveRun, batch: readonly DispatchedToolCall[], signal: AbortSignal | undefined): boolean {
    if (session.hostStop === undefined && signal !== undefined) {
      const callIds = new Set<string>()
      const stop = (): void => {
        rememberStoppedCalls(session.sessionId, callIds)
        void abandon(session, true)
      }
      if (signal.aborted) {
        stop()
        return false
      }
      session.hostStop = { signal, callIds, listener: addAbortListener(signal, stop) }
    }
    const hostStop = session.hostStop
    if (hostStop !== undefined) {
      // 续答还在同一个宿主回合，已结算的编号也要挡住迟到的重复结果。
      for (const { id } of batch) hostStop.callIds.add(id)
    }
    return true
  }

  function rememberStoppedCalls(sessionId: string, callIds: ReadonlySet<string>): void {
    const at = clock.now()
    for (const id of callIds) stoppedToolCalls.set(id, { sessionId, at })
    for (const [id, mark] of stoppedToolCalls) {
      if (stoppedToolCalls.size <= rebuildMarkLimit && at - mark.at <= rebuildMarkTtlMs) break
      stoppedToolCalls.delete(id)
    }
  }

  function wasStopped(sessionId: string, id: string): boolean {
    const mark = stoppedToolCalls.get(id)
    return mark?.sessionId === sessionId && clock.now() - mark.at <= rebuildMarkTtlMs
  }

  function trackStart(res: ServerResponse, toolRun: ToolRun): StartingRun {
    let finish = (): void => undefined
    const done = new Promise<void>(resolve => {
      finish = resolve
    })
    const run: StartingRun = {
      done,
      res,
      toolRun,
      finish: () => {
        finish()
      },
      stopped: false,
    }
    starting.push(run)
    return run
  }

  function withDeadline(work: Promise<void>): Promise<void> {
    return new Promise(resolve => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clock.clearTimeout(timer)
        resolve()
      }
    const timer = clock.setTimeout(finish, cancelDeadlineMs)
    timer.unref?.()
    work.then(finish, () => {
      // 取消拒绝和正常结束一样，都要放行后面的回写与关闭。
      finish()
    })
    })
  }

  function pruneRebuildMarks(now: number): void {
    for (const [id, mark] of rebuildMarks) {
      if (mark.state !== 'claimed' && now - mark.at > rebuildMarkTtlMs) {
        rebuildMarks.delete(id)
      }
    }
    const evictionOrder = [...rebuildMarks.entries()]
      .filter(([, mark]) => mark.state !== 'claimed')
      .sort(([, left], [, right]) => {
        if (left.state !== right.state) return left.state === 'completed' ? -1 : 1
        return left.at - right.at
      })
    while (evictionOrder.length > rebuildMarkLimit) {
      const oldest = evictionOrder.shift()
      if (oldest !== undefined) rebuildMarks.delete(oldest[0])
    }
  }

  function rememberRebuild(session: LiveRun, ids: readonly string[]): void {
    rememberRebuildIds(
      session.sessionId,
      session.hostStop?.signal,
      ids,
      cursorKeyFingerprint(session.apiKey),
    )
  }

  function rememberRebuildIds(
    sessionId: string,
    signal: AbortSignal | undefined,
    ids: readonly string[],
    keyFingerprint: string,
    strictIds?: ReadonlySet<string>,
  ): void {
    if (closeRequested || ids.length === 0) return
    const now = clock.now()
    // 恢复只依赖编号、身份指纹和停止信号，不保留 SDK 运行、凭据或工具正文。
    const source: RebuildSource = {
      sessionId,
      signal,
      keyFingerprint,
      recovering: false,
      ...strictIds === undefined ? {} : { strictIds },
    }
    for (const id of ids) {
      if (!rebuildMarks.has(id)) rebuildMarks.set(id, { source, at: now, state: 'open' })
    }
    pruneRebuildMarks(now)
  }

  function claimRebuild(
    results: readonly ToolResultInput[],
    echoedIds: ReadonlySet<string>,
    sessionId: string,
    apiKey: string,
    signal: AbortSignal | undefined,
  ): RebuildClaim {
    if (results.length === 0) return { kind: 'none' }
    pruneRebuildMarks(clock.now())
    const fingerprint = cursorKeyFingerprint(apiKey)
    const tracked = results.flatMap(result => {
      const mark = rebuildMarks.get(result.id)
      return mark === undefined ? [] : [mark]
    })
    if (tracked.some(mark => mark.source.strictIds !== undefined)) {
      return claimStrictBatch(results, tracked, sessionId, fingerprint, signal)
    }
    return claimLooseBatch(results, echoedIds, sessionId, fingerprint, signal)
  }

  /** 续答失败前已结算整批结果。只接受原批次的完整重试，避免混批时一并消耗其他记录。 */
  function claimStrictBatch(
    results: readonly ToolResultInput[],
    tracked: readonly RebuildMark[],
    sessionId: string,
    fingerprint: string,
    signal: AbortSignal | undefined,
  ): RebuildClaim {
    const source = tracked[0]?.source
    if (source?.strictIds === undefined) return { kind: 'ignored' }
    if (tracked.some(mark => mark.source !== source)) return { kind: 'ignored' }
    if (source.sessionId !== sessionId || source.keyFingerprint !== fingerprint || sourceAborted(source, signal)) {
      return { kind: 'ignored' }
    }
    const present = new Set(results.map(result => result.id))
    if (present.size !== results.length || present.size !== source.strictIds.size) return { kind: 'ignored' }
    if ([...source.strictIds].some(id => !present.has(id) || rebuildMarks.get(id)?.source !== source)) {
      return { kind: 'ignored' }
    }
    if (tracked.some(mark => mark.state !== 'open' || mark.source.recovering)) return { kind: 'ignored' }
    const marks = new Set(tracked)
    for (const mark of marks) {
      mark.source.recovering = true
      mark.state = 'claimed'
    }
    return { kind: 'claimed', marks, keptResultIds: source.strictIds, signal: source.signal }
  }

  /** MCP 超时或断连时可能只有部分结果已交回，需要保留历史中的同批结果。 */
  function claimLooseBatch(
    results: readonly ToolResultInput[],
    echoedIds: ReadonlySet<string>,
    sessionId: string,
    fingerprint: string,
    signal: AbortSignal | undefined,
  ): RebuildClaim {
    const open = new Set<RebuildMark>()
    const keptResultIds = new Set<string>()
    let sawTracked = false
    for (const { id } of results) {
      const mark = rebuildMarks.get(id)
      if (mark === undefined) {
        // 已结算的同批结果可能只留在回交历史里。
        if (echoedIds.has(id)) keptResultIds.add(id)
        continue
      }
      sawTracked = true
      if (mark.source.sessionId !== sessionId || sourceAborted(mark.source, signal)) continue
      if (mark.source.keyFingerprint !== fingerprint) continue
      if (mark.state === 'open' && !mark.source.recovering) {
        open.add(mark)
        keptResultIds.add(id)
      } else if (mark.state === 'completed') {
        keptResultIds.add(id)
      }
    }
    if (open.size === 0) {
      // 只拦住与恢复记录有关的回交。它们不影响同会话其他历史的重建。
      const knownTurn = [...echoedIds].some(id => rebuildMarks.get(id)?.source.sessionId === sessionId)
      return sawTracked || knownTurn ? { kind: 'ignored' } : { kind: 'none' }
    }
    for (const mark of open) {
      mark.source.recovering = true
      mark.state = 'claimed'
    }
    const signals = new Set(Array.from(open, mark => mark.source.signal))
    return { kind: 'claimed', marks: open, keptResultIds, signal: combineAbortSignals(...signals) }
  }

  function finishRebuildClaim(marks: ReadonlySet<RebuildMark>, succeeded: boolean): void {
    const now = clock.now()
    for (const mark of marks) {
      mark.source.recovering = false
      mark.state = succeeded ? 'completed' : 'open'
      if (succeeded) mark.at = now
    }
    pruneRebuildMarks(now)
  }

  return {
    ready,
    get baseUrl() { return baseUrl },
    get secret() { return secret },
    get port() { return port },
    get identitySignal() { return identity.signal },
    get mcpUrl() { return bridge.url },
    captureAdapterRequest,
    invalidateIdentity,
    close: closeServer,
  }
}

interface LiveRun {
  agent: CursorLocalAgent
  run: CursorRunHandle
  toolRun: ToolRun
  modelId: string
  /** 创建这一轮时解析出的 Key。只用来判断续答是不是同一把钥匙，abandon 时随会话丢掉。 */
  apiKey: string
  iterator: AsyncIterator<CursorStreamEvent>
  pendingStream: Promise<IteratorResult<CursorStreamEvent>> | undefined
  pendingBatch: Promise<readonly DispatchedToolCall[] | undefined> | undefined
  /** 同一次 SDK 运行跨多个响应；复用 agent 发起新运行时才重置计量历史。 */
  usage: RunUsage
  failure: CursorChatFailure | undefined
  attached: ServerResponse | undefined
  started: boolean
  closed: boolean
  handingOff: boolean
  agentClosed: boolean
  /** 终态不是成功。取消也算，但不改写给用户的结束原因。 */
  unsuccessful?: boolean
  /** 这一轮已经答完，正在等下一条用户消息。 */
  parked: boolean
  /** 正在创建、发送或读取这一轮，不能再交给别的请求。 */
  busy: boolean
  /** 工具调用已经交回 DSH，还没有结果。 */
  awaitingTools: boolean
  /** 上次成功请求的上下文指纹。只有停放之后才有。 */
  fingerprint: ContextFingerprint | undefined
  /** 当前这次请求的指纹。成功结束后才写进 fingerprint。 */
  pendingFingerprint: ContextFingerprint | undefined
  /** 已经完成的增量发送次数。满 20 次后下一次整段重建。 */
  incrementalSends: number
  /** 上一轮写给用户的助手正文，用来发现历史被改。 */
  assistantText: string
  /** 这一次读取里拼出来的助手正文。 */
  turnText: string
  /** 为真时，这次发送成功或交回工具后计入 incrementalSends。 */
  isIncrementalSend: boolean
  idleTimer: TimeoutHandle | undefined
  /** 创建这个 agent 时的模型参数。增量发送不能改掉它。 */
  selectionKey: string
  /** DSH 会话编号。空字符串表示这次请求没有带编号。 */
  sessionId: string
  /** 这一轮交回 DSH 的工具调用。续答要和助手消息里的调用对上。 */
  issuedCalls: IssuedToolCall[]
  hostStop: { signal: AbortSignal, callIds: Set<string>, listener: Disposable } | undefined
  /** Cursor 已压缩上下文，不能再按完整历史做增量。 */
  compaction: 'none' | 'summarized' | 'trimmed'
}

interface RunUsage {
  observed?: ReportableUsage
  reported?: ReportableUsage
  /** 本段内与最大推理计数配对的累计输出位置。 */
  reasoningOutputSinceReport?: number
}

/** 同一被取消的运行不能同时启动两次重建。 */
interface RebuildSource {
  readonly sessionId: string
  readonly signal: AbortSignal | undefined
  readonly keyFingerprint: string
  readonly strictIds?: ReadonlySet<string>
  recovering: boolean
}

interface RebuildMark {
  readonly source: RebuildSource
  at: number
  state: 'open' | 'claimed' | 'completed'
}

type RebuildClaim =
  | { kind: 'none' }
  | { kind: 'ignored' }
  | { kind: 'claimed', marks: ReadonlySet<RebuildMark>, keptResultIds: ReadonlySet<string>, signal: AbortSignal | undefined }

interface StartingRun {
  done: Promise<void>
  res: ServerResponse
  toolRun: ToolRun
  finish: () => void
  stopped: boolean
}

interface Pause {
  kind: 'tools' | 'done'
  id: string
  created: number
}

type DriveResult = 'continued' | 'tools' | 'failed' | 'disconnected' | 'auth-retry'

interface ToolResultInput {
  id: string
  parts: readonly ToolContentPart[]
  isError: boolean
}

/**
 * 工具挂起期间也依次处理状态、用量与摘要，直到有需要发送的内容。
 * 保留第一条可见输出给下一段 SSE，避免用量或状态事件挡住后面的降级裁剪通知。
 */
async function nextStreamOutput(session: LiveRun): Promise<IteratorResult<CursorStreamEvent>> {
  while (!session.closed) {
    const step = await session.iterator.next()
    if (session.closed || step.done) return step
    const event = step.value
    if (event.type === 'usage') {
      observeUsage(session.usage, event.usage)
    } else if (event.type === 'summary') {
      if (event.fallback) {
        session.compaction = 'trimmed'
      } else if (session.compaction === 'none') {
        session.compaction = 'summarized'
      }
    } else if (event.type !== 'status' || event.status.toLowerCase() === 'error') {
      return step
    }
  }
  return { done: true, value: undefined }
}

function observeRejection<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {
    // 没被选中的那一路可能在取消后拒绝。接住它，避免变成未处理拒绝。
  })
  return promise
}

function findSession(open: readonly LiveRun[], results: readonly ToolResultInput[]): LiveRun | undefined {
  return open.find(session => !session.closed && results.some(result => session.toolRun.hasPending(result.id)))
}

function endsWithToolResults(messages: readonly TranscriptMessage[]): boolean {
  const last = messages[messages.length - 1]
  return last !== undefined && last.role === 'tool'
}

/** 用适配器提供的来源和原文逐条核对序列化尾部，不能凭用户写出的标签判断来源。 */
function matchingToolReminders(messages: readonly TranscriptMessage[], reminders?: readonly string[]): readonly string[] {
  if (reminders === undefined || reminders.length === 0) return []
  const start = messages.length - reminders.length
  for (const [offset, text] of reminders.entries()) {
    const message = messages[start + offset]
    if (message?.role !== 'user') return []
    const content = message.content
    if (content === text) continue
    if (!Array.isArray(content) || content.length !== 1) return []
    const block: unknown = content[0]
    if (!isRecord(block) || block.type !== 'text' || block.text !== text) return []
  }
  return reminders
}

function settleMatching(
  session: LiveRun,
  results: readonly ToolResultInput[],
  imagesByCall: ReturnType<typeof continuationToolImagesByCall> | undefined,
  referenceNote: string,
  reminders: readonly string[],
): string[] {
  const settled: string[] = []
  let notes = referenceNote === '' ? reminders : [referenceNote, ...reminders]
  for (const result of results) {
    const images = imagesByCall?.get(result.id)
    const parts: ToolContentPart[] = [
      ...result.parts,
      ...images?.map(image => ({ type: 'image' as const, ...image })) ?? [],
    ]
    // 只随本批首个成功结算的结果附加一次，不改工具正文、失败状态或图片。
    for (const text of notes) parts.push({ type: 'text', text })
    if (session.toolRun.settle(result.id, { parts, isError: result.isError })) {
      notes = []
      settled.push(result.id)
    }
  }
  return settled
}

function collectToolResults(messages: readonly TranscriptMessage[], supportsImages: boolean): ToolResultInput[] {
  const results: ToolResultInput[] = []
  for (const message of messages) {
    if (message.role !== 'tool') continue
    if (typeof message.tool_call_id !== 'string' || message.tool_call_id === '') continue
    results.push({
      id: message.tool_call_id,
      parts: toolParts(message.content, supportsImages),
      isError: message.is_error === true,
    })
  }
  return results
}

/** 从紧邻本批结果的助手消息里识别同批调用，不把更早的历史当作本批回交。 */
function echoedCallIds(
  messages: readonly TranscriptMessage[],
  trailing: readonly TranscriptMessage[],
): ReadonlySet<string> {
  const ids = new Set<string>()
  const first = trailing[0]
  if (first === undefined) return ids
  for (let index = messages.indexOf(first) - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') break
    if (!Array.isArray(message.tool_calls)) continue
    for (const call of message.tool_calls) {
      if (isRecord(call) && typeof call.id === 'string') ids.add(call.id)
    }
  }
  return ids
}

function filterRecoveryResults(
  messages: readonly TranscriptMessage[],
  trailing: readonly TranscriptMessage[],
  allowed: ReadonlySet<string>,
): readonly TranscriptMessage[] {
  const seen = new Set<string>()
  const dropped = new Set<TranscriptMessage>()
  for (const message of trailing) {
    const id = message.tool_call_id
    if (typeof id !== 'string' || !allowed.has(id) || seen.has(id)) {
      dropped.add(message)
    } else {
      seen.add(id)
    }
  }
  return dropped.size === 0 ? messages : messages.filter(message => !dropped.has(message))
}

function releaseHostStop(session: LiveRun): void {
  session.hostStop?.listener[Symbol.dispose]()
  session.hostStop = undefined
}

function releaseAttached(session: LiveRun): void {
  const res = session.attached
  if (res === undefined) return
  session.attached = undefined
  if (session.handingOff || res.destroyed || res.writableEnded) return
  finishCancelled(res)
}

function isRetryableContinuationFailure(failure: CursorChatFailure | undefined): boolean {
  return failure?.kind === 'timeout' || failure?.kind === 'unknown'
}

function retainFailure(current: CursorChatFailure | undefined, next: CursorChatFailure): CursorChatFailure {
  if (current !== undefined && current.kind !== 'unknown' && next.kind === 'unknown') return current
  return next
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

function sourceAborted(source: RebuildSource, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || source.signal?.aborted === true
}

function writeIgnored(res: ServerResponse, modelId: string): void {
  const id = 'chatcmpl-cursor'
  const created = Math.floor(Date.now() / 1000)
  writeChunk(res, finishChunk(id, created, modelId, 'stop', undefined))
  writeDone(res)
}

function requestedTools(value: unknown): BridgeTool[] {
  if (!Array.isArray(value)) return []
  const tools: BridgeTool[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) continue
    const source = item.function
    const fn = isRecord(source) ? source : item
    if (typeof fn.name !== 'string' || fn.name === '' || seen.has(fn.name)) continue
    seen.add(fn.name)
    const tool: BridgeTool = { name: fn.name }
    if (typeof fn.description === 'string' && fn.description !== '') tool.description = fn.description
    if (isPlainObject(fn.parameters)) tool.parameters = fn.parameters
    tools.push(tool)
  }
  return tools
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toolParts(content: unknown, supportsImages: boolean): readonly ToolContentPart[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }]
  const parts: ToolContentPart[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push({ type: 'text', text: part })
      continue
    }
    if (!isPlainObject(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
      continue
    }
    if (!supportsImages) continue
    if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
      parts.push({ type: 'image', data: part.data, mimeType: part.mimeType })
      continue
    }
    if (part.type === 'image_url') {
      const image = imagePart(part.image_url)
      if (image !== undefined) parts.push(image)
    }
  }
  return parts.length === 0 ? [{ type: 'text', text: '' }] : parts
}

function imagePart(value: unknown): ToolContentPart | undefined {
  let url: string | undefined
  if (typeof value === 'string') url = value
  else if (isPlainObject(value) && typeof value.url === 'string') url = value.url
  if (url === undefined) return undefined
  const image = dataUrlImage(url)
  if (image === undefined) return undefined
  return { type: 'image', data: image.data, mimeType: image.mimeType }
}

/** 同一运行重报旧快照时，用量不回退。 */
function observeUsage(usage: RunUsage, next: ReportableUsage): void {
  const { observed: previous, reported } = usage
  if (next.reasoningTokens !== undefined) {
    // 派发后的旧段总数可能迟到。它只能修正当前段计算增量的起点。
    if (reported !== undefined && next.outputTokens === reported.outputTokens
      && (reported.reasoningTokens === undefined || next.reasoningTokens > reported.reasoningTokens)) {
      usage.reported = { ...reported, reasoningTokens: next.reasoningTokens }
    }
    const previousReasoning = previous?.reasoningTokens
    if (previousReasoning === undefined || next.reasoningTokens > previousReasoning) {
      usage.reasoningOutputSinceReport = next.outputTokens
    } else if (next.reasoningTokens === previousReasoning) {
      usage.reasoningOutputSinceReport = Math.max(usage.reasoningOutputSinceReport ?? 0, next.outputTokens)
    }
  }
  if (previous === undefined) {
    usage.observed = next
    return
  }
  const reasoningTokens = previous.reasoningTokens === undefined || next.reasoningTokens === undefined
    ? previous.reasoningTokens ?? next.reasoningTokens
    : Math.max(previous.reasoningTokens, next.reasoningTokens)
  usage.observed = {
    inputTokens: Math.max(previous.inputTokens, next.inputTokens),
    outputTokens: Math.max(previous.outputTokens, next.outputTokens),
    cacheReadTokens: Math.max(previous.cacheReadTokens, next.cacheReadTokens),
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

/** 结束当前响应。输入、输出、缓存记录已发送量，推理差值使用对应输出位置的已知总数。 */
function takeUnreportedUsage({ run, usage }: LiveRun, capture: AdapterRequest | undefined): ReportableUsage | undefined {
  // 工具回调可能在等待 DSH，不能依赖下一条流消息，也不能在这里等待 run 结束。
  const modelUsage = run.modelUsage?.()
  if (modelUsage !== undefined) observeUsage(usage, modelUsage)
  const { observed, reported, reasoningOutputSinceReport } = usage
  if (observed === undefined) return undefined
  delete usage.reasoningOutputSinceReport

  const inputTokens = observed.inputTokens - (reported?.inputTokens ?? 0)
  const outputTokens = observed.outputTokens - (reported?.outputTokens ?? 0)
  // 每次回交都结束这一段，包括直连 SSE。窗口样本只经进程内请求传给 DSH。
  const lastCallUsage = run.takeLastCallUsage?.(inputTokens, outputTokens)
  if (capture !== undefined) capture.lastCallUsage = lastCallUsage
  const reportedCache = reported?.cacheReadTokens ?? 0
  // 缓存是输入的明细；迟到的部分等有新增输入再报告。
  const cacheReadTokens = Math.min(inputTokens, observed.cacheReadTokens - reportedCache)
  const reasoningTotal = reasoningOutputSinceReport === undefined ? undefined : observed.reasoningTokens
  // 有输出却缺少前段的推理总数时，后到的明细无法归入当前段。
  const beforeReasoning = reported?.reasoningTokens
  const canCompareReasoning = beforeReasoning !== undefined || (reported?.outputTokens ?? 0) === 0 || reasoningTotal === 0
  const reasoningDelta = canCompareReasoning && reasoningTotal !== undefined
    ? reasoningTotal - (beforeReasoning ?? 0)
    : undefined
  const coversOutput = reasoningOutputSinceReport === observed.outputTokens
  const hasKnownZero = coversOutput && (outputTokens > 0 || reported === undefined)
  const reasoningTokens = reasoningDelta !== undefined && reasoningDelta <= outputTokens
    && (reasoningDelta > 0 || (reasoningDelta === 0 && hasKnownZero))
    ? reasoningDelta
    : undefined

  // 只把覆盖当前输出位置的明细作为下一段基线。该基线也可以由迟到快照确认。
  const unchangedReasoning = outputTokens === 0 ? beforeReasoning : undefined
  const reportedReasoning = coversOutput ? reasoningTotal : unchangedReasoning
  usage.reported = {
    inputTokens: observed.inputTokens,
    outputTokens: observed.outputTokens,
    cacheReadTokens: reportedCache + cacheReadTokens,
    ...reportedReasoning === undefined ? {} : { reasoningTokens: reportedReasoning },
  }
  const hasNewReasoning = reasoningTokens !== undefined && (reasoningTokens > 0 || reported?.reasoningTokens === undefined)
  if (reported !== undefined && inputTokens === 0 && outputTokens === 0 && !hasNewReasoning) return undefined
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 宿主这一轮点名的思考档位。不在目录声明里的值由目录组装时丢掉。 */
function requestReasoningEffort(body: Record<string, unknown>): string | undefined {
  if (typeof body.reasoning_effort === 'string' && body.reasoning_effort !== '') return body.reasoning_effort
  if (isRecord(body.reasoning) && typeof body.reasoning.effort === 'string' && body.reasoning.effort !== '') {
    return body.reasoning.effort
  }
  return undefined
}

function requestSessionId(req: IncomingMessage): string {
  return headerText(req.headers['x-session-id'])?.trim() ?? ''
}

function headerText(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  return typeof raw === 'string' ? raw : undefined
}

function authorized(header: string | string[] | undefined, expected: Buffer): boolean {
  const value = headerText(header)
  if (value === undefined) return false
  const match = /^Bearer (.+)$/.exec(value)
  const token = match?.[1]
  if (token === undefined) return false
  const actual = Buffer.from(token)
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function transcriptMessages(value: unknown): TranscriptMessage[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const messages: TranscriptMessage[] = []
  for (const item of value) {
    if (!isTranscriptMessage(item)) continue
    messages.push(item)
  }
  return messages.length === 0 ? undefined : messages
}

function isTranscriptMessage(value: unknown): value is TranscriptMessage {
  return typeof value === 'object' && value !== null
}

function endChatResponse(res: ServerResponse): void {
  finishCancelled(res)
  if (!res.destroyed) res.req.destroy()
}

function finishCredentialCancelled(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return
  res.setHeader('Connection', 'close')
  finishCancelled(res)
}

function finishCancelled(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) writeDone(res)
  else writeJson(res, 499, { error: { message: 'cancelled', code: 'cancelled' } })
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

function ensureSse(res: ServerResponse): void {
  if (res.headersSent || res.destroyed) return
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
}

function writeChunk(res: ServerResponse, chunk: ChatChunk): boolean {
  if (res.destroyed || res.writableEnded) return false
  ensureSse(res)
  res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  return true
}

function writeDone(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) return
  ensureSse(res)
  res.write('data: [DONE]\n\n')
  res.end()
}

function toolCallsChunk(
  id: string,
  created: number,
  model: string,
  calls: readonly DispatchedToolCall[],
  sawRole: boolean,
): ChatChunk {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{
      index: 0,
      delta: {
        ...sawRole ? {} : { role: 'assistant' },
        tool_calls: calls.map((call, index) => ({
          index,
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.argumentsJson },
        })),
      },
      finish_reason: null,
    }],
  }
}

function deltaChunk(
  id: string,
  created: number,
  model: string,
  delta: { content?: string, reasoning_content?: string },
  sawRole: boolean,
): ChatChunk {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{
      index: 0,
      delta: {
        ...sawRole ? {} : { role: 'assistant' },
        ...delta,
      },
      finish_reason: null,
    }],
  }
}

/**
 * pi-ai 把不认识的 finish_reason 收成 `Provider finish_reason: …`。
 * 状态码写进这句话，宿主分类器才能在没有 HTTP 状态的中途失败里认出 401、429 和 408。
 * 超时用 408，避免 5xx 被先判成服务器错误。
 */
function wireFinishReason(failure: CursorChatFailure): string {
  return `${failure.status} ${failure.message}`
}

function finishChunk(
  id: string,
  created: number,
  model: string,
  finishReason: string,
  usage: ReportableUsage | undefined,
): ChatChunk {
  const chunk: ChatChunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  }
  if (usage !== undefined) {
    chunk.usage = {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.outputTokens,
      total_tokens: usage.inputTokens + usage.outputTokens,
      prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
      ...usage.reasoningTokens === undefined ? {} : {
        completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
      },
    }
  }
  return chunk
}
