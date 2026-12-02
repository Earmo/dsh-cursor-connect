/**
 * 启动 Cursor CLI、读取 stream-json。stderr 和原始帧不离开本模块。
 */
import { spawn as spawnChild } from 'node:child_process'
import type { SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Hash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import type { Readable } from 'node:stream'
import { CURSOR_API_KEY_ENV, redactCursorKey } from './credentials.ts'
import type { CursorDelegationPermission, CursorDelegationProgress } from './status-paths.ts'

export const DELEGATION_TIMEOUT_MS = 120_000
/** 发送终止信号后允许等待的时间；超时仍须等退出确认才释放资源。 */
export const DELEGATION_STOP_GRACE_MS = 5_000

const REPLY_LIMIT = 20_000
const MAX_FRAME_LENGTH = 2 * 1024 * 1024
const MAX_TOOL_CALLS = 32
const MAX_MODEL_ROUNDS = 10
const RECENT_ASSISTANT_FRAMES = 32
const UNVERIFIED_MODEL_ROUNDS = '无法确认 Cursor 委派的模型轮次。'
const TASKKILL_TIMEOUT_MS = 2_000
const CHILD_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
  'CURSOR_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
])

interface CursorCliChild {
  readonly stdout: Readable
  readonly pid?: number | undefined
  readonly exitCode?: number | null
  readonly signalCode?: NodeJS.Signals | null
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'close', listener: (code: number | null) => void): unknown
  kill(signal: NodeJS.Signals): boolean
  unref?(): unknown
}

type CursorSpawnOptions = SpawnOptions & {
  cwd: string
  env: NodeJS.ProcessEnv
  shell: false
  stdio: ['ignore', 'pipe', 'ignore']
}

/** 接收 argv 与最小环境的进程入口；测试可返回提供同样事件的假子进程。 */
export type SpawnCursorCli = (file: string, args: readonly string[], options: CursorSpawnOptions) => CursorCliChild

/** 已校验的单次 CLI 调用；progress 只在流式输出期间更新。 */
export interface CursorCliRequest {
  entry: string
  cwd: string
  apiKey: string
  prompt: string
  permission: Exclude<CursorDelegationPermission, 'read-only'>
  model?: string
  resumeId?: string
  signal: AbortSignal
  progress: CursorDelegationProgress
}

/** 一次委派的汇总 token 用量；未上报或无效的计数为 null。 */
export interface CursorCliUsage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
}

interface CursorCliReply {
  ok: true
  text: string
  usage: CursorCliUsage
  truncated: boolean
  sessionId?: string
}

/** 执行器内部结果；只有收到会话事件才认为 CLI 可能已修改续接上下文。 */
export type CursorCliOutcome =
  | { ok: false, text: string, enteredSession: boolean, pendingExit?: Promise<void> }
  | CursorCliReply

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function parseTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
  // CLI 的 -0 仍表示已知零，DSH 的无损 JSON 工具结果只接受 0。
  return value === 0 ? 0 : value
}

function parseTerminalResult(frame: Record<string, unknown>, key: string): CursorCliReply | undefined {
  if (frame['subtype'] !== 'success' || frame['is_error'] !== false || typeof frame['result'] !== 'string') {
    return undefined
  }
  const usage = recordOf(frame['usage'])
  const reply = redactCursorKey(frame['result'], key)
  const truncated = reply.length > REPLY_LIMIT
  return {
    ok: true,
    text: reply.slice(0, REPLY_LIMIT).toWellFormed(),
    truncated,
    usage: {
      inputTokens: parseTokenCount(usage?.['inputTokens']),
      outputTokens: parseTokenCount(usage?.['outputTokens']),
      cacheReadTokens: parseTokenCount(usage?.['cacheReadTokens']),
      cacheWriteTokens: parseTokenCount(usage?.['cacheWriteTokens']),
    },
    ...(typeof frame['session_id'] === 'string' ? { sessionId: frame['session_id'] } : {}),
  }
}

function cliEnvironment(apiKey: string): NodeJS.ProcessEnv {
  // 请求逐轮用量帧，计入没有正文或工具输出、但上报了编号的调用。
  const env: NodeJS.ProcessEnv = {
    [CURSOR_API_KEY_ENV]: apiKey,
    CURSOR_EMIT_MODEL_CALL_USAGE: '1',
    // 即使使用环境变量 Key，CLI 仍会访问所选的凭据后端；不要读取或更新本地登录。
    AGENT_CLI_CREDENTIAL_STORE: 'memory',
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && CHILD_ENV_KEYS.has(name.toUpperCase())) {
      env[name] = value
    }
  }
  if (process.versions.electron !== undefined) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}

