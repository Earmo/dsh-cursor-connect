/**
 * 识别 billion-context text-only 模式的消息前置标注。
 * 只用于比较与编号同步，不改写原始提示词、不忽略历史编号变化或压缩摘要。
 */
import { messageText, type TranscriptMessage } from './transcript.ts'

interface ContextAnnotation {
  readonly ref: string
  readonly text: string
}

// 固定字段顺序、可选时间和一个 LF；不匹配任意 XML 或正文中间的同形文本。
const PREFIX = /^<(acp) tokens="(?:\d+|\d+(?:\.\d)?K)" type="text"(?: time="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}")?>(m\d{5,})<\/\1>\n/

function annotationOf(text: string): ContextAnnotation | undefined {
  const match = PREFIX.exec(text)
  const ref = match?.[2]
  if (match === null || ref === undefined) return undefined
  return { ref, text: text.slice(match[0].length) }
}

function textParts(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.flatMap(part => {
    if (typeof part === 'string') return [part]
    if (typeof part !== 'object' || part === null || !('text' in part) || typeof part.text !== 'string') return []
    if ('type' in part && part.type === 'image_url') return []
    return [part.text]
  })
}

/** 先比原文，再允许回显多出一层已知标注；正文的空白与原本存在的标签保持原样。 */
export function assistantEchoMatches(
  messages: readonly TranscriptMessage[],
  expected: string,
  allowEmptyWhitespace = false,
): boolean {
  const matches = (text: string): boolean => text === expected
    || (allowEmptyWhitespace && text.trim() === '' && expected.trim() === '')
  if (matches(messages.map(messageText).join(''))) return true
  const text = messages.flatMap(message => textParts(message.content))
    .map(part => annotationOf(part)?.text ?? part).join('')
  return matches(text)
}

/** 只同步核对原文后确认新增的外层标注，不把助手原本写出的同形文本当成编号。 */
export function assistantReferenceNote(messages: readonly TranscriptMessage[], expected: string): string {
  const assistants = messages.filter(message => message.role === 'assistant')
  if (assistants.map(messageText).join('') === expected || !assistantEchoMatches(assistants, expected, true)) return ''
  const refs: string[] = []
  let blockIndex = 0
  for (const message of assistants) {
    for (const text of textParts(message.content)) {
      blockIndex += 1
      const annotation = annotationOf(text)
      if (annotation !== undefined) refs.push(`Preceding assistant text block ${blockIndex}: ${annotation.ref}`)
    }
  }
  if (refs.length === 0) return ''
  return [
    '[DSH message references]',
    ...refs,
    'Use acp_status before compressing to obtain current ranges; do not infer missing IDs.',
    '[/DSH message references]',
  ].join('\n')
}
