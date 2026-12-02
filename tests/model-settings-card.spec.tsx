// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CursorListedModel } from '../src/chat-runtime.ts'
import { CursorCard } from '../src/client/CursorCard.tsx'
import { CursorSettingsCard } from '../src/client/CursorSettingsCard.tsx'
import { zh, type Translate } from '../src/client/locales.ts'
import {
  buildSelection,
  draftFromRows,
  emptyModelSettings,
  modelsDto,
  runtimeModels,
  settingsFromDraft,
  type CursorModelSettings,
} from '../src/model-derive.ts'
import {
  CURSOR_MODELS_PATH,
  CURSOR_MODELS_SAVE_PATH,
  CURSOR_STATUS_PATH,
  parseCursorModelDraft,
  type CursorModelDraft,
  type CursorStatusDto,
} from '../src/status-paths.ts'
import { thinkingWithMaxFast, variantOnlyThinkingModel } from './model-parameter-fixtures.ts'

const t: Translate = key => zh[key]

const contextThinkingModel: CursorListedModel = {
  id: 'default',
  parameters: [
    { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
    { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] },
  ],
  variants: [
    { isDefault: true, params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'low' }] },
    { params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'low' }] },
    { params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }] },
    { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'high' }] },
  ],
}

describe('设置卡片的思考档位', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  function getControl<T extends HTMLElement>(selector: string): T {
    const control = container.querySelector<T>(selector)
    if (control === null) throw new Error(`缺少控件：${selector}`)
    return control
  }

  function thinkingOptions(): string[] {
    const choices = container.querySelectorAll<HTMLOptionElement>('select[name="thinking:default"] option:not(:disabled)')
    return Array.from(choices, option => option.value)
  }

  function saveButton(): HTMLButtonElement {
    return getControl<HTMLButtonElement>(`form[action="${CURSOR_MODELS_SAVE_PATH}"] button[type="submit"]`)
  }

  async function choose(name: string, value: string): Promise<void> {
    const select = getControl<HTMLSelectElement>(`select[name="${name}:default"]`)
    await act(async () => {
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  async function openSettingsCard(
    listed: readonly CursorListedModel[],
    initial = emptyModelSettings(),
  ): Promise<{ saves: CursorModelDraft[], readSettings: () => CursorModelSettings }> {
    let settings = initial
    const saves: CursorModelDraft[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === CURSOR_STATUS_PATH) {
        return Response.json({
          schemaVersion: 1,
          configured: true,
          status: '已配置',
          sdkVersion: null,
        } satisfies CursorStatusDto)
      }
      if (path === CURSOR_MODELS_SAVE_PATH) {
        const saved = typeof init?.body === 'string' ? parseCursorModelDraft(JSON.parse(init.body)) : undefined
        if (saved === undefined || init?.method !== 'POST') return new Response(null, { status: 400 })
        saves.push(saved)
        settings = settingsFromDraft(saved)
        return Response.json(modelsDto(listed, settings, 'ok'))
      }
      if (path === CURSOR_MODELS_PATH) return Response.json(modelsDto(listed, settings, 'ok'))
      return new Response(null, { status: 404 })
    })
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    return { saves, readSettings: () => settings }
  }

  it.each([{}, { default: '1m' }] as const)('Max 关闭时，1m 上下文不列出 high（已保存上下文：%j）', (contextByModel) => {
    const models = modelsDto([contextThinkingModel], { ...emptyModelSettings(), contextByModel }, 'ok')
    act(() => {
      root.render(<CursorCard t={t} showModels models={models} modelDraft={draftFromRows(models.models)} />)
    })
    expect(thinkingOptions()).toEqual(['', 'low'])
  })

  it.each([false, true])('变体没有声明 1m/high 时不提供该档位（Max：%s）', async maxOn => {
    const { saves, readSettings } = await openSettingsCard([variantOnlyThinkingModel])
    const max = getControl<HTMLInputElement>('input[name="max:default"]')
    if (maxOn) await act(async () => { max.click() })
    expect(max.checked).toBe(maxOn)
    expect(thinkingOptions()).toEqual(['', 'low'])

    await choose('context', '200k')
    expect(thinkingOptions()).toEqual(['', 'high'])
    await choose('thinking', 'high')
    expect(saves).toEqual([])
    await act(async () => { saveButton().click() })
    expect(saves[0]).toMatchObject({
      contextByModel: { default: '200k' },
      thinkingByModel: { default: 'high' },
      maxModeModelIds: maxOn ? ['default'] : [],
    })
    expect(buildSelection(variantOnlyThinkingModel, readSettings()).params).toEqual([
      { id: 'context', value: '200k' }, { id: 'effort', value: 'high' },
    ])

    await choose('context', '')
    expect(thinkingOptions()).toEqual(['', 'low'])
    expect(getControl<HTMLSelectElement>('select[name="thinking:default"]').value).toBe('')
    expect(saves).toHaveLength(1)
    await act(async () => { saveButton().click() })
    expect(saves[1]).toMatchObject({ contextByModel: {}, thinkingByModel: {} })
    expect(buildSelection(variantOnlyThinkingModel, readSettings()).params).toEqual([
      { id: 'context', value: '1m' }, { id: 'effort', value: 'low' },
    ])
  })

  it('恢复跟随默认时显示当前上下文实际使用的思考档位', async () => {
    const { saves, readSettings } = await openSettingsCard([variantOnlyThinkingModel], {
      ...emptyModelSettings(),
      contextByModel: { default: '200k' },
      thinkingByModel: { default: 'high' },
    })
    await choose('thinking', '')
    const selected = getControl<HTMLOptionElement>('select[name="thinking:default"] option:checked')
    expect(selected.textContent).toBe(zh['models.followDefaultNamed'].replace('{value}', 'high'))
    expect(saves).toEqual([])
    await act(async () => { saveButton().click() })
    expect(saves[0]?.thinkingByModel).toEqual({})
    expect(buildSelection(variantOnlyThinkingModel, readSettings()).params).toEqual([
      { id: 'context', value: '200k' }, { id: 'effort', value: 'high' },
    ])
  })

  it('不适用的默认 fast 不会挡住已声明的思考组合，显式选择仍参与校验', async () => {
    const model: CursorListedModel = {
      id: 'default',
      variants: [
        { isDefault: true, params: [
          { id: 'context', value: '1m' }, { id: 'effort', value: 'low' }, { id: 'fast', value: 'off' },
        ] },
        { params: [
          { id: 'context', value: '200k' }, { id: 'effort', value: 'high' }, { id: 'fast', value: 'on' },
        ] },
      ],
    }
    const { saves, readSettings } = await openSettingsCard([model])
    expect(thinkingOptions()).toEqual(['', 'low'])

    await choose('context', '200k')
    expect(thinkingOptions()).toEqual(['', 'high'])
    expect(getControl<HTMLOptionElement>('select[name="fast:default"] option:checked').textContent).toBe(zh['models.followDefault'])
    await choose('fast', 'off')
    expect(thinkingOptions()).toEqual([])
    await choose('fast', '')
    expect(thinkingOptions()).toEqual(['', 'high'])
    expect(saves).toEqual([])
    await act(async () => { saveButton().click() })
    expect(saves[0]).toMatchObject({ contextByModel: { default: '200k' }, thinkingByModel: {}, paramsByModel: {} })
    const expected = [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }]
    expect(buildSelection(model, readSettings()).params).toEqual(expected)
    const stale = { ...readSettings(), paramsByModel: { default: { fast: 'removed' } } }
    expect(buildSelection(model, stale).params).toEqual(expected)
  })

  it('没有对应变体时仍可使用独立声明的参数取值', async () => {
    const model: CursorListedModel = {
      ...variantOnlyThinkingModel,
      parameters: [
        { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
        { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] },
      ],
    }
    const { saves, readSettings } = await openSettingsCard([model])
    expect(thinkingOptions()).toEqual(['', 'low', 'high'])
    await choose('thinking', 'high')
    await act(async () => { saveButton().click() })
    expect(saves[0]?.thinkingByModel).toEqual({ default: 'high' })
    expect(buildSelection(model, readSettings())).toEqual({
      id: 'default', params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'high' }],
    })
  })

  it('已保存的 fast 不再可用时可明确恢复默认，保存前保持草稿', async () => {
    const { saves, readSettings } = await openSettingsCard([thinkingWithMaxFast], {
      ...emptyModelSettings(),
      paramsByModel: { default: { fast: 'on' } },
    })
    const selected = getControl<HTMLOptionElement>('select[name="fast:default"] option:checked')
    expect(selected.disabled).toBe(true)
    expect(thinkingOptions()).toEqual([])
    expect(saveButton().disabled).toBe(true)

    await choose('fast', '')
    expect(thinkingOptions()).toEqual(['', 'low', 'high'])
    expect(saves).toEqual([])
    await act(async () => { saveButton().click() })
    expect(saves[0]?.paramsByModel).toEqual({})
    expect(buildSelection(thinkingWithMaxFast, readSettings(), 'high')).toEqual({
      id: 'default', params: [{ id: 'effort', value: 'high' }, { id: 'fast', value: 'off' }],
    })
  })

  it('切换 fast 后移除失效档位，运行时也不再提供该档位', async () => {
    const model: CursorListedModel = {
      id: 'default',
      parameters: [
        { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] },
        { id: 'fast', values: [{ value: 'off' }, { value: 'on' }] },
      ],
      variants: [
        { isDefault: true, params: [{ id: 'effort', value: 'low' }, { id: 'fast', value: 'off' }] },
        { params: [{ id: 'effort', value: 'low' }, { id: 'fast', value: 'on' }] },
        { params: [{ id: 'effort', value: 'high' }, { id: 'fast', value: 'off' }] },
        { isMaxMode: true, params: [{ id: 'effort', value: 'high' }, { id: 'fast', value: 'on' }] },
      ],
    }
    const { saves, readSettings } = await openSettingsCard([model], {
      ...emptyModelSettings(),
      thinkingByModel: { default: 'high' },
    })
    expect(thinkingOptions()).toEqual(['', 'low', 'high'])
    expect(getControl<HTMLSelectElement>('select[name="thinking:default"]').value).toBe('high')
    await choose('fast', 'on')
    expect(thinkingOptions()).toEqual(['', 'low'])
    await act(async () => { saveButton().click() })
    expect(saves[0]).toMatchObject({ paramsByModel: { default: { fast: 'on' } } })
    expect(saves[0]?.thinkingByModel).toEqual({})
    expect(runtimeModels([model], readSettings())[0]?.thinkingLevelMap).toMatchObject({ low: 'low', high: null })
  })

  it.each([{}, { default: '1m' }] as const)('思考档位不会绕过当前上下文来满足 fast（已保存上下文：%j）', (contextByModel) => {
    const variant = (context: string, effort: string, fast: string): { params: { id: string, value: string }[] } => ({
      params: [{ id: 'context', value: context }, { id: 'effort', value: effort }, { id: 'fast', value: fast }],
    })
    const model: CursorListedModel = {
      id: 'default',
      variants: [
        { ...variant('1m', 'low', 'off'), isDefault: true },
        variant('1m', 'low', 'on'),
        variant('1m', 'high', 'off'),
        variant('200k', 'high', 'on'),
        { ...variant('1m', 'high', 'on'), isMaxMode: true },
      ],
    }
    const settings = { ...emptyModelSettings(), contextByModel, paramsByModel: { default: { fast: 'on' } } }
    const models = modelsDto([model], settings, 'ok')
    act(() => {
      root.render(<CursorCard t={t} showModels models={models} modelDraft={draftFromRows(models.models)} />)
    })
    expect(thinkingOptions()).toEqual(['', 'low'])
    expect(runtimeModels([model], settings)[0]?.thinkingLevelMap).toMatchObject({ low: 'low', high: null })
    const attempted = buildSelection(model, settings, 'high')
    expect(attempted.params).toContainEqual({ id: 'context', value: '1m' })
    expect(attempted.omittedParamIds).toContain('fast')
  })

  it('已保存的档位失效后，可以改回跟随默认并保存', async () => {
    const { saves } = await openSettingsCard([contextThinkingModel], {
      ...emptyModelSettings(),
      thinkingByModel: { default: 'high' },
    })
    expect(thinkingOptions()).toEqual(['', 'low'])
    expect(getControl<HTMLOptionElement>('select[name="thinking:default"] option:checked').disabled).toBe(true)
    expect(saveButton().disabled).toBe(true)
    await choose('thinking', '')
    await act(async () => { saveButton().click() })
    expect(saves).toHaveLength(1)
    expect(saves[0]?.thinkingByModel).toEqual({})
  })

  it.each(['关闭 Max', '切换上下文'] as const)('%s 后不会提交已失效的 high', async (action) => {
    const listed = [contextThinkingModel, { id: 'other', variants: [{ isDefault: true, params: [] }] }]
    const { saves, readSettings } = await openSettingsCard(listed)
    const max = getControl<HTMLInputElement>('input[name="max:default"]')
    const save = saveButton()
    expect(max.checked).toBe(false)
    expect(thinkingOptions()).toEqual(['', 'low'])
    expect(runtimeModels(listed, readSettings())[0]?.thinkingLevelMap).toMatchObject({ low: 'low', high: null })

    const isMaxChange = action === '关闭 Max'
    const firstContext = isMaxChange ? '1m' : '200k'
    if (isMaxChange) await act(async () => { max.click() })
    await choose('context', firstContext)
    expect(thinkingOptions()).toEqual(['', 'low', 'high'])
    await choose('thinking', 'high')
    expect(saves).toEqual([])
    await act(async () => { save.click() })
    expect(saves).toEqual([{
      enabledModelIds: ['default'],
      contextByModel: { default: firstContext },
      thinkingByModel: { default: 'high' },
      paramsByModel: {},
      maxModeModelIds: isMaxChange ? ['default'] : [],
      imageModelIds: [],
    }])
    expect(runtimeModels(listed, readSettings())[0]?.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high' })
    expect(buildSelection(contextThinkingModel, readSettings()).params).toContainEqual({ id: 'effort', value: 'high' })

    if (isMaxChange) await act(async () => { max.click() })
    else await choose('context', '1m')
    expect(thinkingOptions()).toEqual(['', 'low'])
    expect(getControl<HTMLSelectElement>('select[name="thinking:default"]').value).toBe('')
    expect(saves).toHaveLength(1)
    await act(async () => { save.click() })
    expect(saves[1]).toMatchObject({
      enabledModelIds: ['default'],
      contextByModel: { default: '1m' },
      maxModeModelIds: [],
    })
    expect(saves[1]?.thinkingByModel).toEqual({})
    expect(buildSelection(contextThinkingModel, readSettings()).params).toContainEqual({ id: 'effort', value: 'low' })
  })
})