function assistantText(frame: Record<string, unknown>): string {
  const blocks = recordOf(frame['message'])?.['content']
  if (!Array.isArray(blocks)) return ''
  let text = ''
  for (const value of blocks) {
    const block = recordOf(value)
    if (block?.['type'] === 'text' && typeof block['text'] === 'string') {
      text += block['text']
    }
  }
  return text
}

function isModelCallUsage(frame: Record<string, unknown>): boolean {
  return frame['type'] === 'usage' && frame['subtype'] === 'model_call'
}

function isToolCallStart(frame: Record<string, unknown>): boolean {
  return frame['type'] === 'tool_call' && frame['subtype'] === 'started'
}

/** 当前 CLI 在这些事件前同步发出缓冲正文，中间不会插入其他帧。 */
function followsBufferedText(frame: Record<string, unknown>): boolean {
  return frame['type'] === 'retry'
    || (frame['type'] === 'interaction_query' && frame['subtype'] === 'request')
    || isToolCallStart(frame)
    || isModelCallUsage(frame)
}

interface AssistantSegment {
  hash: Hash
  length: number
  modelCallId: string | undefined
  recentFrames?: Set<string>
}

function matchesAssistantPrefix(segment: AssistantSegment, text: string): boolean {
  return text.length >= segment.length && segment.hash.copy().digest().equals(
    createHash('sha256').update(text.slice(0, segment.length), 'utf16le').digest(),
  )
}

function isAssistantReplay(recent: Set<string>, timestamp: number, text: string): boolean {
  const fingerprint = `${timestamp}:${createHash('sha256').update(text, 'utf16le').digest('base64url')}`
  if (recent.has(fingerprint)) return true
  recent.add(fingerprint)
  if (recent.size > RECENT_ASSISTANT_FRAMES) {
    const oldest = recent.values().next()
    if (!oldest.done) recent.delete(oldest.value)
  }
  return false
}

/** 委派进度按新增正文计数。跨帧保留正文摘要和长度。 */
function countAssistantChars(): (frame: Record<string, unknown>) => number {
  let active: AssistantSegment | undefined
  // 执行器已校验轮次数，按编号保留摘要以识别跨工具事件重发的快照。
  const segmentsByCall = new Map<string, AssistantSegment>()
  let candidate: { hash: Hash; length: number; chars: number } | undefined

  return (frame) => {
    const boundary = followsBufferedText(frame)
    let chars = 0
    if (candidate !== undefined && active !== undefined) {
      if (!boundary) {
        active.hash = candidate.hash
        active.length += candidate.length
        chars = candidate.chars
      }
      candidate = undefined
    }
    if (boundary) active = undefined
    if (frame['type'] !== 'assistant') return chars
    const text = assistantText(frame)
    if (text === '') return chars

    const reportedId = frame['model_call_id']
    const modelCallId = typeof reportedId === 'string' && reportedId.trim() !== '' ? reportedId : undefined
    const timestamp = frame['timestamp_ms']
    const numbered = modelCallId === undefined ? undefined : segmentsByCall.get(modelCallId)
    const sameSegment = active !== undefined
      && (modelCallId === undefined || active.modelCallId === undefined || active.modelCallId === modelCallId)
    const previous = sameSegment ? active : numbered
    const segment: AssistantSegment = previous ?? { hash: createHash('sha256'), length: 0, modelCallId }
    let addedText = text
    if (modelCallId !== undefined || typeof timestamp !== 'number') {
      if (modelCallId !== undefined && typeof timestamp === 'number') {
        const recent = numbered?.recentFrames ?? new Set<string>()
        if (isAssistantReplay(recent, timestamp, text)) return chars
        segment.recentFrames = recent
      }
      // 有编号的帧可携带首次正文，也可能补发已计数分片的整段快照。
      if (segment.length > 0) {
        if (matchesAssistantPrefix(segment, text)) addedText = text.slice(segment.length)
        else if (typeof timestamp !== 'number') addedText = ''
      }
      if (modelCallId !== undefined) {
        segment.modelCallId = modelCallId
        segmentsByCall.set(modelCallId, segment)
      }
    }
    active = segment

    let added = 0
    for (const _ of addedText) added += 1
    if (modelCallId === undefined && typeof timestamp === 'number'
      && text.length === segment.length && matchesAssistantPrefix(segment, text)) {
      // 无编号的同形增量等下一帧确认，边界事件之前的缓冲重发只计一次。
      candidate = { hash: segment.hash.copy().update(text, 'utf16le'), length: text.length, chars: added }
      return chars
    }
    // 按 JS 字符串的编码单元累加，使分块边界不影响摘要。
    segment.hash.update(addedText, 'utf16le')
    segment.length += addedText.length
    return chars + added
  }
}

