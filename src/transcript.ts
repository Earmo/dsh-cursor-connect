/**
 * 把 OpenAI 消息收成重建 prompt 或增量 prompt。
 *
 * 不使用 SDK 的 systemPrompt。重建时系统提示词写进第一条用户消息。
 * 超出预算时从最旧的非图片承载回合开始丢，系统和最后一条非承载回合留到后面再裁。
 * 工具回合只裁正文，编号和失败标记留在头上。
 * 更早的图片不进模型，转写里用占位说明代替。占位句与 pi-cursor-sdk 相同
 * （MIT，https://github.com/fitchmultz/pi-cursor-sdk）。
 *
 * @module dsh-cursor-connect/transcript
 */

import { DEFAULT_CONTEXT_TOKENS } from './catalog.ts'
import type { CursorPromptImage } from './chat-runtime.ts'

const TRIM_MARK = '[earlier context trimmed]'
const SHORTENED_TOOL_MARK = '\n[earlier tool output shortened]\n'
// 旧工具输出只是重建时的一部分。保留空间给用户任务、最新结果和 SDK 自身的工具发现。
const HISTORICAL_TOOL_TOKENS = 64_000
const MIN_EXCERPT_CHARS = 2048

/** 更早的图片不发给模型时，转写里留下的说明。 */
export const IMAGE_OMITTED_FROM_TRANSCRIPT = '[image omitted from transcript]'

export interface TranscriptMessage {
  role?: unknown
  content?: unknown
  name?: unknown
  tool_call_id?: unknown
  tool_calls?: unknown
  /** 工具执行失败时为 true。缺省表示成功，包括成功但正文为空。 */
  is_error?: boolean
  /** 适配器在回环请求里标记带调用编号的合成图片消息。 */
  dsh_tool_image_carrier?: boolean
}

interface Turn {
  role: 'user' | 'assistant' | 'tool' | 'summary'
  text: string
  toolResult?: TranscriptMessage
  /** 合成的工具图片消息。它不是用户回合，裁剪时不能把它前面的工具结果挤掉。 */
  isImageCarrier?: boolean
}

/** 粗略按 4 个字符一个 token，只用于裁剪，不作为计量。 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function isBase64Payload(payload: string): boolean {
  if (payload.length === 0 || payload.length % 4 !== 0) return false
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return false
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const body = payload.slice(0, payload.length - padding)
  return body.length > 0 && !body.includes('=')
}

interface DataUrlImage {
  data: string
  mimeType: string
}

/** 从 data URL 取出图片正文。不是合法 base64 data URL 时返回 undefined。 */
export function dataUrlImage(url: string): DataUrlImage | undefined {
  const data = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\r\n]+)$/i.exec(url.trim())
  if (data === null) return undefined
  const mimeType = data[1]?.toLowerCase()
  const payload = data[2]?.replace(/\s/g, '')
  if (mimeType === undefined || payload === undefined || !isBase64Payload(payload)) return undefined
  return { data: payload, mimeType }
}

function imageFromUrl(url: string): CursorPromptImage | undefined {
  const image = dataUrlImage(url)
  if (image !== undefined) return image
  if (/^https?:\/\//i.test(url.trim())) return { url: url.trim() }
  return undefined
}

function imageOf(part: unknown): CursorPromptImage | undefined {
  if (typeof part !== 'object' || part === null) return undefined
  const record = part as Record<string, unknown>
  if (record['type'] !== 'image_url') return undefined
  const source = record['image_url']
  const url = typeof source === 'string'
    ? source
    : typeof source === 'object' && source !== null && 'url' in source && typeof source['url'] === 'string'
      ? source['url']
      : undefined
  if (url === undefined) return undefined
  return imageFromUrl(url)
}

function isImageUrlPart(part: unknown): boolean {
  return typeof part === 'object' && part !== null && 'type' in part && part.type === 'image_url'
}

export interface LatestUserImages {
  images: CursorPromptImage[]
  /** 最新用户消息里至少有一段 image_url 读不出来。有一段失败就整单拒绝，不把其余图当成成功。 */
  invalid: boolean
}

/** pi-ai 把工具结果里的图片抽到这条尾部用户消息。它不是新的用户回合。 */
export const TOOL_RESULT_IMAGE_NOTE = 'Attached image(s) from tool result:'
const TOOL_IMAGE_TAG = /^tool image (\S+)$/

type ToolImageCarrier = TranscriptMessage & { content: readonly unknown[] }

function isToolImageCarrier(message: TranscriptMessage, previous?: TranscriptMessage): message is ToolImageCarrier {
  if (message.role !== 'user' || previous?.role !== 'tool' || !Array.isArray(message.content)) return false
  let sawNote = false
  let sawTag = false
  let sawImage = false
  for (const part of message.content) {
    if (typeof part !== 'object' || part === null || !('type' in part)) return false
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string') {
      if (part.text === TOOL_RESULT_IMAGE_NOTE) {
        sawNote = true
        continue
      }
      if (TOOL_IMAGE_TAG.test(part.text)) {
        sawTag = true
        continue
      }
    }
    if (part.type === 'image_url') {
      sawImage = true
      continue
    }
    return false
  }
  if (!sawImage) return false
  // 文字可以由用户自己写下，只有适配器明确标记时才按调用编号解释。
  return sawTag ? message.dsh_tool_image_carrier === true : sawNote
}

