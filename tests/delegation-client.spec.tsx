// @vitest-environment jsdom
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CursorDelegationProgressView } from '../src/client/CursorDelegationProgressView.tsx'
// 停用后保留组件级回归；实际设置页不再挂载这些历史组件。
import { CursorDelegationSettings } from '../src/client/CursorDelegationSettings.tsx'
import { zh } from '../src/client/locales.ts'
import type { CursorDelegationForm } from '../src/client/settings-write.ts'
import { CURSOR_DELEGATION_PREFS_PATH, CURSOR_DELEGATION_PROGRESS_PATH } from '../src/status-paths.ts'
import type { CursorDelegationPrefs } from '../src/status-paths.ts'

const t = (key: keyof typeof zh): string => zh[key]
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  React.act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('输入框进度仅显示本会话的计数，切换会话或运行结束后清除', async () => {
  vi.useFakeTimers()
  let live = true
  const requests = vi.fn(async (path: string) => {
    return Response.json(live && path.endsWith('sessionId=dsh-active')
      ? { toolCalls: 2, chars: 13, tool: 'hidden-tool', text: 'hidden-reply' }
      : null)
  })
  vi.stubGlobal('fetch', requests)
  const render = async (sessionId: string): Promise<void> => {
    await React.act(async () => { root.render(<CursorDelegationProgressView t={t} sessionId={sessionId} />) })
  }
  await render('dsh-active')
  expect(requests.mock.calls[0]?.[0]).toBe(`${CURSOR_DELEGATION_PROGRESS_PATH}?sessionId=dsh-active`)
  expect(container.textContent).toContain('工具调用 2 次')
  expect(container.textContent).toContain('输出 13 字')
  expect(container.textContent).not.toContain('hidden')
  await render('dsh-other')
  expect(container.textContent).toBe('')
  await render('dsh-active')
  expect(container.textContent).toContain('输出 13 字')
  live = false
  await React.act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(container.textContent).toBe('')
})

it.each([403, 404])('进度路由返回 %i 时停止轮询，切换会话可重新查询', async (status) => {
  vi.useFakeTimers()
  const requests = vi.fn(async () => Response.json({ toolCalls: 2, chars: 13 }))
    .mockImplementationOnce(async () => Response.json({ toolCalls: 1, chars: 6 }))
    .mockImplementationOnce(async () => Response.json({ error: 'unavailable' }, { status }))
  vi.stubGlobal('fetch', requests)

  await React.act(async () => { root.render(<CursorDelegationProgressView t={t} sessionId="dsh-one" />) })
  expect(container.textContent).toContain('输出 6 字')
  await React.act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
  expect(requests).toHaveBeenCalledTimes(2)
  expect(container.textContent).toBe('')

  await React.act(async () => { root.render(<CursorDelegationProgressView t={t} sessionId="dsh-two" />) })
  expect(requests).toHaveBeenCalledTimes(3)
  expect(container.textContent).toContain('输出 13 字')
})

it('进度接口短暂失败可重试，连续失败时不再轮询', async () => {
  vi.useFakeTimers()
  const requests = vi.fn(async () => Response.json({ error: 'unavailable' }, { status: 503 }))
    .mockImplementationOnce(async () => { throw new Error('暂时无法连接') })
    .mockImplementationOnce(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('响应中途断开')) },
    })))
    .mockImplementationOnce(async () => Response.json({ toolCalls: 1, chars: 6 }))
  vi.stubGlobal('fetch', requests)
  await React.act(async () => { root.render(<CursorDelegationProgressView t={t} sessionId="dsh-one" />) })
  await React.act(async () => { await vi.advanceTimersByTimeAsync(4_500) })
  expect(container.textContent).toContain('输出 6 字')
  await React.act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(container.textContent).toBe('')
  expect(requests).toHaveBeenCalledTimes(7)
})

it.each(['响应头', '响应体'])('进度请求的%s挂起时，撤下旧计数并重试', async (stalled) => {
  vi.useFakeTimers()
  const pendingResponse = Promise.withResolvers<Response>()
  const pendingBody = Promise.withResolvers<string>()
  const lateCounts = { toolCalls: 8, chars: 99 }
  const response = Response.json(lateCounts)
  vi.spyOn(response, 'text').mockReturnValue(pendingBody.promise)
  const requests = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({ toolCalls: 2, chars: 13 }))
    .mockResolvedValueOnce(Response.json({ toolCalls: 1, chars: 6 }))
    .mockImplementationOnce(async () => stalled === '响应头' ? pendingResponse.promise : response)
  vi.stubGlobal('fetch', requests)
  await React.act(async () => { root.render(<CursorDelegationProgressView t={t} sessionId="dsh-one" />) })
  expect(container.textContent).toContain('输出 6 字')
  await React.act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
  expect(requests).toHaveBeenCalledTimes(2)

  await React.act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(container.textContent).toBe('')
  expect(requests.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
  await React.act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
  expect(requests).toHaveBeenCalledTimes(3)
  expect(container.textContent).toContain('输出 13 字')

  await React.act(async () => {
    pendingResponse.resolve(response)
    pendingBody.resolve(JSON.stringify(lateCounts))
  })
  expect(container.textContent).toContain('输出 13 字')
  expect(requests).toHaveBeenCalledTimes(3)
})

