/**
 * 回环 MCP 服务。只监听 127.0.0.1，路径里带一次性令牌。
 *
 * 每轮工具清单来自 DSH 请求，对外名称加 `dsh__` 前缀。
 * 调用先排队，短窗口内到达的调用合成一批，然后挂起，直到按编号结算。
 * 同一次调用只结算一次。客户端断开时取消这一轮尚未结算的调用。
 * HTTP 挂起接近 SDK 的 60 秒上限时先取消运行。进程内回调共用队列和审批流程，独立计时。
 *
 * 挂起、合并和恰好一次结算的行为参考 pi-cursor-sdk 的工具桥
 * （MIT，https://github.com/fitchmultz/pi-cursor-sdk）。
 * 本文件是独立实现，没有复制其源码，也不改全局定时器。
 *
 * @module dsh-cursor-connect/mcp-bridge
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { hasJsonContentType } from './json-content-type.ts'
import { loopbackHostHeader, loopbackOrigin, remoteIsLoopback } from './loopback.ts'
import { readHttpBody } from './read-body.ts'

const REQUEST_BODY_LIMIT = 1024 * 1024
const PROTOCOL_VERSION = '2025-03-26'
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])
export const DSH_TOOL_PREFIX = 'dsh__'
export const DEFAULT_TOOL_BATCH_WINDOW_MS = 40
/** SDK 内置 MCP 工具超时。没有公开选项，这里不能把它改长。 */
export const SDK_MCP_TOOL_TIMEOUT_MS = 60_000
/**
 * 提前取消的余量。计时从桥接收请求开始，比 SDK 客户端发请求更晚，
 * 余量用来在 SDK 把挂起调用当成工具失败交给模型之前停掉这一轮。
 */
export const PENDING_CALL_TIMEOUT_MARGIN_MS = 5_000
export const DEFAULT_PENDING_CALL_TIMEOUT_MS = SDK_MCP_TOOL_TIMEOUT_MS - PENDING_CALL_TIMEOUT_MARGIN_MS
/** 进程内回调没有 HTTP 请求期限。仍对失去宿主的调用设置释放上限。 */
export const LOCAL_TOOL_TIMEOUT_MS = 10 * 60_000
const LONG_RUNNING_TOOLS = new Set(['pwsh', 'bash', 'mcp_execute_tool'])
const MCP_CALL_TIMEOUT = /^(?:Error:\s*)?(?:stdio\s+)?tools\/call timeout after \d+ms\s*$/i
const MCP_TIMEOUT_NOTE = '[DSH] The underlying job may still be running. Check its status or saved output before retrying. '
  + 'If the tool supports background jobs, request a job ID and poll with a short wait.'

/** 挂起调用计时用的时钟。默认实现调用全局定时器，不替换它。 */
export interface TimeoutHandle {
  unref?: () => void
}

export interface TimeoutClock {
  now(): number
  setTimeout(handler: () => void, ms: number): TimeoutHandle
  clearTimeout(handle: TimeoutHandle): void
}

