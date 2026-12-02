/**
 * 设置页用的回环路由：状态、探测、保存。
 *
 * 来源不是本机时直接拒绝，并且不读取请求体。失败响应不带异常原文。
 *
 * @module dsh-cursor-connect/web-status
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { CURSOR_AUTH_ROUTES, handleCursorAuthWeb } from './auth-web.ts'
import type { CursorAuthWeb } from './auth-web.ts'
import type { CursorDelegationPrefs, CursorDelegationProgress } from './status-paths.ts'
import type { CursorModelDraft, CursorModelsDto, CursorProbeDto, CursorStatusDto } from './status-paths.ts'
import {
  CURSOR_DELEGATION_PREFS_PATH,
  CURSOR_DELEGATION_PROGRESS_PATH,
  CURSOR_MODELS_PATH,
  CURSOR_MODELS_REFRESH_PATH,
  CURSOR_MODELS_SAVE_PATH,
  CURSOR_PROBE_PATH,
  CURSOR_SAVE_PATH,
  CURSOR_SAVED_KEY_PATH,
  CURSOR_STATUS_PATH,
  isDelegationSessionId,
  parseCursorModelDraft,
} from './status-paths.ts'

const BODY_LIMIT = 16 * 1024
const MODELS_BODY_LIMIT = 256 * 1024

export interface CursorWebDeps {
  auth?: CursorAuthWeb
  status(): Promise<CursorStatusDto>
  probe(allowBrowser?: boolean): Promise<CursorProbeDto>
  save(apiKey: string): Promise<CursorStatusDto>
  /** 仅返回本插件保存的 Key；环境变量或无保存时返回 undefined。 */
  savedKey?(): Promise<string | undefined>
  models(allowBrowser?: boolean): Promise<CursorModelsDto>
  refreshModels(allowBrowser?: boolean): Promise<CursorModelsDto>
  /** 草稿的参数组合无效时返回 undefined。 */
  saveModels(draft: CursorModelDraft, allowBrowser?: boolean): Promise<CursorModelsDto | undefined>
  delegation?: {
    settings(): CursorDelegationPrefs
    progress(sessionId: string): CursorDelegationProgress | null
  }
}

export interface CursorWebServer {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  }): (() => void) | void
}

function headerText(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value
  return typeof raw === 'string' ? raw.trim() : ''
}

function hostnameOf(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? host : host.slice(1, end)
  }
  const colon = host.lastIndexOf(':')
  if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) return host.slice(0, colon)
  return host
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1'])

function isLoopbackName(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname
  return LOOPBACK_NAMES.has(bare.toLowerCase())
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === '::ffff:127.0.0.1') return true
  return address !== undefined && isLoopbackName(address)
}

/** 带了 Origin 就必须是回环地址。缺省 Origin 不算通过，还要再看 Host 和连接。 */
export function isLoopbackOrigin(origin: string | string[] | undefined): boolean {
  const value = headerText(origin)
  if (value === '') return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      return false
    }
    return isLoopbackName(url.hostname)
  } catch {
    // Origin 不是合法 URL 时按非回环拒绝，不把解析异常传出。
    return false
  }
}

/**
 * 浏览器路由只接受本机连接。
 *
 * Origin 缺省时不再放行：Host 和 socket 远端地址都必须是回环，否则局域网请求能直接保存 Key。
 */
export interface LoopbackSource {
  headers: IncomingMessage['headers']
  socket?: { remoteAddress?: string | undefined } | null
}

export function isLoopbackRequest(req: LoopbackSource): boolean {
  const origin = headerText(req.headers.origin)
  if (origin !== '' && !isLoopbackOrigin(origin)) return false
  if (!isLoopbackName(hostnameOf(headerText(req.headers.host)))) return false
  return isLoopbackAddress(req.socket?.remoteAddress)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return '/'
  }
}

function discardBody(req: IncomingMessage): Promise<void> {
  if (req.readableEnded) return Promise.resolve()
  return new Promise((resolve) => {
    req.on('data', () => {})
    req.on('end', () => resolve())
    req.on('error', () => resolve())
    req.resume()
  })
}

function readBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer.length
      if (total > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function apiKeyFromBody(req: IncomingMessage): Promise<string | undefined> {
  const text = await readBody(req)
  const type = String(req.headers['content-type'] ?? '')
  if (type.includes('application/x-www-form-urlencoded')) {
    return new URLSearchParams(text).get('apiKey') ?? ''
  }
  if (text.trim() === '') return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || !('apiKey' in parsed)) return undefined
  const value = (parsed as { apiKey?: unknown }).apiKey
  return typeof value === 'string' ? value : undefined
}

async function modelDraftFromBody(req: IncomingMessage): Promise<CursorModelDraft | undefined> {
  const type = String(req.headers['content-type'] ?? '')
  if (!type.includes('application/json')) {
    await discardBody(req)
    return undefined
  }
  let text: string
  try {
    text = await readBody(req, MODELS_BODY_LIMIT)
  } catch (error) {
    if (error instanceof Error && error.message === 'request body too large') return undefined
    throw error
  }
  try {
    return parseCursorModelDraft(JSON.parse(text) as unknown)
  } catch {
    return undefined
  }
}

