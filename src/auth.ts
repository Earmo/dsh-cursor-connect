/** 管理浏览器登录操作和 profile 中生效的身份。SDK 永远先把新凭据交给内存。 */
import { randomBytes, timingSafeEqual } from 'node:crypto'

import { withAbortSignal } from './abortable.ts'
import { CURSOR_LOGIN_BACKEND, CursorAuthConflict, cursorLoginBackend, isBrowserCredential } from './auth-store.ts'
import type { CursorAuthRecord, CursorAuthStore, CursorBrowserCredential } from './auth-store.ts'
import { redactCursorKey } from './credentials.ts'
import { isCursorAuthorizationUrl, isCursorLoginFlowId } from './status-paths.ts'
import type {
  CursorAuthConnection, CursorAuthErrorKind, CursorAuthMode, CursorAuthState, CursorAuthStatusDto,
  CursorLoginFlowDto, CursorLoginPhase,
} from './status-paths.ts'

const LOGIN_TIMEOUT_MS = 5 * 60_000
const PROFILE_CHECK_MS = 1_000
const INITIAL: CursorAuthRecord = { kind: 'ok', mode: 'api-key', revision: null }

export interface CursorBrowserLoginRuntime {
  login(input: { signal: AbortSignal, onLoginUrl(url: string): void }): Promise<CursorBrowserCredential>
}

export class CursorAuthError extends Error {
  constructor(readonly kind: CursorAuthErrorKind) { super(kind) }
}

interface LoginFlow {
  id: string
  phase: CursorLoginPhase
  expected: string | null
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
  url?: string
  error?: CursorAuthErrorKind
  commit?: Promise<void>
}

interface CursorAuthOptions {
  store?: CursorAuthStore
  runtime: CursorBrowserLoginRuntime
  changed(): void
  now?: () => number
  timeoutMs?: number
}

export interface CursorAuthSnapshot {
  status: CursorAuthStatusDto
  apiKey?: string
}

export function browserCredentialState(record: CursorAuthRecord, now = Date.now(), backend = cursorLoginBackend()): CursorAuthState {
  if (record.kind !== 'ok') return 'storage-error'
  const { login } = record
  if (login === undefined) return 'signed-out'
  if (login.apiKeyExpiresAtMs <= now) return 'expired'
  return login.backendUrl === backend ? 'signed-in' : 'backend-changed'
}

export function browserStatus(
  record: CursorAuthRecord,
  state: CursorAuthState,
  generation = 0,
  busy = false,
  connection: CursorAuthConnection = 'unchecked',
): CursorAuthStatusDto {
  const login = record.kind === 'ok' ? record.login : undefined
  const account = login?.email === undefined ? undefined
    : redactCursorKey(login.email, login.apiKey).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return {
    schemaVersion: 1,
    mode: record.kind === 'ok' ? record.mode : null,
    state, connection, busy, generation,
    ...account ? { account } : {},
    ...login?.apiKeyExpiresAtMs === undefined ? {} : { expiresAtMs: login.apiKeyExpiresAtMs },
  }
}

function loginFailure(error: unknown): CursorAuthErrorKind {
  if (error instanceof CursorAuthError) return error.kind
  if (error instanceof CursorAuthConflict) return 'busy'
  if (typeof error === 'object' && error !== null) {
    const status = 'status' in error ? error.status : undefined
    const code = 'code' in error ? error.code : undefined
    const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
    if (status === 403 || code === 'permission_denied' || code === 'plan_required') return 'permission'
    if (/network|fetch failed|unable to verify|ENOTFOUND|ECONN|Login failed or timed out/i.test(message)) return 'network'
    if (status === 401 && message.startsWith('Login succeeded, but creating an SDK API key failed:')) return 'permission'
  }
  return 'login-failed'
}

function pending(flow: LoginFlow | undefined): flow is LoginFlow {
  return flow?.phase === 'starting' || flow?.phase === 'waiting' || flow?.phase === 'verifying'
}

export class CursorAuth {
  private readonly store: CursorAuthStore | undefined
  private readonly now: () => number
  private record: CursorAuthRecord = INITIAL
  private observed = false
  private state: CursorAuthState = 'signed-out'
  private rejectedRevision: string | undefined
  private connection: CursorAuthConnection = 'unchecked'
  private observation: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private flow: LoginFlow | undefined
  private changing = false
  private closed = false
  private generation = 0

