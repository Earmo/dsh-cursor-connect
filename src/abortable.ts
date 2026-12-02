/** 宿主和浏览器共用的可取消等待，不依赖底层工作是否立即返回。 */

/** 向工作传递信号；中止后不返回迟到的结果。写入者应自行保持事务顺序。 */
export async function withAbortSignal<T>(
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  const interrupted = Promise.withResolvers<never>()
  const interrupt = (): void => { interrupted.reject(signal.reason) }
  signal.addEventListener('abort', interrupt, { once: true })
  try {
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return work(signal)
    })
    const result = await Promise.race([interrupted.promise, pending])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', interrupt)
  }
}
