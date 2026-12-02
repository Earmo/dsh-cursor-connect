/** 在 DSH 审批面板显示期间，从会话标题栏停止当前 Cursor 回合。 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { Translate } from './locales.ts'

interface ApprovalStatus {
  readonly running: boolean | undefined
  readonly pendingInteraction?: { readonly kind: string, readonly key: string }
}

interface ModelSelection {
  readonly lastUsed?: { readonly provider: string } | null
  readonly next?: { readonly provider: string } | null
}

/** DSH 会话插槽注入的状态、权限和当前会话 id。 */
interface SessionProps {
  sessionId: string
  useSessionStatus<T>(select: (statuses: ReadonlyMap<string, ApprovalStatus>) => T): T
  useProjection(key: 'modelSelection'): ModelSelection | undefined
  useAccess(endpoint: 'session/cancel'): boolean
}

/** 插槽注入的当前会话停止操作。 */
export interface ApprovalStopAction {
  cancel(): Promise<boolean>
  t: Translate
}

type ApprovalStopProps = Partial<SessionProps> & ApprovalStopAction

type StopState = 'ready' | 'stopping' | 'failed'

function StopButton({ cancel, t }: ApprovalStopAction): ReactElement {
  const [state, setState] = useState<StopState>('ready')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const stop = (): void => {
    setState('stopping')
    void cancel().catch(() => false).then((accepted) => {
      // 取消获受理后，等宿主撤下当前审批。期间禁止重复发请求。
      if (!accepted && mounted.current) setState('failed')
    })
  }

  return <div className="dsm-cursor-approval-stop">
    {state === 'failed' && <span role="status">{t('approval.stop-failed')}</span>}
    <button type="button" disabled={state === 'stopping'} onClick={stop}>{t('approval.stop')}</button>
  </div>
}

function SessionApprovalStop({
  sessionId, useSessionStatus, useProjection, useAccess, cancel, t,
}: SessionProps & ApprovalStopAction): ReactElement | null {
  const approvalKey = useSessionStatus((statuses) => {
    const status = statuses.get(sessionId)
    const pending = status?.pendingInteraction
    return status?.running === true && pending?.kind === 'approval' ? pending.key : undefined
  })
  const model = useProjection('modelSelection')
  const provider = (model?.lastUsed ?? model?.next)?.provider
  const canCancel = useAccess('session/cancel')
  if (approvalKey === undefined || provider !== 'cursor' || !canCancel) return null
  return <StopButton key={`${sessionId}:${approvalKey}`} cancel={cancel} t={t} />
}

/** 旧宿主缺少会话审批状态或权限 Hook 时，保留宿主自身的界面。 */
export function CursorApprovalStop(props: ApprovalStopProps): ReactElement | null {
  const { sessionId, useSessionStatus, useProjection, useAccess } = props
  if (typeof sessionId !== 'string' || typeof useSessionStatus !== 'function'
    || typeof useProjection !== 'function' || typeof useAccess !== 'function') return null
  return <SessionApprovalStop
    sessionId={sessionId} useSessionStatus={useSessionStatus} useProjection={useProjection}
    useAccess={useAccess} cancel={props.cancel} t={props.t}
  />
}
