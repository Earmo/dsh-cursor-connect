/** 设置页的登录路由。宿主认证通过后，登录链接仍只交给发起卡片。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { CursorAuthError } from './auth.ts'
import type { CursorAuth } from './auth.ts'
import { hasJsonContentType } from './json-content-type.ts'
import { readHttpBody } from './read-body.ts'
import { CURSOR_AUTH_PATHS, CURSOR_LOGIN_HEADER, isCursorAuthMode, isCursorLoginFlowId } from './status-paths.ts'

export const CURSOR_AUTH_ROUTES: readonly string[] = Object.values(CURSOR_AUTH_PATHS)
const BODY_LIMIT = 1024

/** 保留 DSH 的来源检查和浏览器设备信息，排除能被其他认证提供方接受的凭据。 */
function browserHeaders(req: IncomingMessage, cookie: string): IncomingMessage['headers'] {
  const { host, origin } = req.headers
  const headers: IncomingMessage['headers'] = { host, origin, cookie }
  for (const [key, value] of Object.entries(req.headers)) {
    if (key === 'sec-fetch-site' || key === 'user-agent' || key.startsWith('sec-ch-ua')) headers[key] = value
  }
  return headers
}

/** 旧版只接受共享浏览器身份，新版由宿主用本次登录的 Cookie 验证独立身份。 */
export function browserAdmission(connection: unknown, req: IncomingMessage): 401 | 403 | 503 | undefined {
  if (typeof connection !== 'object' || connection === null || !('browserPeer' in connection)
    || typeof connection.browserPeer !== 'object' || connection.browserPeer === null
    || !('admit' in connection) || typeof connection.admit !== 'function') return 503
  // 0.3 给每次登录创建独立的 owner，API 会话也可能是 owner。仅把浏览器 v1
  // 和桌面 Cookie 交给宿主复核，避免 API v2 或其他凭据替无效的浏览器 Cookie 授权。
  const cookie = req.headers.cookie?.split(';').map(part => part.trim()).filter(part =>
    /^dsh-auth-[\w-]{43}=v1\./u.test(part) || part.startsWith('dsh-desktop-session='),
  ).join('; ')
  const admission: unknown = connection.admit(cookie ? {
    headers: browserHeaders(req, cookie),
    method: req.method, url: req.url, socket: req.socket,
  } : req)
  if (typeof admission !== 'object' || admission === null) return 401
  if ('rejection' in admission) {
    if (admission.rejection === 401 || admission.rejection === 503) return admission.rejection
    return 403
  }
  if (!('peer' in admission)) return 403
  const peer = admission.peer
  if (peer === connection.browserPeer) return undefined
  if (!cookie || typeof peer !== 'object' || peer === null
    || !('principal' in peer) || typeof peer.principal !== 'object' || peer.principal === null
    || !('kind' in peer.principal) || peer.principal.kind !== 'owner'
    || !('signal' in peer) || typeof peer.signal !== 'object' || peer.signal === null
    || !('aborted' in peer.signal) || peer.signal.aborted !== false) return 403
  return undefined
}

function send(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

async function readAction(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  if (!hasJsonContentType(req.headersDistinct['content-type'])) {
    req.resume()
    send(res, 415, { error: 'unsupported media type' })
    return undefined
  }
  try {
    const data: unknown = JSON.parse(await readHttpBody(req, BODY_LIMIT))
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      return data as Record<string, unknown>
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'request body too large') {
      res.setHeader('Connection', 'close')
      send(res, 413, { error: 'request body too large' })
      return undefined
    }
  }
  send(res, 400, { error: 'invalid JSON body' })
  return undefined
}

export interface CursorAuthWeb {
  auth: CursorAuth
  admit(req: IncomingMessage): 401 | 403 | 503 | undefined
}

export async function handleCursorAuthWeb(path: string, req: IncomingMessage, res: ServerResponse, deps: CursorAuthWeb): Promise<void> {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  const rejection = deps.admit(req)
  if (rejection !== undefined) {
    req.resume()
    send(res, rejection, { error: 'browser access required' })
    return
  }
  const readOnly = path === CURSOR_AUTH_PATHS.status || path === CURSOR_AUTH_PATHS.flow
  if (req.method !== (readOnly ? 'GET' : 'POST')) {
    req.resume()
    send(res, 405, { error: 'method not allowed' })
    return
  }
  const { auth } = deps
  try {
    if (path === CURSOR_AUTH_PATHS.status) {
      send(res, 200, (await auth.read()).status)
      return
    }
    const values = req.headersDistinct[CURSOR_LOGIN_HEADER]
    const id = values?.length === 1 ? values[0] : undefined
    if (path === CURSOR_AUTH_PATHS.flow) {
      const result = isCursorLoginFlowId(id) ? auth.progress(id) : undefined
      send(res, result === undefined ? 404 : 200, result ?? { error: 'flow not found' })
      return
    }
    const body = await readAction(req, res)
    if (body === undefined || res.destroyed) return
    if (path === CURSOR_AUTH_PATHS.mode) {
      if (Object.keys(body).length !== 1 || !isCursorAuthMode(body.mode)) {
        send(res, 400, { error: 'invalid mode' })
        return
      }
      send(res, 200, await auth.changeMode(body.mode))
      return
    }
    if (Object.keys(body).length !== 0) {
      send(res, 400, { error: 'invalid action' })
      return
    }
    if (path === CURSOR_AUTH_PATHS.login) send(res, 202, await auth.start())
    else if (path === CURSOR_AUTH_PATHS.logout) send(res, 200, await auth.logout())
    else if (path === CURSOR_AUTH_PATHS.cancel) {
      const result = isCursorLoginFlowId(id) ? auth.cancel(id) : undefined
      send(res, result === undefined ? 404 : 200, result ?? { error: 'flow not found' })
    }
  } catch (error) {
    const kind = error instanceof CursorAuthError ? error.kind : 'storage'
    const status = kind === 'busy' ? 409 : kind === 'storage' ? 503 : 422
    send(res, status, { kind })
  }
}
