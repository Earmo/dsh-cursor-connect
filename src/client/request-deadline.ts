/** 浏览器请求的等待期限，覆盖响应头和正文读取。 */

import { withAbortSignal } from '../abortable.ts'

/** 同时中止请求并结束调用方等待；迟到结果不会返回给调用方。 */
export async function withRequestDeadline<T>(
  signal: AbortSignal,
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  const deadline = new AbortController()
  const requestSignal = AbortSignal.any([signal, deadline.signal])
  const timer = setTimeout(() => { deadline.abort(new DOMException('Request timed out', 'TimeoutError')) }, timeoutMs)
  try {
    return await withAbortSignal(requestSignal, request)
  } finally {
    clearTimeout(timer)
  }
}
