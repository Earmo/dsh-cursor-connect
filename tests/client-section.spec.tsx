// @vitest-environment jsdom
import * as React from 'react'
import { act as actFromReact } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.tsx'
import type { CursorClientContext } from '../src/client/index.tsx'
import type { CursorSettingsScope } from '../src/client/settings-write.ts'
import type { Translate } from '../src/client/locales.ts'

interface ClientDouble {
  effect(run: () => (() => void) | void, label?: string): () => void
  locale: {
    register: (namespace: string, locales: unknown) => () => void
    bind: (namespace: string) => (label: string) => string
  }
  get(name: string): unknown
  slots: {
    entries?(key: string): readonly { component?: unknown, locale?: string }[]
    inject(name: string, factory: () => () => void): (() => void) | void
    register(
      options: { name?: string, inject?: () => { t: Translate, settingsScope?: CursorSettingsScope } },
      component: (props: { t: Translate, settingsScope?: CursorSettingsScope }) => React.ReactElement,
    ): () => void
  }
}

/** 客户端 Context 是 Cordis 代理。测试只提供 apply 实际调用的 effect、locale、get 和 slots。 */
function useClient(host: ClientDouble): CursorClientContext {
  return host as CursorClientContext
}

// React 19 把 act 挂在 react 导出上，当前类型声明仍从 react 子路径提供。
const act: typeof actFromReact = ((React as unknown as { act?: typeof actFromReact }).act
  ?? actFromReact) as typeof actFromReact

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('设置分区', () => {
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
    vi.unstubAllGlobals()
  })

  it.each(['dsh-cursor-connect', 'plugin:dsh-cursor-connect'])('通过宿主命名空间 %s 保存 Key，旧委派设置不显示入口', async (namespace) => {
    const key = 'crsr_example_key_0123456789abcdef'
    const scope = {
      written: new Map<string, unknown>(),
      snapshot: {
        status: 'ready', revision: 3, writable: true,
        value: { delegation: { enabled: true, permissionMode: 'full', sessionContinuity: 'auto' } },
      },
      async set(field: string, value: unknown) {
        this.written.set(field, value)
        return true
      },
      unset: async () => true,
      getSnapshot() { return this.snapshot },
      subscribe() { return () => {} },
      async mutate(edits: unknown, expectedRevision: number) {
        if (expectedRevision !== this.snapshot.revision) return false
        this.written.set('delegation', edits)
        return true
      },
    }
    let renderCard: ((props: { t: Translate, settingsScope?: CursorSettingsScope }) => React.ReactElement) | undefined
    let injected: (() => { t: Translate, settingsScope?: CursorSettingsScope }) | undefined
    const forms = {
      scope,
      whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void) {
        if (this.scope !== scope) throw new Error('missing configForms receiver')
        const served = new Set([namespace])
        return namespaces.some(name => served.has(name)) ? register(served) : () => {}
      },
      get(ns: string) {
        return ns === namespace ? this.scope : undefined
      },
    }
    apply(useClient({
      effect(run: () => (() => void) | void) {
        run()
        return () => {}
      },
      locale: {
        register: () => () => {},
        bind: () => (label: string) => label,
      },
      get(name: string) {
        return name === 'configForms' ? forms : undefined
      },
      slots: {
        inject(_name: string, factory: () => () => void) {
          return factory()
        },
        register(
          options: { name?: string, inject?: () => { t: Translate, settingsScope?: CursorSettingsScope } },
          component: (props: { t: Translate, settingsScope?: CursorSettingsScope }) => React.ReactElement,
        ) {
          if (options.name !== 'settings.section' || options.inject === undefined) return () => {}
          injected = options.inject
          renderCard = component
          return () => {}
        },
      },
    }))
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ error: 'save route' }, { status: 500 })
      return Response.json({
        schemaVersion: 1,
        configured: false,
        status: '未配置',
        sdkVersion: null,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const props = injected?.()
    if (renderCard === undefined || props === undefined) throw new Error('section was not registered')
    const Card = renderCard
    await act(async () => { root.render(<Card {...props} />) })
    const input = container.querySelector('input')
    const form = container.querySelector('form')
    if (input === null || form === null) throw new Error('missing form')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, key)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(scope.written.get('apiKey')).toBe(key)
    expect(container.querySelector('.dsm-cursor-delegation')).toBeNull()
    expect(container.querySelector('[name="cursorDelegationEnabled"]')).toBeNull()
    expect(scope.written.has('delegation')).toBe(false)
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes('/delegation'))).toBe(false)
    const posted = fetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'POST')
    expect(posted).toBe(false)
    expect(container.textContent).not.toContain(key)
  })

  it('宿主直接切换设置命名空间后，不再向旧作用域写入', async () => {
    let available = 'plugin:dsh-cursor-connect'
    let injected: (() => { t: Translate, settingsScope?: CursorSettingsScope }) | undefined
    const updates = new Set<() => void>()
    const writes: string[] = []
    const forms = {
      whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void) {
        let dispose: (() => void) | undefined
        const update = (): void => {
          const served = new Set([available])
          if (namespaces.some(name => served.has(name))) {
            dispose ??= register(served)
          } else {
            dispose?.()
            dispose = undefined
          }
        }
        updates.add(update)
        update()
        return () => { updates.delete(update); dispose?.() }
      },
      get(namespace: string) {
        if (namespace !== available) return undefined
        return { set: async () => { writes.push(namespace); return true }, unset: async () => true }
      },
    }
    apply(useClient({
      effect(run) {
        run()
        return () => {}
      },
      locale: { register: () => () => {}, bind: () => (label: string) => label },
      get: name => name === 'configForms' ? forms : undefined,
      slots: {
        inject: (_name, factory) => factory(),
        register(options) {
          if (options.name === 'settings.section') {
            injected = options.inject
          }
          return () => {}
        },
      },
    }))

    await injected?.().settingsScope?.set('apiKey', 'example')
    available = 'dsh-cursor-connect'
    for (const update of updates) {
      update()
    }
    await injected?.().settingsScope?.set('apiKey', 'another-example')
    expect(writes).toEqual(['plugin:dsh-cursor-connect', 'dsh-cursor-connect'])
  })

  it('外来模型行交给下一个标签，并绑定对方自己的语言', () => {
    let Label: ((props: {
      provider: { id: string }
      model: { id: string, name: string }
      placement: string
    }) => React.ReactElement) | undefined
    const bound: string[] = []
    apply(useClient({
      effect(run) {
        run()
        return () => {}
      },
      locale: {
        register: () => () => {},
        bind: (namespace: string) => {
          bound.push(namespace)
          return () => `ns:${namespace}`
        },
      },
      get() {
        return undefined
      },
      slots: {
        entries: () => [{
          locale: 'settings.other',
          component: (props: { t?: (key: string) => string, model: { name: string } }) => (
            <span data-foreign="1">{props.t?.('locale.id')} {props.model.name}</span>
          ),
        }],
        inject(_name: string, factory: () => () => void) {
          return factory()
        },
        register(options, component) {
          if (options.name === 'conversation.input.model.label') {
            Label = component as unknown as NonNullable<typeof Label>
          }
          return () => {}
        },
      },
    }))
    if (Label === undefined) throw new Error('label was not registered')
    const View = Label
    act(() => {
      root.render(<View provider={{ id: 'qoder' }} model={{ id: 'qmodel', name: 'Qwen' }} placement="menu" />)
    })
    expect(container.querySelector('[data-foreign]')?.textContent).toBe('ns:settings.other Qwen')
    expect(bound).toContain('settings.other')
  })

  it('卸载插件时卸下设置分区，不再重新注册', () => {
    const disposers: Array<() => void> = []
    const alive = new Map<string, number>()
    apply(useClient({
      effect(run: () => (() => void) | void) {
        const dispose = run()
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => {}
      },
      locale: {
        register: () => () => {},
        bind: () => (label: string) => label,
      },
      get() {
        return {
          whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void) {
            const served = new Set(['dsh-cursor-connect'])
            return namespaces.some(name => served.has(name)) ? register(served) : () => {}
          },
          get() {
            return { set: async () => true, unset: async () => true }
          },
        }
      },
      slots: {
        inject(_name: string, factory: () => () => void) {
          return factory()
        },
        register(options?: { name?: string }) {
          const name = options?.name ?? 'settings.section'
          alive.set(name, (alive.get(name) ?? 0) + 1)
          return () => { alive.set(name, (alive.get(name) ?? 1) - 1) }
        },
      },
    }))
    expect(alive.get('settings.section')).toBe(1)
    expect(alive.get('conversation.input.model.label')).toBe(1)
    expect(alive.has('conversation.composer.dock')).toBe(false)
    for (const dispose of [...disposers].reverse()) dispose()
    expect(alive.get('settings.section')).toBe(0)
    expect(alive.get('conversation.input.model.label')).toBe(0)
    expect(alive.has('conversation.composer.dock')).toBe(false)
  })
})