/** 测试和 shim 可以共用的真实时钟。它调用全局定时器，不替换它们。 */
export function defaultTimeoutClock(): TimeoutClock {
  return {
    now: () => Date.now(),
    setTimeout(handler, ms) {
      return setTimeout(handler, ms)
    },
    clearTimeout(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
  }
}

/** DSH 这一轮给出的一个工具。name 是原名，不含 dsh__ 前缀。 */
export interface BridgeTool {
  name: string
  description?: string
  parameters?: Readonly<Record<string, unknown>>
}

/** 已经交给 shim 的一条调用。name 是 DSH 原名，argumentsJson 是参数原文。 */
export interface DispatchedToolCall {
  id: string
  name: string
  argumentsJson: string
}

export type ToolContentPart =
  | { type: 'text', text: string }
  | { type: 'image', data: string, mimeType: string }

/** 送回挂起调用的正文。isError 为真时 Cursor 会把它当成工具失败。 */
export interface ToolOutput {
  parts: readonly ToolContentPart[]
  isError: boolean
}

/**
 * 一轮挂起调用。
 * nextBatch 在这一轮被取消时给出 undefined，不会拒绝。
 */
export interface ToolRun {
  /** 这一轮专属地址，路径是令牌再加 run 编号。取消后该地址失效。 */
  readonly url: string
  /** 每次 send 独立绑定。被绑定的名字不再通过 HTTP MCP 暴露。 */
  bindLocalTools(): readonly BridgeCallbackTool[]
  /** 进入空闲前关闭全部工具入口。有未完成的迟到调用时不允许复用。 */
  park(): boolean
  nextBatch(): Promise<readonly DispatchedToolCall[] | undefined>
  /** 记录已经写给 DSH 的一批调用，供断连或超时后恢复。 */
  markIssued(batch: readonly DispatchedToolCall[]): void
  /** 编号已经派发、尚未结算时为 true。 */
  hasPending(id: string): boolean
  /** 换成这一轮请求里的工具清单。不取消已经派发的调用。 */
  replaceTools(tools: readonly BridgeTool[]): void
  /**
   * 按编号结算一次。
   * 编号不存在、还在排队，或已经结算过时返回 false，不写第二次响应。
   */
  settle(id: string, output: ToolOutput): boolean
  /** 拒绝尚未结算的调用，并使这一轮地址失效。不触发 whenCancelled。 */
  cancel(): void
  /** MCP 客户端断开时通知已交给 DSH、尚未结算的编号。shim 主动 cancel 不会触发。 */
  whenCancelled(listener: (ids: readonly string[]) => void): void
  /**
   * 挂起调用到达等待上限时调用，参数是已交给 DSH、尚未结算的编号。
   * 监听器应先取消 Cursor 运行，且不要在这个回调里关闭 agent。
   * 桥在监听器完成后才写 MCP 响应。
   */
  whenTimedOut(listener: (ids: readonly string[]) => void | Promise<void>): void
  /**
   * 超时路径已经写完 MCP 响应后调用。
   * 关闭 agent 会拆掉 MCP 连接，所以放在响应写完之后。
   */
  afterTimedOut(listener: () => void): void
}

/**
 * 进程内的回环 MCP。
 * ready 在监听失败时拒绝。close 会取消当前轮次并关掉端口。
 */
export interface McpBridge {
  /** 监听成功后才解决。失败时拒绝，url 保持空字符串。 */
  ready: Promise<void>
  /** `http://127.0.0.1:<port>/<token>`。ready 成功之后才非空。 */
  readonly url: string
  readonly port: number
  /**
   * 再开一轮，地址是令牌再加这一轮的编号。
   * 不取消其他还在等结果的轮次。
   */
  openRun(tools: readonly BridgeTool[]): ToolRun
  /** 取消挂起调用并停止监听。重复调用返回同一件清理。 */
  close(): Promise<void>
}

/**
 * batchWindowMs 是并行调用合成一批前等待的毫秒数，缺省 40。
 * pendingTimeoutMs 控制 HTTP 工具的等待上限，进程内回调使用独立的本地上限。
 */
export interface McpBridgeOptions {
  batchWindowMs?: number
  pendingTimeoutMs?: number
  timeoutClock?: TimeoutClock
  /** 一次工具调用已经被挂起。测试用它等待服务端，而不是固定睡眠。 */
  onCallAccepted?: () => void
}

interface PendingCall {
  id: string
  name: string
  argumentsJson: string
  state: 'queued' | 'dispatched' | 'settled'
  reply: (output: ToolOutput) => void
  deadline: number
  issued: boolean
  responded: boolean
}

type JsonRpcId = number | string | null

/**
 * 在 127.0.0.1 的随机端口上提供 HTTP MCP。
 * ready 成功之后 url 才可用。
 */
export function createMcpBridge(options: McpBridgeOptions = {}): McpBridge {
  const token = randomBytes(32).toString('base64url')
  const tokenBytes = Buffer.from(token)
  const windowMs = options.batchWindowMs ?? DEFAULT_TOOL_BATCH_WINDOW_MS
  const pendingTimeoutMs = options.pendingTimeoutMs ?? DEFAULT_PENDING_CALL_TIMEOUT_MS
  const clock = options.timeoutClock ?? defaultTimeoutClock()
  const onCallAccepted = options.onCallAccepted
  let url = ''
  let port = 0
  let listening = false
  let closeRequested = false
  let closeTask: Promise<void> | undefined
  let shutdown: () => Promise<void> = () => Promise.resolve()
  const runs = new Map<string, Run>()

  const ready = new Promise<void>((resolve, reject) => {
    const server = createServer((req, res) => {
      void handleRequest(req, res).catch(() => {
        writeJson(res, 500, { error: { message: 'mcp bridge failed', code: 'internal_error' } })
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
        reject(new Error('mcp bridge has no port'))
        return
      }
      port = address.port
      url = `http://127.0.0.1:${address.port}/${token}`
      resolve()
    })
  })

  function openRun(tools: readonly BridgeTool[]): ToolRun {
    const id = randomBytes(16).toString('base64url')
    const run = new Run(tools, windowMs, `${url}/${id}`, () => {
      runs.delete(id)
    }, pendingTimeoutMs, clock, onCallAccepted)
    runs.set(id, run)
    return run
  }

  const closeBridge = (): Promise<void> => {
    if (closeTask !== undefined) return closeTask
    closeRequested = true
    for (const run of [...runs.values()]) run.cancel()
    closeTask = listening ? shutdown() : ready.then(() => undefined, () => undefined)
    return closeTask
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
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route = locate(pathname, tokenBytes, runs)
    if (route.kind === 'denied') {
      writeJson(res, 401, { error: { message: 'invalid token', code: 'invalid_token' } })
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } })
      return
    }
    if (!hasJsonContentType(req.headersDistinct['content-type'])) {
      writeJson(res, 415, { error: { message: 'unsupported media type', code: 'invalid_request_error' } })
      return
    }
    let raw: string
    try {
      raw = await readHttpBody(req, REQUEST_BODY_LIMIT)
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
      writeRpc(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      writeRpc(res, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })
      return
    }
    const id = rpcId(parsed.id)
    if (parsed.method.startsWith('notifications/')) {
      res.writeHead(202)
      res.end()
      return
    }
    if (id === undefined) {
      writeRpc(res, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })
      return
    }
    if (parsed.method === 'initialize') {
      const params = isRecord(parsed.params) ? parsed.params : {}
      writeRpc(res, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedProtocol(params.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh-cursor-connect', version: '0.0.0' },
        },
      })
      return
    }
    if (parsed.method === 'ping') {
      writeRpc(res, { jsonrpc: '2.0', id, result: {} })
      return
    }
    if (parsed.method === 'tools/list' || parsed.method === 'tools/call') {
      if (route.kind !== 'run') {
        writeJson(res, 404, { error: { message: 'unknown run', code: 'run_not_found' } })
        return
      }
    }
    if (parsed.method === 'tools/list' && route.kind === 'run') {
      writeRpc(res, { jsonrpc: '2.0', id, result: { tools: route.run.listedTools() } })
      return
    }
    if (parsed.method === 'tools/call' && route.kind === 'run') {
      const params = isRecord(parsed.params) ? parsed.params : {}
      const name = typeof params.name === 'string' ? params.name : ''
      if (name === '') {
        writeRpc(res, { jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid params' } })
        return
      }
      const accepted = route.run.acceptCall(name, params.arguments, res, id)
      if (!accepted) {
        writeRpc(res, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'unknown tool' }], isError: true },
        })
      }
      return
    }
    writeRpc(res, { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
  }

  return {
    ready,
    get url() { return url },
    get port() { return port },
    openRun,
    close: closeBridge,
  }
}

