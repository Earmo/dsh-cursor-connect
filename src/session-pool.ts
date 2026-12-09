/**
 * 决定一次对话是增量发送还是整段重建。
 *
 * 指纹规则参考 pi-cursor-sdk 的上下文指纹（MIT，https://github.com/fitchmultz/pi-cursor-sdk）：
 * 系统提示词哈希加逐条消息哈希；只在末尾多了一条用户消息时增量发送。
 * 这里修掉它的两处缺陷：工具结果后面又有用户消息时不走增量；
 * 认证失败先整段重建一次，由 shim 执行，不在本文件里重试。
 * 复用和工具续接都要求旧历史从开头逐条匹配；工具续接还要核对助手正文和工具参数。
 *
 * @module dsh-cursor-connect/session-pool
 */

import { createHash } from 'node:crypto'
import { assistantEchoMatches, assistantReferenceNote } from './context-annotations.ts'
import { isContextSummary, isToolResultImageMessage, systemPromptText } from './transcript.ts'
import type { TranscriptMessage } from './transcript.ts'

/** 连续这么多次增量发送之后，下一次强制整段重建。 */
export const MAX_INCREMENTAL_SENDS = 20

/** 没有挂起调用的会话，空闲这么久就释放。 */
export const DEFAULT_IDLE_RELEASE_MS = 5 * 60 * 1000

/** 系统提示词哈希，加上按顺序的每条非系统消息哈希。 */
export interface ContextFingerprint {
  readonly systemHash: string
  /** 含位置。只在末尾追加时，前面的哈希保持不变。 */
  readonly messageHashes: readonly string[]
}

/** 创建 agent 时实际交给 SDK 的模型配置。参数顺序不影响比较。 */
export interface ModelSelectionKeyInput {
  readonly id: string
  readonly params?: readonly { readonly id: string, value: string }[]
  readonly maxMode?: boolean
}

/** 一条已经答完、可以接着复用的会话。 */
export interface StoredTurn {
  readonly fingerprint: ContextFingerprint
  readonly incrementalSends: number
  readonly assistantText: string
  readonly modelId: string
  readonly apiKey: string
  /** 创建这条会话时的模型参数。变了就不能复用原来的 agent。 */
  readonly selectionKey: string
}

/** 把模型 id、参数和 Max 收成可比较的键。缺省 Max 与关闭相同。 */
export function modelSelectionKey(selection: ModelSelectionKeyInput): string {
  const params = [...(selection.params ?? [])]
    .map(item => ({ id: item.id, value: item.value }))
    .sort((left, right) => {
      if (left.id < right.id) return -1
      if (left.id > right.id) return 1
      if (left.value < right.value) return -1
      if (left.value > right.value) return 1
      return 0
    })
  return JSON.stringify({
    id: selection.id,
    maxMode: selection.maxMode === true,
    params,
  })
}

/** `reuse` 只发送新增的用户消息；`rebuild` 关掉这条会话并整段重发。 */
export type FollowUp =
  | { readonly kind: 'reuse' }
  | { readonly kind: 'rebuild' }

function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function roleOf(message: TranscriptMessage): string {
  return typeof message.role === 'string' ? message.role : ''
}

function isFingerprinted(message: TranscriptMessage): boolean {
  const role = roleOf(message)
  return role !== '' && role !== 'system' && role !== 'developer'
}

function systemHash(messages: readonly TranscriptMessage[]): string {
  return hashValue(systemPromptText(messages))
}

function messageHash(message: TranscriptMessage, index: number): string {
  return hashValue(JSON.stringify({
    index,
    role: roleOf(message),
    content: message.content ?? null,
    name: message.name ?? null,
    tool_call_id: message.tool_call_id ?? null,
    tool_calls: message.tool_calls ?? null,
    is_error: message.is_error === true,
    dsh_tool_image_carrier: message.dsh_tool_image_carrier === true,
  }))
}

/** 这一轮已经交给 DSH 的工具调用。续答时要和交回的助手消息对上。 */
export interface IssuedToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: string
}

function appendedMessages(
  base: ContextFingerprint | undefined,
  next: ContextFingerprint,
  messages: readonly TranscriptMessage[],
): TranscriptMessage[] | undefined {
  if (base === undefined || next.systemHash !== base.systemHash) return undefined
  if (next.messageHashes.length < base.messageHashes.length) return undefined
  if (!base.messageHashes.every((hash, index) => next.messageHashes[index] === hash)) return undefined
  return messages.filter(isFingerprinted).slice(base.messageHashes.length)
}

/** 只同步已校验续接部分里的助手编号，不重复同步整段历史。 */
export function continuationReferenceNote(
  base: ContextFingerprint | undefined,
  next: ContextFingerprint,
  messages: readonly TranscriptMessage[],
  expectedAssistant: string,
): string {
  return assistantReferenceNote(appendedMessages(base, next, messages) ?? [], expectedAssistant)
}

