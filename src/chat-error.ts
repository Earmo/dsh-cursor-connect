/**
 * 把 Cursor 运行失败归为稳定类别，并写成 DSH 分类器认得的提示。
 *
 * 宿主不看 HTTP 体里的 code，只看 pi-ai 拼出来的 `状态码 + message`
 * （`dsh-llm-pi-ai` 的 `classifyPiAiError`）。所以这里的句子是固定的：
 * 401 归认证，`quota exceeded` 归额度，408 加 timeout 归超时，
 * 模型失败用 `model not found`；明确的地区或内容限制用 400，避免被当成服务器故障重试。
 * 所有文案固定，避免原文里的路径或 Key 漏到界面。
 *
 * @module dsh-cursor-connect/chat-error
 */

export type CursorChatFailureKind = 'auth' | 'quota' | 'model' | 'policy' | 'context' | 'timeout' | 'unknown'

export interface CursorChatFailure {
  kind: CursorChatFailureKind
  status: number
  code: string
  /** 给宿主分类器看的句子，不是 SDK 原文。 */
  message: string
  /** Cursor 明确拒绝了凭据，可要求账号重新登录。 */
  credentialRejected?: true
}

const FAILURES = {
  auth: { kind: 'auth', status: 401, code: 'invalid_api_key', message: 'invalid api key' },
  quota: { kind: 'quota', status: 429, code: 'quota_exceeded', message: 'quota exceeded' },
  model: { kind: 'model', status: 404, code: 'model_not_found', message: 'model not found' },
  policy: {
    kind: 'policy',
    status: 400,
    code: 'content_policy_violation',
    message: 'We are unable to complete this request because it was blocked under the model provider\'s usage guidelines. Try a less sensitive prompt.',
  },
  context: { kind: 'context', status: 400, code: 'context_length_exceeded', message: 'context length exceeded' },
  timeout: { kind: 'timeout', status: 408, code: 'timeout', message: 'request timeout' },
  unknown: { kind: 'unknown', status: 502, code: 'upstream_error', message: 'cursor upstream error' },
} as const satisfies Record<CursorChatFailureKind, CursorChatFailure>

const MODEL_REGION_UNAVAILABLE = {
  kind: 'model',
  status: 400,
  code: 'model_region_unavailable',
  message: 'This model provider is not supported in your region.',
} as const satisfies CursorChatFailure

const ANTHROPIC_CONTENT_REJECTION = {
  ...FAILURES.policy,
  message: 'We are unable to complete this request because it triggered restrictions on cyber content and was blocked under Anthropic\'s Usage Policy. Try a less sensitive prompt.',
} as const satisfies CursorChatFailure

function field(error: unknown, name: string): unknown {
  if (typeof error !== 'object' || error === null || !(name in error)) return undefined
  return (error as Record<string, unknown>)[name]
}

function errorName(error: unknown): string {
  const name = field(error, 'name')
  return typeof name === 'string' ? name : ''
}

function errorStatus(error: unknown): number | undefined {
  const status = field(error, 'status')
  return typeof status === 'number' ? status : undefined
}

function errorCode(error: unknown): string {
  const code = field(error, 'code')
  return typeof code === 'string' ? code.toUpperCase() : ''
}

function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  const message = field(error, 'message')
  return typeof message === 'string' ? message : ''
}

function mentionsQuota(message: string): boolean {
  return /\b(?:quota|usage[\s_-]+limits?)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(message)
    || /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(message)
}

function mentionsModel(message: string): boolean {
  return /model[_ -]?not[_ -]?found|unknown model|invalid model|no such model/i.test(message)
}

function mentionsModelRegion(message: string): boolean {
  return /\bmodel(?: provider)? (?:is )?(?:not supported|not available|unavailable) in (?:your|this|the current) region\b/i.test(message)
}

function mentionsTimeout(message: string): boolean {
  return /\btime(?:d)?\s*out\b|\btimeout\b/i.test(message)
}

function mentionsConnectionStalled(message: string): boolean {
  return /\bconnection[\s_-]+stalled\b/i.test(message)
}

function mentionsAuth(message: string): boolean {
  return /api[_ -]?key|unauthori[sz]ed|unauthenticated|not[\s_-]+logged[\s_-]+in|\b(?:401|403)\b/i.test(message)
}

export function isCursorCredentialRejected(error: unknown): boolean {
  const status = errorStatus(error)
  if (status === 401) return true
  if (status !== undefined && status !== 401) return false
  return errorCode(error) === 'UNAUTHENTICATED'
    || /\binvalid (?:api key|credentials?)\b|\bexpired (?:api key|credentials?)\b/i.test(errorMessage(error))
}

/**
 * 按错误名、状态码和句子归类。归类之后调用方只发出 {@link CursorChatFailure.message}。
 */
export function classifyCursorChatFailure(error: unknown): CursorChatFailure {
  const name = errorName(error)
  const status = errorStatus(error)
  const code = errorCode(error)
  const message = errorMessage(error)

  if (mentionsModelRegion(message)) return MODEL_REGION_UNAVAILABLE
  if (/\brequest blocked by anthropic\b|\btriggered restrictions on cyber content\b/i.test(message)) {
    return ANTHROPIC_CONTENT_REJECTION
  }
  if (/\bblocked under the model provider's usage guidelines\b/i.test(message)) return FAILURES.policy
  if (isCursorCredentialRejected(error)) return { ...FAILURES.auth, credentialRejected: true }
  if (name === 'AuthenticationError' || status === 403) return FAILURES.auth
  if (name === 'RateLimitError' || status === 429 || mentionsQuota(message)) return FAILURES.quota
  if (code === 'CONTEXT_LENGTH_EXCEEDED' || code === 'CONTEXT_WINDOW_EXCEEDED'
    || /\bcontext[ _-](?:length|window)[ _-]exceeded\b|\bmaximum context (?:length|window)\b/i.test(message)
    || /\b(?:input|prompt|request) exceeds (?:the )?(?:model(?:'s)? )?context (?:length|window)\b/i.test(message)) {
    return FAILURES.context
  }
  if (mentionsModel(message) || (name === 'ConfigurationError' && /model/i.test(message))) return FAILURES.model
  if (mentionsTimeout(message) || mentionsConnectionStalled(message)
    || status === 408 || status === 504 || code === 'ETIMEDOUT' || code === 'CONNECTION_STALLED') {
    return FAILURES.timeout
  }
  if (mentionsAuth(message) || (name === 'ConfigurationError' && /api[_ -]?key|unauthori[sz]ed/i.test(message))) {
    return FAILURES.auth
  }
  return FAILURES.unknown
}

/** 首字节之前的 JSON 错误体。 */
export function cursorChatFailureBody(failure: Pick<CursorChatFailure, 'message' | 'code'>): {
  error: { message: string, code: string, type: 'cursor_error' }
} {
  return {
    error: {
      message: failure.message,
      code: failure.code,
      type: 'cursor_error',
    },
  }
}
