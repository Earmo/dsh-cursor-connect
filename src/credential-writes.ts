/** 同一 DSH 宿主内串行写入设置与保管库，记录委派可使用的凭据代数。 */

import type { Context } from '@deepseek-ai/cordis'
import { hostRoot } from './cordis-root.ts'

const CREDENTIAL_WRITES_SERVICE = 'dsh-cursor-connect:credential-writes'

interface CursorCredentialWrites {
  mirror(work: () => Promise<void>): Promise<void>
  change(work: () => Promise<void>): Promise<void>
  stableGeneration(): number | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    [CREDENTIAL_WRITES_SERVICE]: CursorCredentialWrites
  }
}

function createCredentialWrites(): CursorCredentialWrites {
  let tail = Promise.resolve()
  let generation = 0
  let pendingChanges = 0

  function enqueue(work: () => Promise<void>): Promise<void> {
    const pending = tail.then(work)
    // 当前调用方仍收到写入错误，队列继续处理后续工作。
    tail = pending.then(() => undefined, () => undefined)
    return pending
  }

  return {
    mirror: enqueue,
    async change(work): Promise<void> {
      generation += 1
      pendingChanges += 1
      try {
        await enqueue(work)
      } finally {
        pendingChanges -= 1
      }
    },
    stableGeneration(): number | undefined {
      return pendingChanges === 0 ? generation : undefined
    },
  }
}

/** 清除请求可跨插件卸载继续执行，由同一宿主根上下文保留保护状态。 */
export function cursorCredentialWritesOf(ctx: Context): CursorCredentialWrites {
  const root = hostRoot(ctx)
  if (root === undefined || typeof root.get !== 'function' || typeof root.provide !== 'function') {
    return createCredentialWrites()
  }
  const existing = root.get(CREDENTIAL_WRITES_SERVICE)
  if (existing !== undefined) return existing
  const created = createCredentialWrites()
  root.provide(CREDENTIAL_WRITES_SERVICE, created)
  return created
}
