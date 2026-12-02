/** 设置页的账号认证操作。登录链接只保留在发起操作的卡片内存中。 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import {
  CURSOR_AUTH_PATHS, CURSOR_LOGIN_HEADER, isCursorAuthErrorKind, isCursorAuthStatusDto, isCursorLoginFlowDto,
} from '../status-paths.ts'
import type { CursorAuthErrorKind, CursorAuthStatusDto, CursorLoginFlowDto } from '../status-paths.ts'
import type { Translate } from './locales.ts'
import { withRequestDeadline } from './request-deadline.ts'

const REQUEST_TIMEOUT_MS = 5_000
const POLL_MS = 1_000

type BrowserAction = 'login' | 'cancel' | 'logout' | 'mode'
type BrowserAuthError = CursorAuthErrorKind | 'request' | 'clipboard'

function isPending(flow: CursorLoginFlowDto | null): boolean {
  return flow?.phase === 'starting' || flow?.phase === 'waiting' || flow?.phase === 'verifying'
}

async function request(
  path: string,
  signal: AbortSignal,
  body?: object,
  id?: string,
): Promise<{ ok: boolean, data: unknown }> {
  return withRequestDeadline(signal, REQUEST_TIMEOUT_MS, async requestSignal => {
    const headers = new Headers(id === undefined ? undefined : { [CURSOR_LOGIN_HEADER]: id })
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch(path, {
      cache: 'no-store', headers, signal: requestSignal,
      ...body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
    })
    const data: unknown = await response.json()
    return { ok: response.ok, data }
  })
}

export interface CursorBrowserControls {
  status: CursorAuthStatusDto | null
  flow: CursorLoginFlowDto | null
  error: BrowserAuthError | null
  busy: boolean
  act(action: BrowserAction, body?: object): Promise<boolean>
  copyLink(): Promise<void>
}

export function useCursorBrowserAuth(enabled: boolean): CursorBrowserControls {
  const [status, setStatus] = useState<CursorAuthStatusDto | null>(null)
  const [flow, setFlow] = useState<CursorLoginFlowDto | null>(null)
  const [error, setError] = useState<BrowserAuthError | null>(null)
  const [busy, setBusy] = useState(false)
  const flowRef = useRef<CursorLoginFlowDto | null>(null)
  const action = useRef<AbortController | null>(null)
  const version = useRef(0)

  function acceptFlow(next: CursorLoginFlowDto | null): void {
    flowRef.current = next
    setFlow(next)
  }

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      const expected = version.current
      const current = (): boolean => !controller.signal.aborted && version.current === expected && action.current === null
      try {
        if (!current()) return
        const active = flowRef.current
        if (active !== null && isPending(active)) {
          const reply = await request(CURSOR_AUTH_PATHS.flow, controller.signal, undefined, active.flowId)
          if (!current()) return
          if (reply.ok && isCursorLoginFlowDto(reply.data) && reply.data.flowId === active.flowId) {
            acceptFlow(reply.data)
          } else {
            acceptFlow(null)
            setError('request')
          }
        }
        const reply = await request(CURSOR_AUTH_PATHS.status, controller.signal)
        if (current()) {
          setStatus(reply.ok && isCursorAuthStatusDto(reply.data) ? reply.data : null)
        }
      } catch {
        if (current()) setStatus(null)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void poll() }, POLL_MS)
      }
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
      action.current?.abort()
      action.current = null
      flowRef.current = null
    }
  }, [enabled])

  async function act(kind: BrowserAction, body: object = {}): Promise<boolean> {
    if (!enabled || action.current !== null) return false
    const controller = new AbortController()
    action.current = controller
    version.current += 1
    setBusy(true)
    setError(null)
    let succeeded = false
    try {
      const id = kind === 'cancel' ? flowRef.current?.flowId : undefined
      const reply = await request(CURSOR_AUTH_PATHS[kind], controller.signal, body, id)
      if (controller.signal.aborted) return false
      if (reply.ok && (kind === 'login' || kind === 'cancel') && isCursorLoginFlowDto(reply.data)) {
        acceptFlow(reply.data)
        succeeded = true
      } else if (reply.ok && isCursorAuthStatusDto(reply.data)) {
        acceptFlow(null)
        setStatus(reply.data)
        succeeded = true
      } else {
        const value = reply.data
        setError(typeof value === 'object' && value !== null && 'kind' in value && isCursorAuthErrorKind(value.kind)
          ? value.kind : 'request')
      }
    } catch {
      if (!controller.signal.aborted) setError('request')
    } finally {
      if (action.current === controller) {
        action.current = null
        setBusy(false)
      }
    }
    return succeeded
  }

  async function copyLink(): Promise<void> {
    const url = flowRef.current?.authorizationUrl
    if (url === undefined) return
    try {
      await navigator.clipboard.writeText(url)
    } catch {
      if (flowRef.current?.authorizationUrl === url) setError('clipboard')
    }
  }

  return { status, flow, error, busy, act, copyLink }
}

export type CursorAuthMode = 'browser-login' | 'api-key'

export function CursorBrowserAuth({ t, controls, locked, mode, onModeChange, probing, onProbe }: {
  t: Translate
  controls: CursorBrowserControls
  locked: boolean
  mode: CursorAuthMode
  onModeChange: (mode: CursorAuthMode) => void
  probing: boolean
  onProbe: () => void
}): ReactElement {
  const { status, flow, error, busy, act, copyLink } = controls
  const signedIn = status?.state === 'signed-in'
  const flowPending = isPending(flow)
  const modeBusy = busy && flow === null
  const blocked = locked || busy || status?.busy === true || flowPending
  const expires = status?.expiresAtMs === undefined ? undefined
    : new Intl.DateTimeFormat(t('locale.id'), { dateStyle: 'medium', timeStyle: 'short' }).format(status.expiresAtMs)
  const actionError = error ?? flow?.error
  const url = flow?.authorizationUrl

  return (
    <div className="dsm-cursor-auth" role="group" aria-label={t('auth.label')}>
      <div className="dsm-cursor-section-heading">
        <h3 className="dsm-plugin-card-title">{t('auth.label')}</h3>
      </div>
      <div className="dsm-cursor-auth-options">
        {(['browser-login', 'api-key'] as const).map(option => (
          <label className={`dsm-cursor-auth-option${mode === option ? ' is-selected' : ''}`} key={option}>
            <input
              type="radio"
              name="cursor-auth-mode"
              value={option}
              checked={mode === option}
              disabled={blocked || (status !== null && status.mode === null)}
              onChange={() => {
                if (option === mode) return
                onModeChange(option)
                const canChangeStoredMode = option === 'api-key' || status?.state === 'signed-in'
                if (canChangeStoredMode && status !== null && status.mode !== null && status.mode !== option) {
                  void act('mode', { mode: option }).then(succeeded => {
                    if (!succeeded) onModeChange(status.mode === 'browser-login' ? 'browser-login' : 'api-key')
                  })
                }
              }}
            />
            <span className="dsm-cursor-auth-option-copy">
              <strong>{t(option === 'browser-login' ? 'auth.browser' : 'key.label')}</strong>
              <span>{t(option === 'browser-login' ? 'auth.browserDescription' : 'auth.keyDescription')}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="dsm-cursor-auth-panel">
        {mode === 'browser-login' ? (
          <>
            <div className="dsm-cursor-auth-account">
              <div className="dsm-cursor-auth-account-heading">
                <p className="dsm-cursor-help" role="status" data-field="browser-auth">
                {flowPending && flow !== null ? t(`auth.phase.${flow.phase}`)
                  : status === null ? t('auth.unavailable')
                    : modeBusy ? t('auth.phase.starting')
                      : status.busy ? t('auth.error.busy') : t(`auth.state.${status.state}`)}
                </p>
                {signedIn && !status?.busy ? (
                  <span className={`dsm-cursor-auth-connection is-${status.connection}`} role="status" data-field="browser-connection">{t(`auth.connection.${status.connection}`)}</span>
                ) : null}
              </div>
              {status?.account ? <p className="dsm-cursor-auth-account-name">{status.account}</p> : null}
              {expires ? <p className="dsm-cursor-help">{t('auth.expiry').replace('{date}', expires)}</p> : null}
            </div>
            <div className={`dsm-cursor-actions dsm-cursor-auth-actions${flowPending ? ' is-login-flow' : ''}`} aria-label={t('auth.actions')} aria-busy={busy}>
              <div className="dsm-cursor-action-group">
                {url === undefined ? null : (
                  <a className="dsm-cursor-primary" target="_blank" rel="noopener noreferrer" href={url}>{t('auth.open')}</a>
                )}
                {flowPending ? null : signedIn && status.mode === 'browser-login' ? (
                  <button type="button" disabled={blocked} onClick={onProbe}>{probing ? t('probe.working') : t('key.probe')}</button>
                ) : null}
              </div>
              <div className="dsm-cursor-action-group dsm-cursor-action-group-end">
                {url === undefined ? null : <button type="button" onClick={() => { void copyLink() }}>{t('auth.copy')}</button>}
                {flowPending ? (
                  <button type="button" autoFocus disabled={busy || flow?.phase === 'verifying'} onClick={() => { void act('cancel') }}>{t('auth.cancel')}</button>
                ) : (
                  <>
                    <button className="dsm-cursor-primary" type="button" disabled={modeBusy || locked || status === null || status.mode === null}
                      onClick={() => { void act('login') }}>{t(signedIn || status?.state === 'expired' || status?.state === 'rejected' ? 'auth.relogin' : 'auth.login')}</button>
                    {status?.expiresAtMs !== undefined ? (
                      <button className="dsm-cursor-danger" type="button" disabled={blocked} onClick={() => {
                        if (globalThis.confirm(t('auth.logoutConfirm'))) void act('logout')
                      }}>{t('auth.logout')}</button>
                    ) : null}
                  </>
                )}
              </div>
            </div>
            {actionError === undefined ? null : <p role="alert" className="dsm-cursor-help">{t(`auth.error.${actionError}`)}</p>}
            {flow?.phase === 'cancelled' ? <p role="status" className="dsm-cursor-help">{t('auth.phase.cancelled')}</p> : null}
          </>
        ) : (
          <>
            {actionError === undefined ? null : <p role="alert" className="dsm-cursor-help">{t(`auth.error.${actionError}`)}</p>}
            {flow?.phase === 'cancelled' ? <p role="status" className="dsm-cursor-help">{t('auth.phase.cancelled')}</p> : null}
          </>
        )}
      </div>
    </div>
  )
}