function killWindowsTree(pid: number, systemRoot: string): Promise<boolean> {
  return new Promise((resolve) => {
    const killer = spawnChild(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      env: { SystemRoot: systemRoot },
      shell: false,
      stdio: 'ignore',
      windowsHide: true,
      timeout: TASKKILL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    // spawn 的超时只发送信号；辅助进程迟迟不退出时也要继续处理 CLI 的退出结果。
    const timer = setTimeout(() => {
      killer.unref()
      resolve(false)
    }, TASKKILL_TIMEOUT_MS)
    const finish = (killed: boolean): void => {
      clearTimeout(timer)
      resolve(killed)
    }
    killer.on('error', () => { finish(false) })
    killer.once('close', code => { finish(code === 0) })
  })
}

/** 尽量一并终止 CLI 启动的命令；未被系统纳入进程树的独立进程不受此控制。 */
async function terminateCli(child: CursorCliChild): Promise<void> {
  const hasExited = (): boolean => typeof child.exitCode === 'number' || typeof child.signalCode === 'string'
  // POSIX 进程组的组长退出后，成员仍可能持有 stdout；Windows 的 taskkill 则需要原进程仍在。
  if (hasExited() && process.platform === 'win32') return
  const pid = child.pid
  if (pid !== undefined && pid > 1 && pid !== process.pid && Number.isSafeInteger(pid)) {
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, 'SIGKILL')
        return
      }
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
      if (systemRoot !== undefined && isAbsolute(systemRoot)) {
        const killed = await killWindowsTree(pid, systemRoot)
        if (killed) return
      }
    } catch {
      // 进程组已经结束或无法访问时，仍尝试关闭直接启动的 CLI。
    }
  }
  if (!hasExited()) {
    child.kill('SIGKILL')
  }
}