/** 仅向 DSH 派发请求。回调本身不执行命令，也不替宿主做审批决定。 */
export interface BridgeCallbackTool extends ListedTool {
  execute(args: Record<string, unknown>): Promise<ToolOutput>
}

class Run implements ToolRun {
  readonly url: string
  private readonly byName = new Map<string, BridgeTool>()
  private callbacks = new Map<string, BridgeTool>()
  private readonly pending = new Map<string, PendingCall>()
  private readonly queued: PendingCall[] = []
  private readonly batchWaiters: Array<(batch: readonly DispatchedToolCall[] | undefined) => void> = []
  private readonly batchBuffer: DispatchedToolCall[][] = []
  private readonly clientDisconnectListeners: Array<(ids: readonly string[]) => void> = []
  private readonly timeoutListeners: Array<(ids: readonly string[]) => void | Promise<void>> = []
  private readonly timeoutSettledListeners: Array<() => void> = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private pendingTimer: TimeoutHandle | undefined
  private cancelled = false
  private expiring = false

  constructor(
    tools: readonly BridgeTool[],
    private readonly windowMs: number,
    url: string,
    private readonly detach: () => void,
    private readonly pendingTimeoutMs: number,
    private readonly clock: TimeoutClock,
    private readonly onCallAccepted: (() => void) | undefined,
  ) {
    this.url = url
    this.fill(tools)
  }