function trailingToolImageCarrier(messages: readonly TranscriptMessage[]): ToolImageCarrier | undefined {
  const message = messages.at(-1)
  return message !== undefined && isToolImageCarrier(message, messages.at(-2)) ? message : undefined
}

function imagesOf(message: TranscriptMessage): CursorPromptImage[] {
  if (!Array.isArray(message.content)) return []
  const images: CursorPromptImage[] = []
  for (const part of message.content) {
    const image = imageOf(part)
    if (image?.data !== undefined && image.mimeType !== undefined) {
      images.push({ data: image.data, mimeType: image.mimeType })
    }
  }
  return images
}

function taggedToolImages(parts: readonly unknown[]): Array<{ id: string, image: DataUrlImage }> {
  const images: Array<{ id: string, image: DataUrlImage }> = []
  for (let index = 1; index < parts.length; index += 1) {
    const tag = parts[index - 1]
    if (typeof tag !== 'object' || tag === null || !('type' in tag) || tag.type !== 'text') continue
    if (!('text' in tag) || typeof tag.text !== 'string') continue
    const id = TOOL_IMAGE_TAG.exec(tag.text)?.[1]
    if (id === undefined) continue
    const image = imageOf(parts[index])
    if (image?.data === undefined || image.mimeType === undefined) continue
    images.push({ id, image: { data: image.data, mimeType: image.mimeType } })
  }
  return images
}

/**
 * 这一轮要续上的工具结果。
 * 尾部如果是 pi-ai 合成的工具图片消息，先跳过它，再取紧挨着的工具结果。
 */
export function continuationToolMessages(messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  const end = trailingToolImageCarrier(messages) === undefined ? messages.length : messages.length - 1
  const trailing: TranscriptMessage[] = []
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'tool') break
    trailing.push(message)
  }
  trailing.reverse()
  return trailing
}

/** 原运行只读取紧跟本批工具结果的载体，有调用编号的图才能交回对应调用。 */
export function continuationToolImagesByCall(
  messages: readonly TranscriptMessage[],
): ReadonlyMap<string, readonly DataUrlImage[]> {
  const images = new Map<string, DataUrlImage[]>()
  const carrier = trailingToolImageCarrier(messages)
  if (carrier?.dsh_tool_image_carrier !== true) return images
  for (const { id, image } of taggedToolImages(carrier.content)) {
    const group = images.get(id)
    if (group === undefined) {
      images.set(id, [image])
    } else {
      group.push(image)
    }
  }
  return images
}

/**
 * 只带上当前批次中仍留在重建文本里的工具图片。
 * 原始消息用于判断图片载体属于哪一批，图片和正文按具体结果消息匹配。
 */