function callsOf(message: TranscriptMessage): IssuedToolCall[] {
  if (!Array.isArray(message.tool_calls)) return []
  const calls: IssuedToolCall[] = []
  for (const call of message.tool_calls) {
    if (typeof call !== 'object' || call === null) continue
    const id = 'id' in call && typeof call.id === 'string' ? call.id : ''
    let name = ''
    let args = ''
    if ('function' in call && typeof call.function === 'object' && call.function !== null) {
      if ('name' in call.function && typeof call.function.name === 'string') {
        name = call.function.name
      }
      if ('arguments' in call.function && typeof call.function.arguments === 'string') {
        args = call.function.arguments
      }
    }
    if (id === '' && name === '') continue
    calls.push({ id, name, arguments: args })
  }
  return calls
}

/** 受控原因码，不携带正文、工具参数、调用编号或指纹。 */
export type ContinuationMismatch =
  | 'system-changed'
  | 'history-changed'
  | 'assistant-text-changed'
  | 'tool-calls-changed'
  | 'unexpected-messages'

/**
 * 旧上下文后面只允许交回的助手正文、当时发出的工具调用，以及这些调用的结果。
 * 比较忽略已知 ACP 前置标注；非空正文的空白、真实内容和工具参数仍严格校验。
 * 返回 undefined 表示可以续接，否则返回脱敏的拒绝原因。
 */
export function continuationMismatchReason(
  base: ContextFingerprint | undefined,
  next: ContextFingerprint,
  messages: readonly TranscriptMessage[],
  issuedText: string,
  issuedCalls: readonly IssuedToolCall[],
): ContinuationMismatch | undefined {
  if (base !== undefined && base.systemHash !== next.systemHash) return 'system-changed'
  const suffix = appendedMessages(base, next, messages)
  if (suffix === undefined) return 'history-changed'
  let index = 0
  const assistants: TranscriptMessage[] = []
  while (index < suffix.length && suffix[index]?.role === 'assistant') {
    const assistant = suffix[index]
    if (assistant === undefined) break
    assistants.push(assistant)
    index += 1
  }
  // 适配器会省略纯空白正文；ACP 前置标注不属于 Cursor 刚发出的正文。
  if (!assistantEchoMatches(assistants, issuedText, true)) return 'assistant-text-changed'
  const calls = assistants.flatMap(callsOf)
  if (calls.length !== issuedCalls.length) return 'tool-calls-changed'
  for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
    const actual = calls[callIndex]
    const expected = issuedCalls[callIndex]
    if (actual === undefined || expected === undefined) return 'tool-calls-changed'
    if (actual.id !== expected.id || actual.name !== expected.name || actual.arguments !== expected.arguments) {
      return 'tool-calls-changed'
    }
  }
  for (let rest = index; rest < suffix.length; rest += 1) {
    const message = suffix[rest]
    if (message === undefined) return 'unexpected-messages'
    if (message.role === 'tool') continue
    if (message.role === 'user' && isToolResultImageMessage(message, suffix[rest - 1])) continue
    return 'unexpected-messages'
  }
  return undefined
}

/** 系统提示词单独哈希，其余消息按出现顺序逐条哈希。 */
export function fingerprintMessages(messages: readonly TranscriptMessage[]): ContextFingerprint {
  const messageHashes: string[] = []
  for (const message of messages) {
    if (!isFingerprinted(message)) continue
    messageHashes.push(messageHash(message, messageHashes.length))
  }
  return { systemHash: systemHash(messages), messageHashes }
}

function hasToolCalls(message: TranscriptMessage): boolean {
  return Array.isArray(message.tool_calls) && message.tool_calls.length > 0
}

/**
 * 增量只允许「上一条助手回复原文」再加一条真正的用户消息。
 * 助手文本被改过、中间夹了工具结果，或用户消息不只一条，都不是增量。
 */
function isSingleUserAppend(suffix: readonly TranscriptMessage[], expectedAssistant: string): boolean {
  let index = 0
  const first = suffix[0]
  if (first?.role === 'assistant') {
    if (hasToolCalls(first) || !assistantEchoMatches([first], expectedAssistant)) return false
    index = 1
  } else if (expectedAssistant !== '') {
    return false
  }
  if (suffix.length !== index + 1) return false
  const user = suffix[index]
  if (user?.role !== 'user') return false
  return !isToolResultImageMessage(user, suffix[index - 1])
}

/**
 * 这条存放的会话能不能接住这次请求。
 * 模型参数或 Max 不同、历史对不上时返回 undefined，调用方保留这条会话，另开一个 agent。
 * 对得上但不能增量时返回 rebuild，调用方关掉这条会话再用完整对话重建。
 */
export function planFollowUp(
  stored: StoredTurn,
  messages: readonly TranscriptMessage[],
  next: ContextFingerprint,
  modelId: string,
  apiKey: string,
  selectionKey: string,
): FollowUp | undefined {
  if (stored.modelId !== modelId || stored.apiKey !== apiKey || stored.selectionKey !== selectionKey) return undefined
  const suffix = appendedMessages(stored.fingerprint, next, messages)
  if (suffix === undefined) return undefined
  if (suffix.some(isContextSummary)) return { kind: 'rebuild' }
  if (stored.incrementalSends >= MAX_INCREMENTAL_SENDS) return { kind: 'rebuild' }
  if (isSingleUserAppend(suffix, stored.assistantText)) return { kind: 'reuse' }
  return { kind: 'rebuild' }
}