  constructor(private readonly options: CursorAuthOptions) {
    this.store = options.store
    this.now = options.now ?? Date.now
  }

  get busy(): boolean { return this.changing || pending(this.flow) }

  watchProfile(): void {
    if (this.store === undefined || this.timer !== undefined || this.closed) return
    this.timer = setInterval(() => { void this.observe().catch(() => undefined) }, PROFILE_CHECK_MS)
    this.timer.unref()
  }

  private currentState(record: CursorAuthRecord): CursorAuthState {
    if (this.rejectedRevision !== undefined && record.kind === 'ok' && record.revision === this.rejectedRevision) {
      return 'rejected'
    }
    return browserCredentialState(record, this.now())
  }

  private invalidate(): void {
    this.generation += 1
    this.connection = 'unchecked'
    if (!this.closed) this.options.changed()
  }

  private async observe(): Promise<void> {
    if (this.store === undefined || this.closed) return
    if (this.observation !== undefined) return this.observation
    const read = this.store.read().then(record => {
      if (this.closed) return
      const previous = this.record
      const state = this.currentState(record)
      const changed = record.kind !== previous.kind || state !== this.state
        || (record.kind === 'ok' && previous.kind === 'ok' && record.revision !== previous.revision)
      this.record = record
      this.state = state
      const initial = !this.observed
      this.observed = true
      if (initial || !changed) return
      const flow = this.flow
      if (pending(flow) && flow.commit === undefined
        && (record.kind !== 'ok' || record.revision !== flow.expected)) {
        this.finish(flow, 'failed', record.kind === 'ok' ? 'busy' : 'storage')
      } else {
        this.invalidate()
      }
    })
    this.observation = read
    try {
      await read
    } finally {
      this.observation = undefined
    }
  }

  snapshot(): CursorAuthSnapshot {
    const state = this.currentState(this.record)
    const status = browserStatus(this.record, state, this.generation, this.busy, this.connection)
    if (!this.closed && !status.busy && status.mode === 'browser-login' && state === 'signed-in'
      && this.record.kind === 'ok' && this.record.login !== undefined) {
      return { status, apiKey: this.record.login.apiKey }
    }
    return { status }
  }

  async read(): Promise<CursorAuthSnapshot> {
    await this.observe()
    return this.snapshot()
  }

  matches(generation: number): boolean {
    return !this.closed && !this.busy && generation === this.generation && this.state === this.currentState(this.record)
  }

  reportConnection(generation: number, connection: CursorAuthConnection | 'rejected'): void {
    if (!this.matches(generation) || this.snapshot().apiKey === undefined) return
    if (connection !== 'rejected') {
      this.connection = connection
      return
    }
    if (this.record.kind === 'ok' && this.record.revision !== null) {
      this.rejectedRevision = this.record.revision
      this.state = 'rejected'
      this.invalidate()
    }
  }

  private finish(flow: LoginFlow, phase: 'complete' | 'failed' | 'cancelled', error?: CursorAuthErrorKind): void {
    if (!pending(flow)) return
    flow.phase = phase
    delete flow.url
    if (error !== undefined) flow.error = error
    clearTimeout(flow.timer)
    flow.controller.abort()
    this.invalidate()
  }

  async start(): Promise<CursorLoginFlowDto> {
    await this.observe()
    if (this.closed || this.busy) throw new CursorAuthError('busy')
    if (this.store === undefined || this.record.kind !== 'ok') throw new CursorAuthError('storage')
    if (cursorLoginBackend() !== CURSOR_LOGIN_BACKEND) throw new CursorAuthError('backend')
    const flow: LoginFlow = {
      id: randomBytes(32).toString('base64url'),
      phase: 'starting', expected: this.record.revision, controller: new AbortController(),
    }
    flow.timer = setTimeout(() => {
      // 已发起原子改名时等待其结果，避免报告已取消却实际保存成功。
      if (flow.commit === undefined) this.finish(flow, 'failed', 'timeout')
    }, this.options.timeoutMs ?? LOGIN_TIMEOUT_MS)
    flow.timer.unref()
    this.flow = flow
    this.invalidate()
    void this.runLogin(flow, this.store).catch(() => { this.finish(flow, 'failed', 'storage') })
    return this.flowDto(flow)
  }