it.each(['切换会话', '卸载'])('进度请求挂起时，%s中止请求并停止旧会话轮询', async (change) => {
  vi.useFakeTimers()
  const oldReply = Promise.withResolvers<Response>()
  const oldPath = `${CURSOR_DELEGATION_PROGRESS_PATH}?sessionId=dsh-old`
  const requests = vi.fn(async (path: string, _init?: RequestInit) => path === oldPath
    ? oldReply.promise
    : Response.json({ toolCalls: 2, chars: 13 }))
  vi.stubGlobal('fetch', requests)
  await React.act(async () => { root.render(<CursorDelegationProgressView t={t} sessionId="dsh-old" />) })

  await React.act(async () => {
    root.render(change === '切换会话' ? <CursorDelegationProgressView t={t} sessionId="dsh-next" /> : null)
  })
  expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  await React.act(async () => {
    oldReply.resolve(Response.json({ toolCalls: 7, chars: 99 }))
    await vi.advanceTimersByTimeAsync(10_000)
  })

  expect(requests.mock.calls.filter(([path]) => path === oldPath)).toHaveLength(1)
  expect(container.textContent).toBe(change === '切换会话' ? 'Cursor：工具调用 2 次，输出 13 字' : '')
})

function field<T extends Element>(selector: string): T {
  const element = container.querySelector<T>(selector)
  if (element === null) throw new Error(`missing element: ${selector}`)
  return element
}

it('显示不可执行的只读默认档，通过宿主设置保存选档，并在保存失败时保留输入', async () => {
  const fetcher = vi.fn(async (_path: string) => Response.json({ schemaVersion: 1, configured: false, status: '未配置', sdkVersion: null }))
  vi.stubGlobal('fetch', fetcher)
  const listeners = new Set<() => void>()
  let snapshot: { status: string, writable: boolean, revision: number, value: { delegation: CursorDelegationPrefs } } = {
    status: 'ready', writable: true, revision: 3,
    value: { delegation: { enabled: false, permissionMode: 'read-only', sessionContinuity: 'auto' } },
  }
  const mutate = vi.fn<CursorDelegationForm['mutate']>()
    .mockResolvedValueOnce(false)
    .mockImplementationOnce(async () => {
      snapshot = { ...snapshot, revision: 4, value: { delegation: { enabled: true, permissionMode: 'edit', sessionContinuity: 'off' } } }
      for (const listener of listeners) {
        listener()
      }
      return true
    })
  const scope = {
    set: vi.fn(), unset: async () => true,
    delegation: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate,
    },
  }
  const editFieldsTogether = (event: React.FormEvent<HTMLDivElement>): void => {
    const { target } = event
    if (!(target instanceof HTMLInputElement) || target.name !== 'cursorDelegationEnabled') return
    const select = field<HTMLSelectElement>('select[name="cursorDelegationMode"]')
    select.value = 'edit'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    field<HTMLInputElement>('input[name="cursorDelegationContinuity"]').click()
  }
  await React.act(async () => {
    root.render(
      <div onChange={editFieldsTogether}>
        <CursorDelegationSettings t={t} scope={scope} />
      </div>,
    )
  })

  const select = field<HTMLSelectElement>('select[name="cursorDelegationMode"]')
  expect(select.value).toBe('read-only')
  expect(select.selectedOptions[0]?.textContent).toContain('不可执行')
  expect(field<HTMLInputElement>('input[name="cursorDelegationContinuity"]').checked).toBe(true)
  const enable = field<HTMLInputElement>('input[name="cursorDelegationEnabled"]')
  expect(enable.checked).toBe(false)
  React.act(() => { enable.click() })
  const button = field<HTMLButtonElement>('button[name="saveCursorDelegation"]')
  await React.act(async () => { button.click() })
  expect(container.textContent).toContain('保存失败')
  expect(select.value).toBe('edit')
  expect(button.disabled).toBe(false)
  await React.act(async () => { button.click() })
  expect(mutate).toHaveBeenLastCalledWith([
    { op: 'set', path: ['delegation', 'enabled'], value: true },
    { op: 'set', path: ['delegation', 'permissionMode'], value: 'edit' },
    { op: 'set', path: ['delegation', 'sessionContinuity'], value: 'off' },
  ], 3)
  expect(button.disabled).toBe(true)
  expect(fetcher.mock.calls.map(call => call[0])).not.toContain(CURSOR_DELEGATION_PREFS_PATH)
})