/** 插件路由共用这一处来源校验。 */
export async function handleCursorWeb(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CursorWebDeps,
): Promise<void> {
  if (!isLoopbackRequest(req)) {
    await discardBody(req)
    json(res, 403, { error: 'forbidden' })
    return
  }
  const path = pathnameOf(req.url)
  try {
    if (deps.auth !== undefined && CURSOR_AUTH_ROUTES.includes(path)) {
      await handleCursorAuthWeb(path, req, res, deps.auth)
      return
    }
    let browserRejection: 401 | 403 | 503 | undefined
    if (deps.auth !== undefined && (path === CURSOR_PROBE_PATH || path === CURSOR_MODELS_REFRESH_PATH
      || path === CURSOR_MODELS_SAVE_PATH || path === CURSOR_MODELS_PATH)) {
      // 旧 Key 路由保持兼容。账号模式新增的额度和模型权限只交给已认证的浏览器。
      browserRejection = deps.auth.admit(req)
      if (browserRejection !== undefined && (await deps.auth.auth.read()).status.mode !== 'api-key') {
        req.resume()
        json(res, browserRejection, { error: 'browser access required' })
        return
      }
    }
    if (deps.delegation !== undefined && (path === CURSOR_DELEGATION_PREFS_PATH || path === CURSOR_DELEGATION_PROGRESS_PATH)) {
      res.setHeader('Cache-Control', 'no-store')
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (path === CURSOR_DELEGATION_PREFS_PATH) {
        const { enabled, permissionMode, sessionContinuity } = deps.delegation.settings()
        json(res, 200, { enabled, permissionMode, sessionContinuity })
        return
      }
      const sessionId = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('sessionId')
      if (!isDelegationSessionId(sessionId)) {
        json(res, 400, { error: 'invalid session id' })
        return
      }
      const counts = deps.delegation.progress(sessionId)
      json(res, 200, counts === null ? null : { toolCalls: counts.toolCalls, chars: counts.chars })
      return
    }
    if (path === CURSOR_SAVED_KEY_PATH) {
      res.setHeader('Cache-Control', 'no-store')
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      const rejection = deps.auth?.admit(req)
      if (rejection !== undefined) {
        json(res, rejection, { error: 'browser access required' })
        return
      }
      const apiKey = await deps.savedKey?.()
      if (apiKey === undefined) {
        json(res, 404, { error: 'saved key not found' })
        return
      }
      json(res, 200, { schemaVersion: 1, apiKey })
      return
    }
    if (path === CURSOR_STATUS_PATH) {
      res.setHeader('Cache-Control', 'no-store')
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      json(res, 200, await deps.status())
      return
    }
    if (path === CURSOR_PROBE_PATH) {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      json(res, 200, await deps.probe(browserRejection === undefined))
      return
    }
    if (path === CURSOR_SAVE_PATH) {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      const apiKey = await apiKeyFromBody(req)
      if (apiKey === undefined) {
        json(res, 400, { error: 'invalid JSON body' })
        return
      }
      json(res, 200, await deps.save(apiKey))
      return
    }
    if (path === CURSOR_MODELS_PATH) {
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      json(res, 200, await deps.models(browserRejection === undefined))
      return
    }
    if (path === CURSOR_MODELS_REFRESH_PATH) {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      await discardBody(req)
      json(res, 200, await deps.refreshModels(browserRejection === undefined))
      return
    }
    if (path === CURSOR_MODELS_SAVE_PATH) {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      const draft = await modelDraftFromBody(req)
      if (draft === undefined) {
        json(res, 400, { error: 'invalid JSON body' })
        return
      }
      const saved = deps.auth === undefined ? await deps.saveModels(draft)
        : await deps.saveModels(draft, browserRejection === undefined)
      if (saved === undefined) {
        json(res, 400, { error: 'invalid model parameter combination' })
        return
      }
      json(res, 200, saved)
      return
    }
    json(res, 404, { error: 'not found' })
  } catch {
    json(res, 500, { error: 'request failed' })
  }
}

export function registerCursorWebRoutes(webServer: CursorWebServer, deps: CursorWebDeps): () => void {
  const disposers: Array<() => void> = []
  for (const path of [
    CURSOR_STATUS_PATH,
    CURSOR_PROBE_PATH,
    CURSOR_SAVE_PATH,
    ...deps.savedKey === undefined ? [] : [CURSOR_SAVED_KEY_PATH],
    CURSOR_MODELS_PATH,
    CURSOR_MODELS_REFRESH_PATH,
    CURSOR_MODELS_SAVE_PATH,
    ...deps.auth === undefined ? [] : CURSOR_AUTH_ROUTES,
    ...deps.delegation === undefined ? [] : [CURSOR_DELEGATION_PREFS_PATH, CURSOR_DELEGATION_PROGRESS_PATH],
  ]) {
    const dispose = webServer.register({
      kind: 'exact',
      path,
      handler: (req, res) => handleCursorWeb(req, res, deps),
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => {
    for (const dispose of disposers) dispose()
  }
}
