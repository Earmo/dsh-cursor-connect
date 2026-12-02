/** 委派阶段的等待期限和仅由本插件创建的临时工作目录。 */

import { lstat, rm } from 'node:fs/promises'

export const DELEGATION_PREPARE_TIMEOUT_MS = 10_000
export const DELEGATION_CLEANUP_WAIT_MS = 2_000

const DEFERRED_REMOVE_RETRIES = 2
const RETRYABLE_REMOVE_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'ENOTEMPTY'])
type Warn = (text: string) => void

interface PendingDirectory {
  retriesLeft: number
  removing: Promise<void> | null
}

/** 记录新建目录的身份；检查忽略内容变化，并且不跟随同名链接。 */
export interface TemporaryDelegationDirectory {
  readonly path: string
  matchesPath(): Promise<boolean>
}

/** 跟踪本插件创建的目录；没有宿主操作时不启动后台重试循环。 */
export interface TemporaryDelegationCleanup {
  remove(directory: TemporaryDelegationDirectory, warn?: Warn): Promise<void>
  retry(warn?: Warn): void
}

type PhaseResult<T> =
  | { kind: 'finished', value: T }
  | { kind: 'cancelled' }
  | { kind: 'timeout' }

/**
 * 向操作传递取消信号，同时限制调用方等待的时间。不能取消的 I/O 由操作处理其迟到资源。
 */
export async function waitForDelegationPhase<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<PhaseResult<T>> {
  if (signal?.aborted === true) return { kind: 'cancelled' }
  const deadline = new AbortController()
  const phaseSignal = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal])
  const interrupted = Promise.withResolvers<PhaseResult<T>>()
  const interrupt = (): void => { interrupted.resolve({ kind: signal?.aborted === true ? 'cancelled' : 'timeout' }) }
  phaseSignal.addEventListener('abort', interrupt, { once: true })
  const timer = setTimeout(() => { deadline.abort() }, timeoutMs)
  try {
    const completed = work(phaseSignal).then<PhaseResult<T>>(value => ({ kind: 'finished', value }))
    return await Promise.race([interrupted.promise, completed])
  } finally {
    clearTimeout(timer)
    phaseSignal.removeEventListener('abort', interrupt)
  }
}

function reportCleanup(warn: Warn | undefined, text: string): void {
  try {
    warn?.(text)
  } catch {
    // 迟到清理可能发生在宿主日志设施卸载后，清理不依赖日志设施。
  }
}

/** mkdtemp 返回后立即登记；无法确认身份时不把路径交给删除操作。 */
export async function captureTemporaryDelegationDirectory(
  path: string,
  warn?: Warn,
): Promise<TemporaryDelegationDirectory | undefined> {
  try {
    const created = await lstat(path, { bigint: true })
    if (created.isDirectory() && created.ino !== 0n) {
      const { dev, ino, birthtimeNs } = created
      return {
        path,
        async matchesPath(): Promise<boolean> {
          const current = await lstat(path, { bigint: true })
          return current.isDirectory() && current.dev === dev && current.ino === ino && current.birthtimeNs === birthtimeNs
        },
      }
    }
  } catch {
    // 无法检查路径时既不启动 CLI，也不尝试删除未经确认的目录。
  }
  reportCleanup(warn, '无法确认委派临时目录身份，已跳过自动清理。')
  return undefined
}

/** 同一个已登记的目录不会重叠清理；重试之前总会重新检查身份。 */
export function createTemporaryDelegationCleanup(): TemporaryDelegationCleanup {
  const directories = new Map<TemporaryDelegationDirectory, PendingDirectory>()

  async function removeOwned(directory: TemporaryDelegationDirectory, warn?: Warn): Promise<void> {
    if (!await directory.matchesPath()) {
      reportCleanup(warn, '委派临时目录身份已变更，已停止清理。')
      return
    }
    // 不让 rm 按路径自行重试，否则重试会绕过身份检查。
    await rm(directory.path, { recursive: true, force: true })
  }

  function remove(directory: TemporaryDelegationDirectory, warn?: Warn): Promise<void> {
    const entry = directories.get(directory) ?? { retriesLeft: DEFERRED_REMOVE_RETRIES, removing: null }
    if (entry.removing !== null) return entry.removing
    const removing = removeOwned(directory, warn).then(() => {
      directories.delete(directory)
    }, (error: unknown) => {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      const canRetry = entry.retriesLeft > 0 && typeof code === 'string' && RETRYABLE_REMOVE_ERRORS.has(code)
      if (canRetry) {
        entry.removing = null
      } else {
        directories.delete(directory)
      }
      if (code !== 'ENOENT') {
        reportCleanup(warn, canRetry ? '委派临时目录清理失败，已保留待重试。' : '委派临时目录清理失败，已停止自动重试。')
      }
    })
    entry.removing = removing
    directories.set(directory, entry)
    return removing
  }

  function retry(warn?: Warn): void {
    for (const [directory, entry] of directories) {
      if (entry.removing === null && entry.retriesLeft > 0) {
        entry.retriesLeft -= 1
        void remove(directory, warn)
      }
    }
  }

  return { remove, retry }
}
