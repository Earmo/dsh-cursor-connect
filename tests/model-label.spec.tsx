// @vitest-environment jsdom
import * as React from 'react'
import { act as actFromReact } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { createCursorModelLabel, CURSOR_MODEL_LABEL_PRIORITY } from '../src/client/CursorModelLabel.tsx'
import type { CursorModelLabelProps, CursorModelLabelSlots, ModelLabelEntry } from '../src/client/CursorModelLabel.tsx'
import { zh } from '../src/client/locales.ts'
import type { CursorSettingsKey } from '../src/client/locales.ts'
import {
  declaredSlotKind,
  modelLabelSeats,
  registerModelLabelSeats,
} from '../src/client/model-label-seat.ts'

const act: typeof actFromReact = ((React as unknown as { act?: typeof actFromReact }).act
  ?? actFromReact) as typeof actFromReact

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t = (key: CursorSettingsKey): string => zh[key]

const retainedViews: Array<{ container: HTMLDivElement, root: Root }> = []
const releasedRoots = new WeakSet<Root>()

function retainView(view: { container: HTMLDivElement, root: Root }): { container: HTMLDivElement, root: Root } {
  retainedViews.push(view)
  return view
}

function releaseView(view: { container: HTMLDivElement, root: Root }): void {
  if (!releasedRoots.has(view.root)) {
    releasedRoots.add(view.root)
    act(() => { view.root.unmount() })
  }
  view.container.remove()
}

function renderLabel(
  slots: CursorModelLabelSlots,
  props: CursorModelLabelProps,
): { container: HTMLDivElement, root: Root } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const Label = createCursorModelLabel(slots)
  act(() => { root.render(<Label {...props} />) })
  return retainView({ container, root })
}

