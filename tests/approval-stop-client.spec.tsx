// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, type CursorClientContext } from '../src/client/index.tsx'

interface ApprovalStatus {
  running: boolean
  pendingInteraction?: { kind: string, key: string }
}

interface SlotProps {
  sessionId: string
  useSessionStatus<T>(select: (statuses: ReadonlyMap<string, ApprovalStatus>) => T): T
  useProjection(key: string): unknown
  useAccess(endpoint: string): boolean
}

interface RegisteredAction {
  component: ComponentType<SlotProps>
  inject(sessionId: string): object
}

const SLOT = 'conversation.session.header.utilities'
const FIRST = 'cursor-session'
const SECOND = 'other-session'
const PENDING = { running: true, pendingInteraction: { kind: 'approval', key: 'approval-1' } }

function approvalAction(cancel: () => Promise<{ ok: boolean } | void>, otherCancel = vi.fn()) {
  let action: RegisteredAction | undefined
  const scope = vi.fn((sessionId: string) => ({
    get: () => ({ cancel: sessionId === FIRST ? cancel : otherCancel }),
  }))
  apply({
    effect(run: () => (() => void) | void) { return run() },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    get: (name: string) => name === 'sessions' ? { scope } : undefined,
    slots: {
      inject(name: string, register: () => () => void) {
        if (name === SLOT) return register()
      },
      register(options: { name: string, inject: RegisteredAction['inject'] }, component: RegisteredAction['component']) {
        expect(options.name).toBe(SLOT)
        action = { component, inject: options.inject }
        return () => {}
      },
    },
  } as unknown as CursorClientContext)
  if (action === undefined) throw new Error('审批期间没有注册可见的停止操作')
  return { action, scope, otherCancel }
}

function renderAction(
  root: Root,
  action: RegisteredAction,
  status: ApprovalStatus = PENDING,
  provider = 'cursor',
  allowed = true,
  sessionId = FIRST,
): void {
  const states = new Map([[sessionId, status]])
  act(() => {
    root.render(createElement(action.component, {
      ...action.inject(sessionId),
      sessionId,
      useSessionStatus: select => select(states),
      useProjection: key => key === 'modelSelection' ? { lastUsed: { provider }, next: { provider: 'cursor' } } : undefined,
      useAccess: endpoint => endpoint === 'session/cancel' && allowed,
    }))
  })
}

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
afterEach(() => vi.unstubAllGlobals())

describe('Cursor 工具审批期间停止', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
  })

  it('在标题栏显示停止，审批关闭前只取消当前会话一次', async () => {
    const stopping = Promise.withResolvers<{ ok: boolean }>()
    const cancel = vi.fn(() => stopping.promise)
    const { action, scope, otherCancel } = approvalAction(cancel)
    renderAction(root, action)

    const button = container.querySelector('button')
    expect(button?.textContent).toBe('approval.stop')
    act(() => { button?.click() })
    expect(button?.disabled).toBe(true)
    act(() => { button?.click() })
    expect(cancel).toHaveBeenCalledOnce()
    expect(scope).toHaveBeenCalledWith(FIRST)
    expect(otherCancel).not.toHaveBeenCalled()

    await act(async () => { stopping.resolve({ ok: true }) })
    expect(button?.disabled).toBe(true)
    renderAction(root, action, { running: false })
    expect(container.querySelector('button')).toBeNull()
    renderAction(root, action, PENDING, 'cursor', true, SECOND)
    expect(container.querySelector('button')?.disabled).toBe(false)
  })

  it.each([
    [PENDING, 'deepseek', true],
    [PENDING, 'cursor', false],
    [{ running: true }, 'cursor', true],
    [{ running: true, pendingInteraction: { kind: 'question', key: 'question-1' } }, 'cursor', true],
  ] as const)('只为实际运行 Cursor 且可取消的待审批回合显示按钮', (status, provider, allowed) => {
    const cancel = vi.fn(async () => ({ ok: true }))
    const { action } = approvalAction(cancel)
    renderAction(root, action, status, provider, allowed)
    expect(container.querySelector('button')).toBeNull()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('DSH 0.3 取消成功返回 void，审批消失前保持禁用', async () => {
    const { action } = approvalAction(async () => {})
    renderAction(root, action)
    const button = container.querySelector('button')
    await act(async () => { button?.click() })
    expect(button?.disabled).toBe(true)
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it('DSH 0.3 取消抛错后允许重试', async () => {
    const { action } = approvalAction(async () => { throw new Error('cancel failed') })
    renderAction(root, action)
    const button = container.querySelector('button')
    await act(async () => { button?.click() })
    expect(button?.disabled).toBe(false)
    expect(container.querySelector('[role="status"]')?.textContent).toBe('approval.stop-failed')
  })

  it('取消被拒绝后允许再次点击', async () => {
    const cancel = vi.fn(async () => ({ ok: false }))
    const { action } = approvalAction(cancel)
    renderAction(root, action)
    const button = container.querySelector('button')
    await act(async () => { button?.click() })
    expect(container.querySelector('[role="status"]')?.textContent).toBe('approval.stop-failed')
    expect(button?.disabled).toBe(false)
    await act(async () => { button?.click() })
    expect(cancel).toHaveBeenCalledTimes(2)
  })
})