  replaceTools(tools: readonly BridgeTool[]): void {
    const previous = new Map(this.byName)
    this.fill(tools)
    // SDK 在 send 内不能更新回调定义。撤销或变更后旧回调失效，新定义由 HTTP 提供。
    const revoked = new Set<string>()
    for (const [name, tool] of previous) {
      if (isDeepStrictEqual(tool, this.byName.get(name))) continue
      this.callbacks.delete(name)
      revoked.add(name)
    }
    if (revoked.size === 0) return
    // 在上一批等待期间可能已有下一批排队。仅已交给 DSH 的调用可以按旧定义接收结果。
    for (const call of this.pending.values()) {
      if (call.issued || !revoked.has(call.name)) continue
      this.pending.delete(call.id)
      call.state = 'settled'
      this.respond(call, unavailableTool())
    }
    this.armPendingTimeout()
  }

  bindLocalTools(): readonly BridgeCallbackTool[] {
    const bindings = new Map<string, BridgeTool>()
    this.callbacks = bindings
    if (this.cancelled || this.expiring) return []
    // DSH 等整批完成才交回结果。长短工具混用 HTTP 时，短工具仍会在 55 秒取消整批。
    if (![...this.byName.keys()].some(name => LONG_RUNNING_TOOLS.has(name))) return []
    const callbacks: BridgeCallbackTool[] = []
    for (const tool of this.byName.values()) {
      bindings.set(tool.name, tool)
      callbacks.push({
        ...listedTool(tool),
        execute: async args => {
          if (this.cancelled || this.expiring || this.callbacks !== bindings || !bindings.has(tool.name)) {
            return unavailableTool()
          }
          const json = JSON.stringify(args)
          if (Buffer.byteLength(json) > REQUEST_BODY_LIMIT) {
            return { parts: [{ type: 'text', text: 'request body too large' }], isError: true }
          }
          return new Promise<ToolOutput>(resolve => {
            this.enqueue(tool.name, json, LOCAL_TOOL_TIMEOUT_MS, resolve)
          })
        },
      })
    }
    return callbacks
  }

  park(): boolean {
    this.callbacks.clear()
    this.byName.clear()
    return !this.cancelled && !this.expiring && this.pending.size === 0
  }

  hasPending(id: string): boolean {
    if (this.cancelled || this.expiring) return false
    return this.pending.get(id)?.state === 'dispatched'
  }

  private fill(tools: readonly BridgeTool[]): void {
    this.byName.clear()
    for (const tool of tools) {
      if (tool.name === '' || this.byName.has(tool.name)) continue
      this.byName.set(tool.name, tool)
    }
  }

  listedTools(): readonly ListedTool[] {
    return [...this.byName.values()].filter(tool => !this.callbacks.has(tool.name)).map(listedTool)
  }

  /**
   * 认下一次工具调用并挂起 HTTP 响应。
   * 名字不在这一轮清单里时返回 false，由调用方立刻回错误。
   */
  acceptCall(mcpName: string, args: unknown, res: ServerResponse, rpcId: JsonRpcId): boolean {
    if (this.cancelled) return false
    if (!mcpName.startsWith(DSH_TOOL_PREFIX)) return false
    const name = mcpName.slice(DSH_TOOL_PREFIX.length)
    if (!this.byName.has(name) || this.callbacks.has(name)) return false
    const call = this.enqueue(name, argumentsJson(args), this.pendingTimeoutMs, output => {
      writeRpc(res, { jsonrpc: '2.0', id: rpcId, result: { content: output.parts, isError: output.isError } })
    })
    res.on('close', () => {
      if (call.responded || call.state === 'settled') return
      call.responded = true
      this.failFromClient()
    })
    return true
  }