describe('模型标签槽', () => {
  afterEach(() => {
    for (const view of retainedViews.splice(0)) releaseView(view)
  })

  it('本插件的行画名字和胶囊', () => {
    const view = renderLabel({ entries: () => [] }, {
      provider: { id: 'cursor' },
      model: { id: 'default', name: 'Default' },
      placement: 'menu',
      t,
    })
    expect(view.container.querySelector('.dsm-cursor-model-capsule')?.textContent).toBe('Cursor')
    expect(view.container.textContent).toContain('Default')
  })

  it('外来行交给账本里的下一个注册者', () => {
    const foreign = (props: CursorModelLabelProps): React.ReactElement => <span data-foreign="1">{props.t?.('locale.id')} {props.model.name}</span>
    const slots: CursorModelLabelSlots = {
      entries: () => [{ component: foreign, locale: 'settings.other' }],
      bindLocale: () => (key) => key === 'locale.id' ? 'other-locale' : key,
    }
    const view = renderLabel(slots, {
      provider: { id: 'qoder' },
      model: { id: 'qmodel', name: 'Qwen' },
      placement: 'menu',
      t,
    })
    expect(view.container.querySelector('[data-foreign]')?.textContent).toBe('other-locale Qwen')
  })

  it('交不出去时，触发器把胶囊放在名字前，菜单放在名字后', () => {
    const badge = { text: { zh: '免费', en: 'Free' }, tone: 'success' }
    const trigger = renderLabel({ entries: () => [] }, {
      provider: { id: 'qoder' },
      model: { id: 'qmodel', name: 'Qwen', badge },
      placement: 'trigger',
      t,
    })
    expect(trigger.container.textContent).toBe('免费 Qwen')
    const menu = renderLabel({ entries: () => [] as ModelLabelEntry[] }, {
      provider: { id: 'qoder' },
      model: { id: 'qmodel', name: 'Qwen', badge },
      placement: 'menu',
      t,
    })
    expect(menu.container.textContent).toBe('Qwen 免费')
  })

  it('读不懂的胶囊只留下名字', () => {
    const view = renderLabel({ entries: () => [] }, {
      provider: { id: 'qoder' },
      model: { id: 'qmodel', name: 'Qwen', badge: { tone: 'info' } },
      placement: 'menu',
      t,
    })
    expect(view.container.textContent).toBe('Qwen')
  })

  it('和会把行交回来的插件共存时，第三方行停在名字和原胶囊', () => {
    expect(CURSOR_MODEL_LABEL_PRIORITY).toBeLessThan(-102)
    expect([-101, -102]).not.toContain(CURSOR_MODEL_LABEL_PRIORITY)
    let label: (props: CursorModelLabelProps) => React.ReactElement = () => <span />
    const qoder = (props: CursorModelLabelProps): React.ReactElement => {
      if (props.provider.id === 'qoder') return <span data-qoder="1">{props.model.name}</span>
      const next = slots.entries('conversation.input.model.label')
        .filter(entry => entry.component !== qoder && typeof entry.component === 'function')
      const other = next[0]
      if (other === undefined || typeof other.component !== 'function') return <span>{props.model.name}</span>
      const Other = other.component as (incoming: CursorModelLabelProps) => React.ReactElement
      return <Other {...props} />
    }
    const slots: CursorModelLabelSlots = {
      entries: () => [
        { component: label },
        { component: qoder, locale: 'settings.qoder' },
      ],
      bindLocale: () => t,
    }
    label = createCursorModelLabel(slots)
    const Label = label
    const mount = (props: CursorModelLabelProps): { container: HTMLDivElement, root: Root } => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      act(() => { root.render(<Label {...props} />) })
      return retainView({ container: host, root })
    }
    const third = mount({
      provider: { id: 'openai' },
      model: { id: 'gpt', name: 'GPT', badge: { text: { zh: '外部', en: 'External' }, tone: 'info' } },
      placement: 'menu',
      t,
    })
    expect(third.container.querySelector('[data-qoder]')).toBeNull()
    expect(third.container.textContent).toBe('GPT 外部')
    const own = mount({
      provider: { id: 'qoder' },
      model: { id: 'qmodel', name: 'Qwen' },
      placement: 'menu',
      t,
    })
    expect(own.container.querySelector('[data-qoder]')?.textContent).toBe('Qwen')
    const cursor = mount({
      provider: { id: 'cursor' },
      model: { id: 'default', name: 'Default' },
      placement: 'menu',
      t,
    })
    expect(cursor.container.querySelector('.dsm-cursor-model-capsule')?.textContent).toBe('Cursor')
  })

  it('Qoder 和 Trae 同时在场时，各自的行仍交给自己', () => {
    let label: (props: CursorModelLabelProps) => React.ReactElement = () => <span />
    const trae = (props: CursorModelLabelProps): React.ReactElement => (
      <span data-trae="1">{props.model.name}</span>
    )
    const qoder = (props: CursorModelLabelProps): React.ReactElement => {
      if (props.provider.id === 'qoder') return <span data-qoder="1">{props.model.name}</span>
      const next = slots.entries('conversation.input.model.label')
        .filter(entry => entry.component !== qoder && typeof entry.component === 'function')
      const other = next[0]
      if (other === undefined || typeof other.component !== 'function') return <span>{props.model.name}</span>
      const Other = other.component as (incoming: CursorModelLabelProps) => React.ReactElement
      return <Other {...props} />
    }
    const slots: CursorModelLabelSlots = {
      entries: () => [
        { component: label },
        { component: trae, locale: 'settings.trae' },
        { component: qoder, locale: 'settings.qoder' },
      ],
      bindLocale: () => t,
    }
    label = createCursorModelLabel(slots)
    const Label = label
    const mount = (props: CursorModelLabelProps): { container: HTMLDivElement, root: Root } => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      act(() => { root.render(<Label {...props} />) })
      return retainView({ container: host, root })
    }
    const qoderRow = mount({
      provider: { id: 'qoder' },
      model: { id: 'qmodel', name: 'Qwen' },
      placement: 'menu',
      t,
    })
    expect(qoderRow.container.querySelector('[data-qoder]')?.textContent).toBe('Qwen')
    expect(qoderRow.container.querySelector('[data-trae]')).toBeNull()
    const traeRow = mount({
      provider: { id: 'trae' },
      model: { id: 'tmodel', name: 'Trae' },
      placement: 'menu',
      t,
    })
    expect(traeRow.container.querySelector('[data-trae]')?.textContent).toBe('Trae')
    const other = mount({
      provider: { id: 'openai' },
      model: { id: 'gpt', name: 'GPT', badge: { text: { zh: '外部', en: 'External' }, tone: 'info' } },
      placement: 'menu',
      t,
    })
    expect(other.container.querySelector('[data-qoder]')).toBeNull()
    expect(other.container.textContent).toBe('GPT')
  })

  it('席位按槽的 kind 决定，注册失败会回滚', () => {
    expect(CURSOR_MODEL_LABEL_PRIORITY).toBe(-103)
    expect(modelLabelSeats({
      name: 'conversation.input.model.label',
      kind: 'single',
      providerIds: ['cursor'],
      priority: -101,
    })).toEqual([{ name: 'conversation.input.model.label', priority: -101 }])
    expect(modelLabelSeats({
      name: 'conversation.input.model.label',
      kind: 'keyed',
      providerIds: ['cursor'],
      priority: -101,
    })).toEqual([{ name: 'conversation.input.model.label', key: 'cursor', priority: -101 }])
    expect(modelLabelSeats({
      name: 'conversation.input.model.label',
      kind: 'list',
      providerIds: ['cursor'],
      priority: -101,
    })).toEqual([])
    expect(declaredSlotKind({ spec: () => ({ kind: 'keyed' }) }, 'conversation.input.model.label')).toBe('keyed')
    expect(declaredSlotKind({ spec: () => { throw new Error('not ready') } }, 'slot')).toBeUndefined()
    const claimed: string[] = []
    expect(() => registerModelLabelSeats([
      { name: 'conversation.input.model.label', priority: -101 },
      { name: 'conversation.input.model.label', key: 'cursor', priority: -101 },
    ], (seat) => {
      if (seat.key === 'cursor') throw new Error('taken')
      const name = seat.key ?? 'single'
      claimed.push(name)
      return () => { claimed.splice(claimed.indexOf(name), 1) }
    })).toThrow('taken')
    expect(claimed).toEqual([])
  })
})