export function continuationToolImages(
  messages: readonly TranscriptMessage[],
  keptToolResults: ReadonlySet<TranscriptMessage>,
): CursorPromptImage[] {
  const batch = continuationToolMessages(messages)
  const kept = batch.filter(message => keptToolResults.has(message))
  if (kept.length === 0) return []
  const own = toolResultImages(kept)
  const carrier = trailingToolImageCarrier(messages)
  if (carrier === undefined) return own
  if (carrier.dsh_tool_image_carrier !== true) {
    return kept.length === batch.length ? [...own, ...imagesOf(carrier)] : own
  }
  const keptIds = new Set(kept.map(message => message.tool_call_id))
  // 标签只有调用编号，同编号存在被排除的结果时，无法确认图属于哪一份。
  const droppedIds = new Set(batch.filter(message => !keptToolResults.has(message)).map(message => message.tool_call_id))
  const tagged = taggedToolImages(carrier.content)
    .filter(({ id }) => keptIds.has(id) && !droppedIds.has(id))
    .map(({ image }) => image)
  return [...own, ...tagged]
}

/**
 * 工具结果里能交给本地 SDK 的图片。
 * 只收带 data 的 data URL。读不出的图和 HTTP 图留在文本重建之外，不让整轮重建失败。
 */
export function toolResultImages(messages: readonly TranscriptMessage[]): CursorPromptImage[] {
  const images: CursorPromptImage[] = []
  for (const message of messages) {
    if (message === undefined || message.role !== 'tool') continue
    images.push(...imagesOf(message))
  }
  return images
}

/** 只取最新一条用户消息里的图。格式错误和「没有图片」分开，避免当成纯文本成功。 */
export function latestUserImages(messages: readonly TranscriptMessage[]): LatestUserImages {
  const index = latestRealUserIndex(messages)
  if (index === -1) return { images: [], invalid: false }
  const message = messages[index]
  if (message !== undefined) {
    if (!Array.isArray(message.content)) return { images: [], invalid: false }
    const images: CursorPromptImage[] = []
    let invalid = false
    for (const part of message.content) {
      if (!isImageUrlPart(part)) continue
      const image = imageOf(part)
      if (image === undefined) invalid = true
      else images.push(image)
    }
    return { images, invalid }
  }
  return { images: [], invalid: false }
}

function textOf(content: unknown, images: 'omit' | 'mark'): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (typeof part !== 'object' || part === null) continue
    if (isImageUrlPart(part)) {
      if (images === 'mark') {
        parts.push(IMAGE_OMITTED_FROM_TRANSCRIPT)
      }
      continue
    }
    if (!('text' in part) || typeof part.text !== 'string') continue
    parts.push(part.text)
  }
  return parts.join('')
}

/** 消息里的可见文字。图片正文不计入，避免把 base64 当成文本比较。 */
export function messageText(message: TranscriptMessage): string {
  return textOf(message.content, 'omit')
}

/** 分支或压缩摘要。出现在新增部分时必须整段重建。 */
export function isContextSummary(message: TranscriptMessage): boolean {
  const role = typeof message.role === 'string' ? message.role : ''
  return role === 'branchSummary'
    || role === 'compactionSummary'
    || role === 'branch_summary'
    || role === 'compaction_summary'
}

/** pi-ai 合成的工具图片消息，不是用户新说的一句话。 */
export function isToolResultImageMessage(message: TranscriptMessage, previous?: TranscriptMessage): boolean {
  return isToolImageCarrier(message, previous)
}

function latestRealUserIndex(messages: readonly TranscriptMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user') continue
    if (isToolImageCarrier(message, messages[index - 1])) continue
    return index
  }
  return -1
}

/**
 * 用户消息写在工具结果后面。
 * 这时不能只结算挂起调用，否则新的用户消息不会进入 Cursor。
 */
export function userFollowsToolResult(messages: readonly TranscriptMessage[]): boolean {
  let toolAt = -1
  let userAt = -1
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role === 'tool') {
      toolAt = index
    }
    if (message.role === 'user' && !isToolImageCarrier(message, messages[index - 1])) {
      userAt = index
    }
  }
  return toolAt !== -1 && userAt > toolAt
}

/** 增量发送只带最新一条用户消息，不重复系统提示词和更早的历史。 */
export function incrementalTranscript(messages: readonly TranscriptMessage[]): string {
  const index = latestRealUserIndex(messages)
  if (index === -1) return ''
  const message = messages[index]
  if (message === undefined) return ''
  const text = textOf(message.content, 'omit')
  if (text === '') return ''
  return `[User]\n${text}`
}

