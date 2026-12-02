/**
 * 输入区在本会话的委派运行时显示计数；未运行时不占位置。
 */
import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import {
  CURSOR_DELEGATION_PROGRESS_PATH, isCursorDelegationProgress, isDelegationSessionId,
} from '../status-paths.ts'
import type { CursorDelegationProgress } from '../status-paths.ts'
import type { Translate } from './locales.ts'
import { withRequestDeadline } from './request-deadline.ts'

const POLL_INTERVAL_MS = 1_500
const POLL_REQUEST_TIMEOUT_MS = 5_000
const MAX_POLL_RETRIES = 3

/** 输入区传入的当前 DSH 会话和语言。 */
export interface CursorDelegationProgressProps {
  t: Translate
  sessionId: string
}

interface Snapshot extends CursorDelegationProgress {
  sessionId: string
}

export function CursorDelegationProgressView({ t, sessionId }: CursorDelegationProgressProps): ReactElement | null {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)

  useEffect(() => {
    setSnapshot(null)
    if (!isDelegationSessionId(sessionId)) return
    const controller = new AbortController()
    const path = `${CURSOR_DELEGATION_PROGRESS_PATH}?${new URLSearchParams({ sessionId })}`
    let timer: ReturnType<typeof setTimeout> | undefined
    let retries = 0

    function schedule(delay: number): void {
      timer = setTimeout(() => { void poll() }, delay)
    }

    function retry(): void {
      if (retries >= MAX_POLL_RETRIES) return
      schedule(POLL_INTERVAL_MS * 2 ** retries)
      retries += 1
    }

    async function poll(): Promise<void> {
      const result = await withRequestDeadline(controller.signal, POLL_REQUEST_TIMEOUT_MS, async signal => {
        const response = await fetch(path, { signal })
        signal.throwIfAborted()
        const payload = response.ok ? await response.text() : ''
        return { response, payload }
      }).catch(() => undefined)
      if (controller.signal.aborted) return
      if (result === undefined) {
        setSnapshot(null)
        retry()
        return
      }
      const { response, payload } = result
      if (!response.ok) {
        setSnapshot(null)
        if (response.status === 408 || response.status === 429 || response.status >= 500) {
          retry()
        }
        return
      }

      let body: unknown
      try {
        body = JSON.parse(payload)
      } catch {
        // 传输已结束但响应不是协议 JSON；继续请求也不能恢复。
        setSnapshot(null)
        return
      }
      if (isCursorDelegationProgress(body)) {
        setSnapshot({ sessionId, toolCalls: body.toolCalls, chars: body.chars })
      } else {
        setSnapshot(null)
        if (body !== null) return
      }
      retries = 0
      schedule(POLL_INTERVAL_MS)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [sessionId])

  if (snapshot === null || snapshot.sessionId !== sessionId) return null
  const text = t('delegation.progress')
    .replace('{tools}', String(snapshot.toolCalls))
    .replace('{chars}', String(snapshot.chars))
  return <span className="dsm-cursor-delegation-progress" role="status">{text}</span>
}
