// @vitest-environment jsdom

import { Context } from '@deepseek-ai/cordis'
import type { SlotCore as SlotCoreType } from '@deepseek-ai/dsh-client-ui-slots/client'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo } from '@deepseek-ai/dsh-llm'
import { act } from 'react'
import type { ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCursorAdapter } from '../src/adapter.ts'
import { apply } from '../src/client/index.tsx'
import type { CursorClientContext } from '../src/client/index.tsx'
import { CURSOR_MODEL_LABEL_PRIORITY, CURSOR_MODEL_LABEL_SLOT } from '../src/client/CursorModelLabel.tsx'
import type { CursorModelLabelProps } from '../src/client/CursorModelLabel.tsx'
import { ForeignModelLabel } from '../src/client/host-badge.tsx'
import type { Translate } from '../src/client/locales.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

// 0.3 的包根只导出宿主 apply。用浏览器工厂读取实际 SlotCore，避免测试自造槽位排序。
async function loadSlotCore(): Promise<typeof SlotCoreType> {
  let core: typeof SlotCoreType | undefined
  vi.stubGlobal('__ModuleLoader__', {
    load(bundle: { id: string, factory: () => { SlotCore: typeof SlotCoreType } }) {
      if (bundle.id === '@deepseek-ai/dsh-client-ui-slots') core = bundle.factory().SlotCore
    },
  })
  try {
    await import('@deepseek-ai/dsh-client-ui-slots/client')
    if (core === undefined) throw new Error('未加载 DSH 客户端槽位')
    return core
  } finally {
    vi.unstubAllGlobals()
  }
}

const SlotCore = await loadSlotCore()
const releases: Array<() => void> = []

/** 对照 WorkBuddy 5.34.3 的外来行契约：只读目录 badge，不调用其他注册者。 */
function CatalogBadgeLabel(props: CursorModelLabelProps): ReactElement {
  return <span data-catalog-label><ForeignModelLabel {...props} /></span>
}

interface DynamicRegistration {
  name: string
  priority?: number
  locale?: string
  id?: string
  children?: Record<string, { kind: 'single' | 'list', scope: 'root' | 'session', inline?: boolean }>
}