function toolCallLines(value: unknown): string {
  if (!Array.isArray(value)) return ''
  const lines: string[] = []
  for (const call of value) {
    if (typeof call !== 'object' || call === null) continue
    const id = 'id' in call && typeof call.id === 'string' ? call.id : ''
    let name = ''
    let args = ''
    if ('function' in call && typeof call.function === 'object' && call.function !== null) {
      if ('name' in call.function && typeof call.function.name === 'string') name = call.function.name
      if ('arguments' in call.function && typeof call.function.arguments === 'string') args = call.function.arguments
    }
    const line = `${name} ${id}`.trim()
    if (line === '' && args === '') continue
    lines.push(args === '' ? line : `${line}\n${args}`)
  }
  return lines.join('\n')
}

function turnOf(
  message: TranscriptMessage,
  previous: TranscriptMessage | undefined,
  images: 'omit' | 'mark',
): Turn | undefined {
  const role = typeof message.role === 'string' ? message.role : ''
  if (isContextSummary(message)) {
    const text = textOf(message.content, 'mark')
    if (text === '') return undefined
    return { role: 'summary', text }
  }
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') return undefined
  const text = textOf(message.content, images)
  const calls = role === 'assistant' ? toolCallLines(message.tool_calls) : ''
  const body = [text, calls].filter(part => part !== '').join('\n')
  if (role === 'tool') {
    const name = typeof message.name === 'string' && message.name !== '' ? message.name : 'tool'
    const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : ''
    const label = `${name} ${id}`.trim()
    const failed = message.is_error === true ? 'failed' : ''
    const heading = [label, failed].filter(part => part !== '').join(' ')
    if (heading === '' && body === '') return undefined
    const shown = body === '' ? '(empty)' : body
    const turn: Turn = { role, text: heading === '' ? shown : `${heading}\n${shown}` }
    if (id !== '') turn.toolResult = message
    return turn
  }
  if (body === '') return undefined
  const turn: Turn = { role, text: body }
  if (role === 'user' && isToolImageCarrier(message, previous)) turn.isImageCarrier = true
  return turn
}