  private async runLogin(flow: LoginFlow, store: CursorAuthStore): Promise<void> {
    let login: CursorBrowserCredential
    try {
      login = await withAbortSignal(flow.controller.signal, signal => this.options.runtime.login({
        signal,
        onLoginUrl: url => {
          if (!pending(flow) || flow.controller.signal.aborted) return
          if (!isCursorAuthorizationUrl(url)) {
            this.finish(flow, 'failed', 'backend')
            return
          }
          flow.phase = 'waiting'
          flow.url = url
        },
      }))
    } catch (error) {
      this.finish(flow, 'failed', loginFailure(error))
      return
    }
    if (!pending(flow) || this.closed) return
    if (!isBrowserCredential(login) || login.apiKeyExpiresAtMs <= this.now()
      || cursorLoginBackend() !== login.backendUrl) {
      this.finish(flow, 'failed', 'login-failed')
      return
    }
    flow.phase = 'verifying'
    delete flow.url
    const write = store.change(() => ({ mode: 'browser-login', login }), {
      expected: flow.expected,
      beforeCommit: () => {
        flow.controller.signal.throwIfAborted()
        flow.commit = write
      },
    })
    try {
      await write
      await this.observation
      await this.observe()
      this.finish(flow, 'complete')
    } catch (error) {
      this.finish(flow, 'failed', error instanceof CursorAuthConflict ? 'busy' : 'storage')
    }
  }

  private ownedFlow(id: string): LoginFlow | undefined {
    const flow = this.flow
    return flow !== undefined && isCursorLoginFlowId(id) && timingSafeEqual(Buffer.from(flow.id), Buffer.from(id))
      ? flow : undefined
  }

  private flowDto(flow: LoginFlow): CursorLoginFlowDto {
    return {
      schemaVersion: 1, flowId: flow.id, phase: flow.phase,
      ...flow.url === undefined ? {} : { authorizationUrl: flow.url },
      ...flow.error === undefined ? {} : { error: flow.error },
    }
  }

  progress(id: string): CursorLoginFlowDto | undefined {
    const flow = this.ownedFlow(id)
    return flow === undefined ? undefined : this.flowDto(flow)
  }

  cancel(id: string): CursorLoginFlowDto | undefined {
    const flow = this.ownedFlow(id)
    if (flow === undefined) return undefined
    if (flow.commit !== undefined && pending(flow)) throw new CursorAuthError('busy')
    this.finish(flow, 'cancelled')
    return this.flowDto(flow)
  }

  async changeMode(mode: CursorAuthMode): Promise<CursorAuthStatusDto> {
    return this.change(async store => store.change(previous => {
      if (mode === 'browser-login' && this.currentState(previous) !== 'signed-in') throw new CursorAuthError('login-failed')
      return { mode, ...previous.login === undefined ? {} : { login: previous.login } }
    }))
  }

  async logout(): Promise<CursorAuthStatusDto> {
    return this.change(async store => { await store.logout() })
  }

  private async change(work: (store: CursorAuthStore) => Promise<void>): Promise<CursorAuthStatusDto> {
    if (this.closed || this.changing) throw new CursorAuthError('busy')
    if (this.store === undefined) throw new CursorAuthError('storage')
    this.changing = true
    const flow = this.flow
    const committing = flow?.commit
    if (pending(flow)) this.finish(flow, 'cancelled')
    else this.invalidate()
    try {
      if (committing !== undefined) await committing.catch(() => undefined)
      await work(this.store)
      await this.observation
      await this.observe()
    } catch (error) {
      if (error instanceof CursorAuthError) throw error
      throw new CursorAuthError(error instanceof CursorAuthConflict ? 'busy' : 'storage')
    } finally {
      this.changing = false
      this.invalidate()
    }
    return this.snapshot().status
  }

  close(): void {
    this.closed = true
    clearInterval(this.timer)
    if (pending(this.flow)) this.finish(this.flow, 'cancelled')
  }
}