it.each([false, true])('另一窗口关闭委派后保留关闭状态（客户端已收到变更：%s）', async (noticeReceived) => {
  const prefs = { enabled: true, permissionMode: 'edit', sessionContinuity: 'auto' } as const
  let remote = { ...prefs, enabled: true }
  let revision = 7
  let snapshot = { status: 'ready', writable: true, revision, value: { delegation: remote } }
  const listeners = new Set<() => void>()
  const set = vi.fn(async (_field: string, value: typeof remote) => { remote = value; return true })
  const syncFromHost = (): void => {
    snapshot = { ...snapshot, revision, value: { delegation: remote } }
    for (const listener of listeners) {
      listener()
    }
  }
  const mutate = vi.fn(async (_ops: unknown, expectedRevision: number) => {
    expect(expectedRevision).toBe(7)
    // 宿主原子拒绝。模拟恢复读取，镜像随后才发现另一窗口的改动。
    syncFromHost()
    return false
  })
  const scope = {
    set, unset: async () => true,
    delegation: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate,
    },
  }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === CURSOR_DELEGATION_PREFS_PATH
    ? Response.json(prefs)
    : Response.json({ schemaVersion: 1, configured: false, status: '未配置', sdkVersion: null })))
  await React.act(async () => { root.render(<CursorDelegationSettings t={t} scope={scope} />) })
  React.act(() => { field<HTMLInputElement>('input[name="cursorDelegationContinuity"]').click() })
  remote = { ...remote, enabled: false }
  revision += 1
  if (noticeReceived) {
    React.act(syncFromHost)
  }
  const save = field<HTMLButtonElement>('button[name="saveCursorDelegation"]')
  await React.act(async () => { save.click() })
  expect(remote.enabled).toBe(false)
  expect(set).not.toHaveBeenCalled()
  if (noticeReceived) {
    expect(mutate).not.toHaveBeenCalled()
  } else {
    expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['delegation', 'sessionContinuity'], value: 'off' }], 7)
  }
  expect(save.disabled).toBe(true)
  expect(container.textContent).toContain('设置已变更')
  React.act(() => { field<HTMLButtonElement>('button[name="reloadCursorDelegation"]').click() })
  expect(field<HTMLInputElement>('input[name="cursorDelegationEnabled"]').checked).toBe(false)
})

it('宿主只支持普通 set 时，委派设置可查看但不可写入', async () => {
  const set = vi.fn()
  const scope = { set, unset: async () => true }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === CURSOR_DELEGATION_PREFS_PATH
    ? Response.json({ enabled: false, permissionMode: 'edit', sessionContinuity: 'auto' })
    : Response.json({ schemaVersion: 1, configured: false, status: '未配置', sdkVersion: null })))
  await React.act(async () => { root.render(<CursorDelegationSettings t={t} scope={scope} />) })
  const checkbox = field<HTMLInputElement>('input[name="cursorDelegationEnabled"]')
  expect(checkbox.disabled).toBe(true)
  expect(container.textContent).toContain('不支持写入')
  React.act(() => { field<HTMLButtonElement>('button[name="saveCursorDelegation"]').click() })
  expect(set).not.toHaveBeenCalled()
})

it.each(['响应头', '响应体'])('兼容模式查询的%s挂起时，超时后可重试且忽略迟到的设置', async (stalled) => {
  vi.useFakeTimers()
  const oldReply = Promise.withResolvers<Response>()
  const oldBody = Promise.withResolvers<unknown>()
  const oldPrefs = { enabled: true, permissionMode: 'full', sessionContinuity: 'off' }
  const response = Response.json(oldPrefs)
  const readBody = vi.spyOn(response, 'json').mockReturnValue(oldBody.promise)
  const prefs = vi.fn(async (_init?: RequestInit) => Response.json({
    enabled: false, permissionMode: 'edit', sessionContinuity: 'auto',
  })).mockImplementationOnce(() => oldReply.promise)
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => path === CURSOR_DELEGATION_PREFS_PATH
    ? prefs(init)
    : Response.json({ schemaVersion: 1, configured: false, status: '未配置', sdkVersion: null })))
  await React.act(async () => { root.render(<CursorDelegationSettings t={t} scope={undefined} />) })
  const form = field<HTMLFormElement>('.dsm-cursor-delegation')
  expect(form.getAttribute('aria-busy')).toBe('true')

  await React.act(async () => {
    await vi.advanceTimersByTimeAsync(4_000)
    if (stalled === '响应体') {
      oldReply.resolve(response)
    }
  })
  if (stalled === '响应体') {
    expect(readBody).toHaveBeenCalledOnce()
  }
  expect(form.getAttribute('aria-busy')).toBe('true')
  await React.act(async () => { await vi.advanceTimersByTimeAsync(1_000) })

  expect(form.getAttribute('aria-busy')).toBe('false')
  expect(form.textContent).toContain(zh['delegation.unavailable'])
  expect(prefs.mock.calls[0]?.[0]?.signal?.aborted).toBe(true)
  expect(prefs).toHaveBeenCalledOnce()

  const retry = field<HTMLButtonElement>('.dsm-cursor-delegation button[type="button"]')
  expect(retry.textContent).toBe(zh['delegation.retry'])
  await React.act(async () => { retry.click() })
  const select = field<HTMLSelectElement>('select[name="cursorDelegationMode"]')
  expect(select.value).toBe('edit')
  expect(select.disabled).toBe(true)

  await React.act(async () => {
    oldReply.resolve(response)
    oldBody.resolve(oldPrefs)
  })
  expect(select.value).toBe('edit')
  expect(prefs).toHaveBeenCalledTimes(2)
})