/** 系统和 developer 提示词按出现顺序拼成一段。指纹和重建文本共用这段，避免两边各写一套。 */
export function systemPromptText(messages: readonly TranscriptMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    const role = typeof message.role === 'string' ? message.role : ''
    if (role !== 'system' && role !== 'developer') continue
    const text = textOf(message.content, 'omit')
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

function label(role: Turn['role']): string {
  if (role === 'user') return 'User'
  if (role === 'assistant') return 'Assistant'
  if (role === 'summary') return 'Summary'
  return 'Tool'
}

/** 系统提示词只出现在第一条用户消息里。 */
function inlineSystem(system: string, turns: readonly Turn[]): Turn[] {
  const copy = turns.map(turn => ({ ...turn }))
  if (system === '') return copy
  const block = `<system>\n${system}\n</system>`
  const index = copy.findIndex(turn => turn.role === 'user')
  if (index === -1) {
    copy.unshift({ role: 'user', text: block })
    return copy
  }
  const user = copy[index]
  if (user === undefined) return copy
  copy[index] = { role: 'user', text: user.text === '' ? block : `${block}\n\n${user.text}` }
  return copy
}

function formatTurns(turns: readonly Turn[]): string {
  return turns.map(turn => `[${label(turn.role)}]\n${turn.text}`).join('\n\n')
}

function render(system: string, turns: readonly Turn[], trimmed: boolean, budget: number): string {
  const body = formatTurns(inlineSystem(system, turns))
  if (!trimmed) return body
  const marked = `${TRIM_MARK}\n\n${body}`
  return estimateTokens(marked) <= budget ? marked : body
}

function dropOldest(text: string): string {
  if (text.length <= 1) return ''
  const amount = Math.min(text.length, Math.max(1, Math.floor(text.length / 4)))
  return text.slice(amount)
}

/** 只缩短过大的旧日志，保留开头、结尾、工具编号及失败状态。按消息对象区分同编号的多条结果。 */
function shortenToolHistory(turns: readonly Turn[], messages: readonly TranscriptMessage[], budget: number): void {
  const current = new Set(continuationToolMessages(messages))
  const older = turns.filter(turn => turn.toolResult !== undefined && !current.has(turn.toolResult))
  const allowance = Math.min(HISTORICAL_TOOL_TOKENS, Math.floor(budget / 3)) * 4
  let excess = older.reduce((size, turn) => size + turn.text.length, 0) - allowance
  for (const turn of older) {
    if (excess <= 0) break
    const split = turn.text.indexOf('\n') + 1
    const body = turn.text.slice(split)
    const keep = Math.max(MIN_EXCERPT_CHARS, body.length - excess - SHORTENED_TOOL_MARK.length)
    const saved = body.length - keep - SHORTENED_TOOL_MARK.length
    if (saved <= 0) continue
    const head = Math.floor(keep / 2)
    turn.text = turn.text.slice(0, split + head) + SHORTENED_TOOL_MARK + body.slice(head - keep)
    excess -= saved
  }
}

export interface RebuildTranscript {
  prompt: string
  /** 裁剪后仍留在重建文本里的工具结果原对象，同一编号的不同消息不互换。 */
  keptToolResults: readonly TranscriptMessage[]
}

/**
 * 重建一轮要发给本地 agent 的整段 prompt，并给出留下的工具结果。
 *
 * @param messages - OpenAI 形状的消息，按对话顺序。
 * @param budgetTokens - 重建文本的 token 上限。非正数按 1 处理。
 * @param reminders - 已核实来源并从消息尾部分离的宿主通知，随本批工具结果一起保留。
 */
export function rebuildTranscript(
  messages: readonly TranscriptMessage[],
  budgetTokens = DEFAULT_CONTEXT_TOKENS,
  reminders: readonly string[] = [],
): RebuildTranscript {
  const budget = Number.isFinite(budgetTokens) && budgetTokens > 0 ? Math.floor(budgetTokens) : 1
  let system = systemPromptText(messages)
  const latestUser = latestRealUserIndex(messages)
  let turns = messages.flatMap((message, index) => {
    const turn = turnOf(message, messages[index - 1], index === latestUser ? 'omit' : 'mark')
    return turn === undefined ? [] : [turn]
  })
  if (reminders.length > 0) {
    // 通知不独占最后一轮，避免长结果被整条丢弃，或最新用户图被当成历史图片。
    const last = turns[lastContentIndex(turns)]
    const note = reminders.join('\n\n')
    if (last?.role === 'tool') {
      last.text += `\n\n[DSH context]\n${note}`
    } else {
      turns.push({ role: 'user', text: note })
    }
  }
  shortenToolHistory(turns, messages, budget)
  let trimmed = false
  const fits = (): boolean => estimateTokens(render(system, turns, trimmed, budget)) <= budget

  while (!fits()) {
    const contentIndexes = turns.flatMap((turn, index) => turn.isImageCarrier === true ? [] : [index])
    const oldest = contentIndexes[0]
    if (contentIndexes.length <= 1 || oldest === undefined) break
    turns = turns.filter((_, index) => index !== oldest)
    trimmed = true
  }
  while (!fits() && system.length > 0) {
    system = dropOldest(system)
    trimmed = true
  }
  while (!fits()) {
    const contentIndex = lastContentIndex(turns)
    const target = contentIndex === -1 ? turns.length - 1 : contentIndex
    const current = turns[target]
    if (current === undefined) break
    const next = shrinkTurn(current)
    if (next === undefined) break
    turns = turns.map((turn, index) => index === target ? next : turn)
    trimmed = true
  }
  const keptToolResults = turns.flatMap(turn => turn.toolResult === undefined ? [] : [turn.toolResult])
  return { prompt: render(system, turns, trimmed, budget), keptToolResults }
}

function lastContentIndex(turns: readonly Turn[]): number {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]?.isImageCarrier !== true) return index
  }
  return -1
}

/** 工具回合只缩短正文。名字、编号和失败标记留在第一行。 */
function shrinkTurn(turn: Turn): Turn | undefined {
  if (turn.role === 'tool') {
    const splitAt = turn.text.indexOf('\n')
    if (splitAt === -1) return undefined
    const header = turn.text.slice(0, splitAt)
    const body = turn.text.slice(splitAt + 1)
    if (body.length <= 1) return undefined
    const nextBody = dropOldest(body)
    return { ...turn, text: nextBody === '' ? header : `${header}\n${nextBody}` }
  }
  if (turn.text.length <= 1) return undefined
  return { ...turn, text: dropOldest(turn.text) }
}