function mountedLabels(order: 'cursor-first' | 'catalog-first') {
  const core = new SlotCore()
  // 按宿主动态槽位协议装配多个插件；实际选中、排序和清理由 SlotCore 执行。
  const register = core.register.bind(core) as (options: DynamicRegistration, component: unknown) => () => void
  const disposeParent = register({
    name: 'root',
    children: {
      [CURSOR_MODEL_LABEL_SLOT]: { kind: 'single', scope: 'session', inline: true },
      'settings.section': { kind: 'list', scope: 'root' },
      'conversation.composer.dock': { kind: 'list', scope: 'root' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
    },
  }, () => null)
  releases.push(disposeParent)
  const bindLocale = (namespace = 'settings.cursor'): Translate => key => {
    if (key === 'locale.id') return namespace === 'settings.foreign' ? 'foreign-locale' : 'zh'
    if (key === 'model.capsule') return 'Cursor'
    return key
  }
  const mountCursor = (): (() => void) => {
    const effects: Array<() => void> = []
    const client = {
      slots: {
        entries: (name: string) => core.entries(name),
        spec: (name: string) => core.specDynamic(name),
        inject(name: string, factory: () => (() => void) | void) {
          // 本夹具先声明所有父席位，inject 无需等待挂载。
          if (core.specDynamic(name) === undefined) throw new Error('槽位尚未声明')
          return factory()
        },
        register,
      },
      locale: { register: () => () => {}, bind: bindLocale },
      get: (name: string) => name === 'modules' ? { activeRecords() {}, subscribeModules() {} } : undefined,
      effect(run: () => (() => void) | void): () => void {
        const dispose = run()
        if (dispose !== undefined) effects.push(dispose)
        return () => {}
      },
    }
    // 仅替换 Cordis 依赖面，运行实际 Cursor 客户端 apply 与 effect disposer。
    apply(client as unknown as CursorClientContext)
    expect(document.querySelector('style[data-plugin-css="card"]')).toBeNull()
    const dispose = (): void => {
      for (const release of effects.splice(0).reverse()) release()
    }
    releases.push(dispose)
    return dispose
  }
  const mountCatalog = (): (() => void) => {
    const dispose = register({ name: CURSOR_MODEL_LABEL_SLOT, priority: -105 }, CatalogBadgeLabel)
    releases.push(dispose)
    return dispose
  }
  let disposeCursor: () => void
  let disposeCatalog: () => void
  if (order === 'cursor-first') {
    disposeCursor = mountCursor()
    disposeCatalog = mountCatalog()
  } else {
    disposeCatalog = mountCatalog()
    disposeCursor = mountCursor()
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  releases.push(() => {
    act(() => { root.unmount() })
    container.remove()
  })
  const render = (model: LlmModelInfo, placement = 'menu'): void => {
    const winner = core.entriesOfSlot(CURSOR_MODEL_LABEL_SLOT)[0]
    if (winner === undefined || typeof winner.component !== 'function') throw new Error('模型标签没有注册者')
    const Label = winner.component as (props: CursorModelLabelProps) => ReactElement
    act(() => { root.render(<Label provider={{ id: model.provider }} model={model} placement={placement} t={bindLocale()} />) })
  }
  return { core, register, container, render, mountCursor, mountCatalog, disposeCursor, disposeCatalog }
}

function cursorCatalog() {
  let names = ['Default', 'Aux']
  const adapter = createCursorAdapter({
    shim: {
      baseUrl: 'http://127.0.0.1:9',
      secret: 'fixture-loopback-token',
      identitySignal: new AbortController().signal,
      captureAdapterRequest: () => { throw new Error('标签测试不得发送模型请求') },
    },
    models: () => names.map((name, index) => ({ id: index === 0 ? 'default' : 'aux', name, contextTokens: 200_000 })),
  })
  const runtime = new LlmRuntime(new Context())
  const release = runtime.registerAdapter(['cursor'], adapter)
  releases.push(release)
  return {
    models: () => runtime.listModels('cursor'),
    refresh: () => {
      names = ['Default refreshed', 'Aux refreshed']
      release.replace(['cursor'])
    },
    adapter,
  }
}

function assertCursorRow(container: HTMLElement, name: string): void {
  expect(container.textContent).toContain(name)
  const chips = container.querySelectorAll('.dsm-cursor-model-capsule, .dsm-cursor-model-host-badge')
  expect(Array.from(chips, chip => chip.textContent)).toEqual(['Cursor'])
}

describe('模型目录胶囊与槽位共存', () => {
  beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
  afterEach(() => {
    try {
      for (const dispose of releases.splice(0).reverse()) dispose()
      document.head.querySelectorAll('style[data-plugin="dsh-cursor-connect"]').forEach(style => style.remove())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['cursor-first', 'catalog-first'] as const)('%s：目录消费者先渲染时，切换、刷新、重新挂载仍有 Cursor 胶囊', async order => {
    const view = mountedLabels(order)
    const catalog = cursorCatalog()
    expect(CURSOR_MODEL_LABEL_PRIORITY).toBe(-103)
    expect(view.core.entriesOfSlot(CURSOR_MODEL_LABEL_SLOT)[0]?.component).toBe(CatalogBadgeLabel)
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(2)
    for (const model of await catalog.models()) {
      view.render(model)
      assertCursorRow(view.container, model.name)
      view.render(model, 'trigger')
      assertCursorRow(view.container, model.name)
    }
    catalog.refresh()
    const [refreshed] = await catalog.models()
    if (refreshed === undefined) throw new Error('目录为空')
    view.render(refreshed)
    assertCursorRow(view.container, 'Default refreshed')

    view.disposeCatalog()
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(1)
    view.render(refreshed)
    expect(view.container.querySelector('[data-catalog-label]')).toBeNull()
    assertCursorRow(view.container, refreshed.name)
    view.mountCatalog()
    view.render(refreshed)
    assertCursorRow(view.container, refreshed.name)

    view.disposeCursor()
    view.disposeCursor()
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(1)
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)[0]?.component).toBe(CatalogBadgeLabel)
    view.mountCursor()
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(2)
    view.render(refreshed)
    assertCursorRow(view.container, refreshed.name)
  })

  it('目录刷新不共享可变 badge，胶囊不进入精确模型解析', async () => {
    const catalog = cursorCatalog()
    const [first] = await catalog.models()
    expect(first?.badge).toEqual({ text: 'Cursor', tone: 'neutral' })
    if (first?.badge === undefined) throw new Error('缺少目录胶囊')
    first.badge.text = 'modified by consumer'
    catalog.refresh()
    const [again] = await catalog.models()
    expect(again?.name).toBe('Default refreshed')
    expect(again?.badge).toEqual({ text: 'Cursor', tone: 'neutral' })
    expect(await catalog.adapter.resolveModel('cursor', 'default')).not.toHaveProperty('badge')
  })

  it('Cursor 作为槽位选中者时仍委托其他 provider，卸载只清理自己的注册', async () => {
    const view = mountedLabels('catalog-first')
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(2)
    view.disposeCatalog()
    const foreign = (props: CursorModelLabelProps): ReactElement => (
      <span data-foreign>{props.model.name}<span>{props.t?.('locale.id')}</span></span>
    )
    const releaseForeign = view.register({ name: CURSOR_MODEL_LABEL_SLOT, priority: -102, locale: 'settings.foreign' }, foreign)
    releases.push(releaseForeign)
    const model: LlmModelInfo = { provider: 'foreign', id: 'foreign-model', name: 'Foreign', badge: { text: 'Original badge', tone: 'success' } }
    view.render(model)
    expect(view.container.querySelector('[data-foreign]')?.textContent).toBe('Foreignforeign-locale')
    expect(view.container.textContent).not.toContain('Cursor')
    view.disposeCursor()
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(1)
    expect(view.core.entriesOfSlot(CURSOR_MODEL_LABEL_SLOT)[0]?.component).toBe(foreign)
    releaseForeign()
    expect(view.core.entries(CURSOR_MODEL_LABEL_SLOT)).toHaveLength(0)
  })
})