  private enqueue(name: string, json: string, timeoutMs: number, reply: (output: ToolOutput) => void): PendingCall {
    const call: PendingCall = {
      id: `call_${randomBytes(12).toString('hex')}`,
      name,
      argumentsJson: json,
      state: 'queued',
      reply,
      deadline: this.clock.now() + timeoutMs,
      issued: false,
      responded: false,
    }
    this.pending.set(call.id, call)
    // 取消还没写完响应时，新调用先挂着，和这一轮一起以取消结束。
    // 立刻回 unknown tool 会在运行停下之前把工具错误交给模型。
    if (!this.expiring) {
      this.queued.push(call)
      if (this.timer === undefined) {
        this.timer = setTimeout(() => this.flush(), this.windowMs)
        this.timer.unref?.()
      }
    }
    try {
      this.onCallAccepted?.()
    } catch {
      // 观察者失败不能把已经挂起的调用留在队列外面。
    }
    return call
  }

  nextBatch(): Promise<readonly DispatchedToolCall[] | undefined> {
    if (this.cancelled || this.expiring) return Promise.resolve(undefined)
    while (this.batchBuffer.length > 0) {
      const buffered = this.batchBuffer.shift()?.filter(call => this.hasPending(call.id))
      if (buffered?.length) return Promise.resolve(buffered)
    }
    return new Promise(resolve => {
      this.batchWaiters.push(resolve)
    })
  }

  markIssued(batch: readonly DispatchedToolCall[]): void {
    for (const { id } of batch) {
      const call = this.pending.get(id)
      if (call?.state === 'dispatched') call.issued = true
    }
  }

  settle(id: string, output: ToolOutput): boolean {
    if (this.expiring || this.cancelled) return false
    const call = this.pending.get(id)
    if (call === undefined || call.state !== 'dispatched') return false
    call.state = 'settled'
    this.pending.delete(id)
    this.respond(call, output)
    this.armPendingTimeout()
    return true
  }

  cancel(): void {
    this.finishPending()
  }

  whenCancelled(listener: (ids: readonly string[]) => void): void {
    this.clientDisconnectListeners.push(listener)
  }

  whenTimedOut(listener: (ids: readonly string[]) => void | Promise<void>): void {
    this.timeoutListeners.push(listener)
  }

  afterTimedOut(listener: () => void): void {
    this.timeoutSettledListeners.push(listener)
  }

  private failFromClient(): void {
    if (this.expiring) return
    const ids = this.pendingIssuedIds()
    if (!this.finishPending()) return
    for (const listener of this.clientDisconnectListeners) listener(ids)
  }

  private pendingIssuedIds(): string[] {
    const ids: string[] = []
    for (const call of this.pending.values()) {
      if (call.issued) ids.push(call.id)
    }
    return ids
  }

  /**
   * 还有派发后的调用时，在 SDK 把超时当成工具失败之前通知调用方。
   * 监听器完成前不写 MCP 响应，模型就看不到这次失败。
   */
  private expire(): void {
    if (this.cancelled || this.expiring || this.pending.size === 0) return
    this.expiring = true
    this.disarmPendingTimeout()
    const ids = this.pendingIssuedIds()
    const waits: Promise<void>[] = []
    for (const listener of this.timeoutListeners) {
      try {
        waits.push(Promise.resolve(listener(ids)))
      } catch {
        // 同步抛错说明运行可能没取消。挂起的 HTTP 仍要结束，否则会拖到 SDK 自己的 60 秒超时。
        waits.push(Promise.resolve())
      }
    }
    const finish = (): void => {
      this.finishPending()
      for (const listener of this.timeoutSettledListeners) listener()
    }
    if (waits.length === 0) {
      finish()
      return
    }
    void Promise.all(waits).then(finish, () => {
      // 取消运行的 Promise 被拒绝时同样结束 HTTP。拒绝留在这里，避免变成未处理拒绝。
      finish()
    })
  }

  /** 第一次取消返回 true。重复调用不再改状态。 */
  private finishPending(): boolean {
    if (this.cancelled) return false
    this.cancelled = true
    this.callbacks.clear()
    this.byName.clear()
    this.expiring = false
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.disarmPendingTimeout()
    const calls = [...this.pending.values()]
    this.pending.clear()
    this.queued.length = 0
    for (const call of calls) {
      if (call.state === 'settled') continue
      call.state = 'settled'
      this.respond(call, { parts: [{ type: 'text', text: 'cancelled' }], isError: true })
    }
    this.batchBuffer.length = 0
    const waiters = this.batchWaiters.splice(0)
    for (const waiter of waiters) waiter(undefined)
    this.detach()
    return true
  }