/** 等待退出；终止过了等待期限时，失败结果另带随后确认退出的 Promise。 */
export async function runCursorCli(input: CursorCliRequest, spawn: SpawnCursorCli = spawnChild): Promise<CursorCliOutcome> {
  if (input.signal.aborted) return { ok: false, text: 'Cursor 委派已取消。', enteredSession: false }
  const args = [input.entry, '-p', '--output-format', 'stream-json', '--stream-partial-output']
  if (input.permission === 'full') {
    args.push('--force')
  }
  if (input.model !== undefined) {
    args.push('--model', input.model)
  }
  if (input.resumeId !== undefined) {
    args.push('--resume', input.resumeId)
  }
  // 固定子命令也保护形如 login / logout 的用户指令，令其只作为 prompt 解析。
  args.push('agent', '--', redactCursorKey(input.prompt, input.apiKey))

  let child: CursorCliChild
  try {
    child = spawn(process.execPath, args, {
      cwd: input.cwd,
      env: cliEnvironment(input.apiKey),
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
  } catch {
    return { ok: false, text: '无法启动 Cursor CLI。', enteredSession: false }
  }
  return new Promise<CursorCliOutcome>((resolve) => {
    const exit = Promise.withResolvers<void>()
    const countChars = countAssistantChars()
    let pending = ''
    let reply: CursorCliReply | undefined
    let stopped: string | undefined
    let terminating: Promise<void> | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    let closed = false
    let settled = false
    let enteredSession = false
    let receivedResult = false
    const modelCallIds = new Set<string>()
    let hasUnnumberedOutput = false

    function finish(result: CursorCliOutcome): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(stopTimer)
      input.signal.removeEventListener('abort', abort)
      resolve(result)
    }

    function stop(text: string, terminate = true): void {
      if (stopped !== undefined || settled) return
      stopped = text
      pending = ''
      reply = undefined
      if (closed) return
      clearTimeout(timer)
      child.stdout.destroy()
      stopTimer = setTimeout(() => {
        child.unref?.()
        finish({ ok: false, text: `${text} 未确认 Cursor CLI 已退出。`, enteredSession, pendingExit: exit.promise })
      }, DELEGATION_STOP_GRACE_MS)
      if (terminate) {
        terminating = terminateCli(child).catch(() => {
          // 等待 close，或由终止期限返回固定错误；不转发操作系统错误。
        })
      }
    }

    function receive(line: string): void {
      if (line.length > MAX_FRAME_LENGTH) {
        stop('Cursor CLI 输出超过单帧限制。')
        return
      }
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        // 部分版本会在 JSON 前写提示。只有终止结果帧能让委派成功。
        return
      }
      const frame = recordOf(value)
      if (frame === undefined || (receivedResult && reply === undefined)) return
      const type = frame['type']
      const isModelUsage = isModelCallUsage(frame)
      const isToolStart = isToolCallStart(frame)
      if (type === 'assistant' || type === 'thinking' || isModelUsage || isToolStart) {
        enteredSession = true
        const modelCallId = frame['model_call_id']
        if (typeof modelCallId === 'string' && modelCallId.trim() !== '') {
          const isNewRound = !modelCallIds.has(modelCallId)
          modelCallIds.add(modelCallId)
          if (modelCallIds.size > MAX_MODEL_ROUNDS) {
            stop('Cursor 委派达到模型轮次上限。')
            return
          }
          if (receivedResult && isNewRound) {
            stop(UNVERIFIED_MODEL_ROUNDS)
            return
          }
        } else if (type === 'thinking' || isModelUsage || receivedResult) {
          // 无编号思考没有可核对的轮次边界，末尾用量不能证明之前只发生了一轮。
          stop(UNVERIFIED_MODEL_ROUNDS)
          return
        } else {
          hasUnnumberedOutput = true
        }
      }
      if (isToolStart) {
        input.progress.toolCalls += 1
        if (input.progress.toolCalls >= MAX_TOOL_CALLS) {
          stop('Cursor 委派达到工具调用上限。')
          return
        }
      }
      // 成功帧先保留为候选结果，退出前仍检查轮次和工具上限；正文进度不再更新。
      if (receivedResult) return
      input.progress.chars += countChars(frame)
      if (type === 'result') {
        receivedResult = true
        reply = parseTerminalResult(frame, input.apiKey)
        enteredSession ||= reply !== undefined
        // 无编号分片无法归属；后到的编号或用量不能证明此前没有遗漏轮次。
        if (reply !== undefined && (modelCallIds.size === 0 || hasUnnumberedOutput)) {
          stop(UNVERIFIED_MODEL_ROUNDS)
        }
      } else if ((type === 'system' && frame['subtype'] === 'init') || type === 'user') {
        enteredSession = true
      }
    }

    const abort = (): void => { stop('Cursor 委派已取消。') }
    const timer = setTimeout(() => stop('Cursor 委派超时。'), DELEGATION_TIMEOUT_MS)
    child.stdout.on('error', () => stop('读取 Cursor CLI 输出失败。'))
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopped !== undefined) return
      const lines = (pending + chunk).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        receive(line)
        if (stopped !== undefined) return
      }
      if (pending.length > MAX_FRAME_LENGTH) {
        stop('Cursor CLI 输出超过单帧限制。')
      }
    })
    const onError = (): void => {
      stop('无法启动或终止 Cursor CLI。', child.pid !== undefined)
    }
    child.on('error', onError)
    child.once('close', (code) => {
      closed = true
      child.off('error', onError)
      if (stopped === undefined && pending !== '') {
        receive(pending)
      }
      const result: CursorCliOutcome = code === 0 && reply !== undefined && stopped === undefined
        ? reply
        : { ok: false, text: stopped ?? 'Cursor CLI 未能完成委派。', enteredSession }
      const confirmExit = (): void => {
        exit.resolve()
        finish(result)
      }
      if (terminating === undefined) {
        confirmExit()
      } else {
        void terminating.then(confirmExit)
      }
    })
    input.signal.addEventListener('abort', abort, { once: true })
    if (input.signal.aborted) {
      abort()
    }
  })
}
