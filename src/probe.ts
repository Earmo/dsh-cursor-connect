/**
 * 把「列出模型」的结果分成 Key 无效、网络和其他。
 *
 * 返回给界面和命令行的句子是固定的，不转述 SDK 原文，避免错误文本夹带 Key。
 *
 * @module dsh-cursor-connect/probe
 */

import { redactCursorKey } from './credentials.ts'
import { probeSentence } from './probe-copy.ts'
import type { CursorProbeDto, CursorProbeKind } from './status-paths.ts'

export interface CursorSdkRuntime {
  version(): string | null
  listModels(apiKey: string): Promise<readonly { id: string }[]>
}

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
])

function readField(error: unknown, field: string): unknown {
  if (typeof error !== 'object' || error === null || !(field in error)) return undefined
  return (error as Record<string, unknown>)[field]
}

function errorName(error: unknown): string {
  const name = readField(error, 'name')
  return typeof name === 'string' ? name : ''
}

function errorStatus(error: unknown): number | undefined {
  const status = readField(error, 'status')
  return typeof status === 'number' ? status : undefined
}

function errorCode(error: unknown): string {
  const code = readField(error, 'code')
  return typeof code === 'string' ? code : ''
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  const message = readField(error, 'message')
  return typeof message === 'string' ? message : ''
}

function looksLikeNetwork(error: unknown): boolean {
  const code = errorCode(error).toUpperCase()
  if (NETWORK_CODES.has(code)) return true
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ConnectError|socket hang up|fetch failed|network/i
    .test(errorMessage(error))
}

function looksLikeInvalidKey(error: unknown): boolean {
  return /api[_ -]?key|unauthori[sz]ed|unauthenticated|authentication|invalid credential/i
    .test(errorMessage(error))
}

/** 认证失败和明确的 Key 文案算无效；连接失败算网络；其余不猜测。 */
export function classifyProbeFailure(error: unknown): Exclude<CursorProbeKind, 'ok' | 'missing-key'> {
  const name = errorName(error)
  const status = errorStatus(error)
  if (status === 403 || errorCode(error) === 'plan_required' || errorCode(error) === 'permission_denied') return 'permission'
  if (status === 401 || name === 'AuthenticationError') return 'invalid-key'
  if (name === 'NetworkError' || status === 502 || status === 503 || status === 504 || looksLikeNetwork(error)) {
    return 'network'
  }
  if (name === 'ConfigurationError' && looksLikeInvalidKey(error)) return 'invalid-key'
  if (looksLikeInvalidKey(error) && status !== 400) return 'invalid-key'
  return 'other'
}

export function probeMessage(
  kind: CursorProbeKind,
  detail?: { sdkVersion?: string | null, modelCount?: number },
): string {
  return probeSentence(kind, 'zh', detail)
}

export function missingKeyProbe(sdkVersion: string | null): CursorProbeDto {
  return {
    schemaVersion: 1,
    kind: 'missing-key',
    sdkVersion,
    message: probeMessage('missing-key'),
  }
}

/** 用运行时列出模型。失败时只返回分类后的固定句子。 */
export async function probeCursorKey(
  apiKey: string, runtime: CursorSdkRuntime, onFailure?: (error: unknown) => void,
): Promise<CursorProbeDto> {
  let sdkVersion: string | null = null
  try {
    sdkVersion = runtime.version()
    const models = await runtime.listModels(apiKey)
    const modelCount = models.length
    return {
      schemaVersion: 1,
      kind: 'ok',
      sdkVersion,
      modelCount,
      message: redactCursorKey(probeMessage('ok', { sdkVersion, modelCount }), apiKey),
    }
  } catch (error) {
    onFailure?.(error)
    const kind = classifyProbeFailure(error)
    return {
      schemaVersion: 1,
      kind,
      sdkVersion,
      message: redactCursorKey(probeMessage(kind), apiKey),
    }
  }
}