  private flush(): void {
    this.timer = undefined
    if (this.cancelled || this.expiring) return
    const batch = this.queued.splice(0).filter(call => call.state === 'queued')
    if (batch.length === 0) return
    const dispatched: DispatchedToolCall[] = []
    for (const call of batch) {
      call.state = 'dispatched'
      dispatched.push({ id: call.id, name: call.name, argumentsJson: call.argumentsJson })
    }
    const waiter = this.batchWaiters.shift()
    if (waiter !== undefined) waiter(dispatched)
    else this.batchBuffer.push(dispatched)
    this.armPendingTimeout()
  }

  private armPendingTimeout(): void {
    // 同批可能包含两种通道。按最早的绝对期限计时，结算短调用不会提前取消余下的长调用。
    this.disarmPendingTimeout()
    if (this.cancelled || this.expiring) return
    let deadline = Infinity
    for (const call of this.pending.values()) {
      if (call.state === 'dispatched') deadline = Math.min(deadline, call.deadline)
    }
    if (deadline === Infinity) return
    const timer = this.clock.setTimeout(() => {
      this.pendingTimer = undefined
      this.expire()
    }, Math.max(0, deadline - this.clock.now()))
    timer.unref?.()
    this.pendingTimer = timer
  }

  private disarmPendingTimeout(): void {
    if (this.pendingTimer === undefined) return
    this.clock.clearTimeout(this.pendingTimer)
    this.pendingTimer = undefined
  }

  private respond(call: PendingCall, output: ToolOutput): void {
    if (call.responded) return
    call.responded = true
    // 等待远端 MCP 响应超时不能证明实际工作已停止，保留错误原文和失败标记。
    const first = output.parts[0]
    if (call.name === 'mcp_execute_tool' && output.isError && first?.type === 'text' && MCP_CALL_TIMEOUT.test(first.text)) {
      call.reply({ ...output, parts: [...output.parts, { type: 'text', text: MCP_TIMEOUT_NOTE }] })
      return
    }
    call.reply(output)
  }
}

interface ListedTool {
  name: string
  description?: string
  inputSchema: Readonly<Record<string, unknown>> | { type: 'object', properties: Record<string, never> }
}

function unavailableTool(): ToolOutput {
  return { parts: [{ type: 'text', text: 'tool no longer available' }], isError: true }
}

function listedTool(tool: BridgeTool): ListedTool {
  return {
    name: `${DSH_TOOL_PREFIX}${tool.name}`,
    inputSchema: plainSchema(tool.parameters),
    ...tool.description === undefined ? {} : { description: tool.description },
  }
}

function argumentsJson(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return '{}'
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text : '{}'
  } catch {
    return '{}'
  }
}

type Route =
  | { kind: 'denied' }
  | { kind: 'base' }
  | { kind: 'missing' }
  | { kind: 'run', run: Run }

function locate(pathname: string, tokenBytes: Buffer, runs: ReadonlyMap<string, Run>): Route {
  const parts = pathname.split('/').filter(part => part !== '')
  const token = parts[0]
  if (token === undefined || parts.length > 2 || !secretEquals(token, tokenBytes)) return { kind: 'denied' }
  if (parts.length === 1) return { kind: 'base' }
  const runId = parts[1]
  if (runId === undefined) return { kind: 'missing' }
  const run = runs.get(runId)
  return run === undefined ? { kind: 'missing' } : { kind: 'run', run }
}

function secretEquals(actual: string, expected: Buffer): boolean {
  const bytes = Buffer.from(actual)
  if (bytes.length !== expected.length) return false
  return timingSafeEqual(bytes, expected)
}

function negotiatedProtocol(value: unknown): string {
  if (typeof value === 'string' && SUPPORTED_PROTOCOLS.has(value)) return value
  return PROTOCOL_VERSION
}

function plainSchema(value: Readonly<Record<string, unknown>> | undefined): ListedTool['inputSchema'] {
  if (value === undefined || Array.isArray(value)) return { type: 'object', properties: {} }
  return value
}

function rpcId(value: unknown): JsonRpcId | undefined {
  if (typeof value === 'number' || typeof value === 'string' || value === null) return value
  return undefined
}

function headerText(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  return typeof raw === 'string' ? raw : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

function writeRpc(res: ServerResponse, body: unknown): void {
  writeJson(res, 200, body)
}
