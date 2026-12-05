import { describe, expect, it } from 'vitest'
import type { CursorListedModel } from '../src/chat-runtime.ts'
import { CursorCatalog } from '../src/catalog.ts'
import {
  buildSelection,
  draftFromRows,
  draftMaxConflict,
  emptyModelSettings,
  enabledModelIdSet,
  normalizeModelSettings,
  imageEnabledOf,
  imageVerdictOf,
  keepUnseenModelSettings,
  maxCombinationConflict,
  mergeReturningModelSettings,
  modelsDto,
  REFUSES_OFF_MODEL_IDS,
  runtimeModels,
  sameDraft,
  settingsFromDraft,
  visibleThinkingValues,
} from '../src/model-derive.ts'
import type { CursorModelSettings } from '../src/model-derive.ts'
import { isCursorModelsDto } from '../src/status-paths.ts'

function listed(id: string, extra: Partial<CursorListedModel> = {}): CursorListedModel {
  return { id, displayName: id, ...extra }
}

const composer: CursorListedModel = {
  id: 'composer-2.5',
  displayName: 'Composer 2.5',
  parameters: [
    {
      id: 'context',
      values: [
        { value: '200k', displayName: '200k' },
        { value: '1m', displayName: '1M' },
        { value: 'huge' },
      ],
    },
    { id: 'effort', values: [{ value: 'low' }, { value: 'high' }, { value: 'off' }] },
    { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true' }] },
    { id: 'thinking', values: [{ value: 'brief' }] },
  ],
  variants: [
    {
      isDefault: true,
      params: [
        { id: 'context', value: '200k' },
        { id: 'effort', value: 'low' },
        { id: 'fast', value: 'false' },
      ],
    },
    { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'true' }] },
  ],
}

describe('模型目录派生', () => {
  it('上下文只用声明档，认不出的值丢掉，没声明时用 200k', () => {
    const settings = emptyModelSettings()
    const [row] = modelsDto([composer], settings, 'ok').models
    expect(row?.context?.values.map(item => item.value)).toEqual(['200k', '1m'])
    expect(row?.context?.defaultValue).toBe('200k')
    expect(runtimeModels([composer, listed('plain')], {
      ...settings,
      selectionSaved: true,
      enabledModelIds: ['composer-2.5', 'plain'],
    }).map(model => [model.id, model.contextTokens])).toEqual([
      ['composer-2.5', 200_000],
      ['plain', 200_000],
    ])
    const selected = {
      ...settings,
      selectionSaved: true,
      enabledModelIds: ['composer-2.5'],
      contextByModel: { 'composer-2.5': '1m' },
      maxModeModelIds: ['composer-2.5'],
    }
    expect(runtimeModels([composer], selected)[0]?.contextTokens).toBe(1_000_000)
  })

  it('思考只映射声明档，空的拒绝表不删 off，写进表里的模型会删', () => {
    const values = [{ value: 'off' }, { value: 'low' }]
    expect(visibleThinkingValues('composer-2.5', values, REFUSES_OFF_MODEL_IDS).map(item => item.value)).toEqual(['off', 'low'])
    expect(visibleThinkingValues('composer-2.5', values, new Set(['composer-2.5'])).map(item => item.value)).toEqual(['low'])
    const row = modelsDto([composer], emptyModelSettings(), 'ok').models[0]
    expect(row?.thinking?.id).toBe('effort')
    expect(row?.thinking?.values.map(item => item.value)).toEqual(['low', 'high', 'off'])
    expect(row?.params.map(item => item.id)).toEqual(['fast'])
    const runtime = runtimeModels([composer], {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['composer-2.5'],
    })[0]
    expect(runtime?.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high', off: 'off', medium: null })
  })

  it.each([
    { saved: undefined, expected: 'low' },
    { saved: 'high', expected: 'high' },
    { saved: 'off', expected: 'off' },
    { saved: ' high ', expected: 'high' },
    { saved: 'missing', expected: 'low' },
  ])('运行时默认档位与发送选择一致：保存 $saved，采用 $expected', ({ saved, expected }) => {
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['composer-2.5'],
      thinkingByModel: saved === undefined ? {} : { 'composer-2.5': saved },
    }
    expect(runtimeModels([composer], settings)[0]).toHaveProperty('defaultThinkingLevel', expected)
    expect(buildSelection(composer, settings).params?.find(param => param.id === 'effort')?.value).toBe(expected)
  })

  it('非标准档位不伪造默认值，未声明思考能力的模型也不提供默认档位', () => {
    const custom = listed('custom', {
      parameters: [{ id: 'effort', values: [{ value: 'low' }, { value: 'adaptive' }] }],
      variants: [{ isDefault: true, params: [{ id: 'effort', value: 'adaptive' }] }],
    })
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['custom', 'plain'],
    }
    for (const model of runtimeModels([custom, listed('plain')], settings)) {
      expect(model).not.toHaveProperty('defaultThinkingLevel')
    }
    expect(buildSelection(custom, settings).params).toEqual([{ id: 'effort', value: 'adaptive' }])
  })

  it('不把发送时会拒绝的保存组合广告成有效默认档位', () => {
    const thinker = listed('conflict', {
      variants: [
        { isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'low' }] },
        { params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'high' }] },
      ],
    })
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['conflict'],
      contextByModel: { conflict: '200k' },
      thinkingByModel: { conflict: 'high' },
    }
    expect(buildSelection(thinker, settings).unmatchedThinkingCombination).toBe(true)
    expect(runtimeModels([thinker], settings)[0]).not.toHaveProperty('defaultThinkingLevel')
  })

  it('Max 关闭时不采用只存在于 Max 变体里的参数', () => {
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['composer-2.5'],
      contextByModel: { 'composer-2.5': '1m' },
      paramsByModel: { 'composer-2.5': { fast: 'true' } },
    }
    const closed = buildSelection(composer, settings)
    expect(closed.maxMode).toBeUndefined()
    expect(closed.params?.find(param => param.id === 'context')?.value).toBe('200k')
    expect(closed.params?.find(param => param.id === 'fast')?.value).toBe('false')
    expect(runtimeModels([composer], settings)[0]?.contextTokens).toBe(200_000)
    const opened = buildSelection(composer, { ...settings, maxModeModelIds: ['composer-2.5'] })
    expect(opened.maxMode).toBe(true)
    expect(opened.params?.find(param => param.id === 'context')?.value).toBe('1m')
    expect(opened.params?.find(param => param.id === 'fast')?.value).toBe('true')
    const row = modelsDto([composer], settings, 'ok').models[0]
    expect(row?.context?.values.find(option => option.value === '1m')?.requiresMax).toBe(true)
    expect(row?.context?.values.find(option => option.value === '200k')?.requiresMax).toBeUndefined()
    const mixed: CursorListedModel = {
      id: 'mixed',
      parameters: [
        { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
        { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] },
      ],
      variants: [
        { isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'false' }] },
        { params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'false' }] },
        { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'true' }] },
        { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'true' }] },
      ],
    }
    const combo = buildSelection(mixed, {
      ...emptyModelSettings(),
      contextByModel: { mixed: '1m' },
      paramsByModel: { mixed: { fast: 'true' } },
    })
    expect(combo.params).toEqual([{ id: 'context', value: '1m' }])
    expect(combo.maxMode).toBeUndefined()
    expect(maxCombinationConflict(mixed.variants ?? [], [
      { id: 'context', value: '1m' },
      { id: 'fast', value: 'true' },
    ])).toEqual(['fast'])
    const mixedRow = modelsDto([mixed], {
      ...emptyModelSettings(),
      contextByModel: { mixed: '1m' },
      paramsByModel: { mixed: { fast: 'true' } },
    }, 'ok').models[0]
    if (mixedRow === undefined) throw new Error('missing mixed row')
    expect(draftMaxConflict(mixedRow, {
      enabledModelIds: ['mixed'],
      contextByModel: { mixed: '1m' },
      thinkingByModel: {},
      paramsByModel: { mixed: { fast: 'true' } },
      maxModeModelIds: [],
      imageModelIds: [],
    })).toEqual(['fast'])
    expect(draftMaxConflict(mixedRow, {
      enabledModelIds: ['mixed'],
      contextByModel: { mixed: '1m' },
      thinkingByModel: {},
      paramsByModel: { mixed: { fast: 'true' } },
      maxModeModelIds: ['mixed'],
      imageModelIds: [],
    })).toEqual([])
  })

  it('fast 默认取默认变体，Max 默认关闭，请求档位只在声明值里覆盖', () => {
    const settings = emptyModelSettings()
    expect(buildSelection(composer, settings)).toEqual({
      id: 'composer-2.5',
      params: [
        { id: 'context', value: '200k' },
        { id: 'effort', value: 'low' },
        { id: 'fast', value: 'false' },
      ],
    })
    const chosen: CursorModelSettings = {
      ...settings,
      selectionSaved: true,
      enabledModelIds: ['composer-2.5'],
      contextByModel: { 'composer-2.5': '1m' },
      thinkingByModel: { 'composer-2.5': 'high' },
      paramsByModel: { 'composer-2.5': { fast: 'true' } },
      maxModeModelIds: ['composer-2.5'],
    }
    expect(buildSelection(composer, chosen, 'nope')).toMatchObject({
      params: [
        { id: 'context', value: '1m' },
        { id: 'effort', value: 'high' },
        { id: 'fast', value: 'true' },
      ],
      maxMode: true,
    })
    expect(buildSelection(composer, chosen, 'off').params?.find(item => item.id === 'effort')?.value).toBe('off')
    const plain = listed('plain')
    expect(buildSelection(plain, { ...chosen, maxModeModelIds: ['plain'] })).toEqual({ id: 'plain' })
  })

  it('图片按精确 id 核对，保存过的勾选不随目录改变', () => {
    const table = { 'composer-2.5': 'supported' as const, 'text-only': 'unsupported' as const }
    expect(imageVerdictOf('composer-2.5', table)).toBe('supported')
    expect(imageVerdictOf('composer-2.5-fast', table)).toBe('unknown')
    expect(imageVerdictOf('missing', table)).toBe('unknown')
    const fresh = emptyModelSettings()
    expect(imageEnabledOf('composer-2.5', fresh, table)).toBe(true)
    expect(imageEnabledOf('text-only', fresh, table)).toBe(false)
    expect(imageEnabledOf('missing', fresh, table)).toBe(false)
    const savedEmpty: CursorModelSettings = { ...fresh, imageSelectionSaved: true, imageModelIds: [] }
    expect(imageEnabledOf('composer-2.5', savedEmpty, table)).toBe(false)
    const savedOne: CursorModelSettings = { ...fresh, imageSelectionSaved: true, imageModelIds: ['missing'] }
    expect(imageEnabledOf('missing', savedOne, table)).toBe(true)
    expect(imageEnabledOf('composer-2.5', savedOne, table)).toBe(false)
  })

  it('首次只勾选 id 为 default 的模型，保存后只认勾选，auto 不出现', () => {
    const models = [
      listed('auto', { variants: [{ isDefault: true, params: [] }] }),
      listed('composer-2.5', { variants: [{ isDefault: true, params: [] }] }),
      listed('default', { displayName: 'Auto' }),
    ]
    expect([...enabledModelIdSet(models, emptyModelSettings())]).toEqual(['default'])
    const saved = { ...emptyModelSettings(), selectionSaved: true, enabledModelIds: ['composer-2.5'] }
    expect([...enabledModelIdSet(models, saved)]).toEqual(['composer-2.5'])
    expect([...enabledModelIdSet(models, { ...saved, enabledModelIds: [] })]).toEqual([])
    const dto = modelsDto(models, emptyModelSettings(), 'ok')
    expect(dto.models.map(model => model.id)).toEqual(['composer-2.5', 'default'])
    expect(dto.models.map(model => model.enabled)).toEqual([false, true])
  })

  it('草稿和基线相同才算没改过，保存后两份勾选标记都成立', () => {
    const rows = modelsDto([composer, listed('default')], emptyModelSettings(), 'ok').models
    const draft = draftFromRows(rows)
    expect(sameDraft(draft, { ...draft, enabledModelIds: [...draft.enabledModelIds] })).toBe(true)
    expect(sameDraft(draft, { ...draft, enabledModelIds: ['composer-2.5'] })).toBe(false)
    expect(settingsFromDraft({ ...draft, imageModelIds: ['composer-2.5'], maxModeModelIds: ['composer-2.5'] })).toMatchObject({
      selectionSaved: true,
      imageSelectionSaved: true,
      imageModelIds: ['composer-2.5'],
      maxModeModelIds: ['composer-2.5'],
    })
  })

  it('刷新后重新出现的模型沿用已保存的图片勾选', () => {
    const draft = {
      enabledModelIds: ['b'],
      contextByModel: {},
      thinkingByModel: {},
      paramsByModel: {},
      maxModeModelIds: [],
      imageModelIds: [] as string[],
    }
    const incoming = { ...draft, enabledModelIds: ['a', 'b'], imageModelIds: ['a'] }
    expect(mergeReturningModelSettings(draft, incoming, new Set(['b']), ['a', 'b'])).toMatchObject({
      imageModelIds: ['a'],
      enabledModelIds: ['b', 'a'],
    })
    expect(mergeReturningModelSettings(
      { ...draft, imageModelIds: [] },
      incoming,
      new Set(['a', 'b']),
      ['a', 'b'],
    ).imageModelIds).toEqual([])
  })

  it('当前目录没有的模型，保存时仍保留它的图片勾选', () => {
    const draft = {
      enabledModelIds: ['b'],
      contextByModel: {},
      thinkingByModel: {},
      paramsByModel: {},
      maxModeModelIds: [],
      imageModelIds: [] as string[],
    }
    const previous = {
      enabledModelIds: ['a'],
      imageModelIds: ['a', 'b'],
      contextByModel: { a: '1m', b: '200k' },
      thinkingByModel: { a: 'high' },
      paramsByModel: { a: { fast: 'on' } },
      maxModeModelIds: ['a'],
    }
    const kept = keepUnseenModelSettings(draft, previous, new Set(['b']))
    expect(kept.enabledModelIds).toEqual(['b', 'a'])
    expect(kept.imageModelIds).toEqual(['a'])
    expect(kept.contextByModel).toEqual({ a: '1m' })
    expect(kept.thinkingByModel).toEqual({ a: 'high' })
    expect(kept.paramsByModel).toEqual({ a: { fast: 'on' } })
    expect(kept.maxModeModelIds).toEqual(['a'])
    expect(keepUnseenModelSettings(
      { ...draft, imageModelIds: ['b'], contextByModel: { b: '2m' } },
      previous,
      new Set(['b']),
    )).toMatchObject({
      imageModelIds: ['b', 'a'],
      contextByModel: { b: '2m', a: '1m' },
    })
  })

  it('空白不同的 Max 档仍算 Max，请求不会把它发出去', () => {
    const spaced: CursorListedModel = {
      id: 'spaced',
      parameters: [{ id: 'context', values: [{ value: '200k' }, { value: '1m' }] }],
      variants: [
        { isDefault: true, params: [{ id: 'context', value: '200k' }] },
        { isMaxMode: true, params: [{ id: 'context', value: ' 1m ' }] },
      ],
    }
    const row = modelsDto([spaced], emptyModelSettings(), 'ok').models[0]
    expect(row?.context?.values.find(option => option.value === '1m')?.requiresMax).toBe(true)
    const sent = buildSelection(spaced, {
      ...emptyModelSettings(),
      contextByModel: { spaced: '1m' },
    })
    expect(sent.maxMode).toBeUndefined()
    expect(sent.params?.find(param => param.id === 'context')?.value).toBe('200k')
  })

  it('默认上下文只属于 Max 时，用户点名的 fast 仍按原样发出', () => {
    const fallback: CursorListedModel = {
      id: 'fallback',
      parameters: [
        { id: 'context', values: [{ value: '200k' }, { value: '1m' }, { value: '2m' }] },
        { id: 'fast', values: [{ value: 'off' }, { value: 'on' }] },
      ],
      variants: [
        { isDefault: true, isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'off' }] },
        { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'off' }] },
        { isMaxMode: true, params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'on' }] },
        { params: [{ id: 'context', value: '2m' }, { id: 'fast', value: 'on' }] },
      ],
    }
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      paramsByModel: { fallback: { fast: 'on' } },
    }
    const row = modelsDto([fallback], settings, 'ok').models[0]
    if (row === undefined) throw new Error('missing fallback row')
    const draft = {
      enabledModelIds: ['fallback'],
      contextByModel: {},
      thinkingByModel: {},
      paramsByModel: { fallback: { fast: 'on' } },
      maxModeModelIds: [],
      imageModelIds: [],
    }
    expect(draftMaxConflict(row, draft)).toEqual([])
    expect(buildSelection(fallback, settings).params).toEqual([{ id: 'fast', value: 'on' }])
    expect(buildSelection(fallback, settings).maxMode).toBeUndefined()
    expect(buildSelection(fallback, settings).omittedParamIds).toBeUndefined()
  })

  it('只属于 Max 的思考档不会出现在运行时目录里', () => {
    const thinker: CursorListedModel = {
      id: 'thinker',
      parameters: [{ id: 'effort', values: [{ value: 'low' }, { value: 'high' }] }],
      variants: [
        { isDefault: true, params: [{ id: 'effort', value: 'low' }] },
        { isMaxMode: true, params: [{ id: 'effort', value: 'high' }] },
      ],
    }
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['thinker'],
      thinkingByModel: { thinker: 'high' },
    }
    expect(runtimeModels([thinker], settings)[0]).toMatchObject({
      thinkingLevelMap: { low: 'low', high: null },
      defaultThinkingLevel: 'low',
    })
    expect(runtimeModels([thinker], { ...settings, maxModeModelIds: ['thinker'] })[0]).toMatchObject({
      thinkingLevelMap: { low: 'low', high: 'high' },
      defaultThinkingLevel: 'high',
    })
    expect(buildSelection(thinker, settings).params).toEqual([{ id: 'effort', value: 'low' }])
    const row = modelsDto([thinker], settings, 'ok').models[0]
    if (row === undefined) throw new Error('missing thinker row')
    const thinkingDraft = {
      enabledModelIds: ['thinker'],
      contextByModel: {},
      thinkingByModel: { thinker: 'high' },
      paramsByModel: {},
      maxModeModelIds: [] as string[],
      imageModelIds: [],
    }
    expect(draftMaxConflict(row, thinkingDraft)).toEqual(['effort'])
    expect(draftMaxConflict(row, { ...thinkingDraft, maxModeModelIds: ['thinker'] })).toEqual([])
  })

  it('参数名只差空白时，请求里只出现一次', () => {
    const spaced: CursorListedModel = {
      id: 'spaced-fast',
      parameters: [{ id: 'fast', values: [{ value: 'off' }, { value: 'on' }] }],
      variants: [
        { isDefault: true, params: [{ id: ' fast ', value: 'off' }] },
        { params: [{ id: 'fast', value: 'on' }] },
      ],
    }
    expect(buildSelection(spaced, {
      ...emptyModelSettings(),
      paramsByModel: { 'spaced-fast': { fast: 'on' } },
    }).params).toEqual([{ id: 'fast', value: 'on' }])
  })

  it('单值参数会让组合变成 Max 时，卡片和请求都看到冲突', () => {
    const fixed: CursorListedModel = {
      id: 'fixed-speed',
      parameters: [
        { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
        { id: 'fixed', values: [{ value: 'on' }] },
        { id: 'speed', values: [{ value: 'off' }, { value: 'on' }] },
      ],
      variants: [
        { isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'fixed', value: 'on' }, { id: 'speed', value: 'off' }] },
        { params: [{ id: 'context', value: '1m' }, { id: 'speed', value: 'on' }] },
        { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'speed', value: 'on' }, { id: 'fixed', value: 'on' }] },
      ],
    }
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      contextByModel: { 'fixed-speed': '1m' },
      paramsByModel: { 'fixed-speed': { speed: 'on' } },
    }
    const row = modelsDto([fixed], settings, 'ok').models[0]
    if (row === undefined) throw new Error('missing fixed row')
    expect(row.params.map(item => item.id)).toEqual(['speed'])
    const draft = {
      enabledModelIds: ['fixed-speed'],
      contextByModel: { 'fixed-speed': '1m' },
      thinkingByModel: {},
      paramsByModel: { 'fixed-speed': { speed: 'on' } },
      maxModeModelIds: [],
      imageModelIds: [],
    }
    expect(draftMaxConflict(row, draft)).toEqual([])
    const sent = buildSelection(fixed, settings)
    expect(sent.maxMode).toBeUndefined()
    expect(sent.omittedParamIds).toBeUndefined()
    expect(sent.params).toEqual([
      { id: 'context', value: '1m' },
      { id: 'speed', value: 'on' },
    ])
    const dto = modelsDto([fixed], settings, 'ok')
    expect(isCursorModelsDto(dto)).toBe(true)
    const models = dto.models.map(item => ({ ...item }))
    const first = models[0]
    if (first === undefined) throw new Error('missing fixed row')
    Object.assign(first, { selectionChoices: 'fixed' })
    expect(isCursorModelsDto({ ...dto, models })).toBe(false)
  })

  it('和当前上下文合起来只属于 Max 的思考档不会出现在选择器里', () => {
    const thinker: CursorListedModel = {
      id: 'combo-think',
      parameters: [
        { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
        { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] },
      ],
      variants: [
        { isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'low' }] },
        { params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }] },
        { params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'low' }] },
        { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'high' }] },
      ],
    }
    const narrow: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['combo-think'],
      contextByModel: { 'combo-think': '1m' },
    }
    expect(runtimeModels([thinker], narrow)[0]?.thinkingLevelMap).toMatchObject({ low: 'low', high: null })
    const narrowed = buildSelection(thinker, narrow, 'high')
    expect(narrowed.params).toEqual([
      { id: 'context', value: '1m' },
      { id: 'effort', value: 'low' },
    ])
    expect(narrowed.maxMode).toBeUndefined()
    expect(narrowed.omittedParamIds).toEqual(['effort'])
    const wide: CursorModelSettings = {
      ...narrow,
      contextByModel: { 'combo-think': '200k' },
    }
    expect(runtimeModels([thinker], wide)[0]?.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high' })
    expect(buildSelection(thinker, wide, 'high').params).toEqual([
      { id: 'context', value: '200k' },
      { id: 'effort', value: 'high' },
    ])
    expect(buildSelection(thinker, wide, 'high').omittedParamIds).toBeUndefined()
  })

  it('请求把已保存的普通思考档覆盖成另一个普通档时，不把被覆盖的档位当成遗漏', () => {
    const thinker: CursorListedModel = {
      id: 'test',
      parameters: [{ id: 'effort', values: [{ value: 'low' }, { value: 'high' }] }],
      variants: [
        { isDefault: true, params: [{ id: 'effort', value: 'low' }] },
        { params: [{ id: 'effort', value: 'high' }] },
      ],
    }
    const settings: CursorModelSettings = {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['test'],
      thinkingByModel: { test: 'low' },
    }
    expect(buildSelection(thinker, settings, 'high')).toEqual({
      id: 'test',
      params: [{ id: 'effort', value: 'high' }],
    })
  })

  it('刷新后重新出现的模型沿用已保存的档位', () => {
    const draft = {
      enabledModelIds: ['b'],
      contextByModel: { b: '200k' },
      thinkingByModel: {},
      paramsByModel: {},
      maxModeModelIds: [] as string[],
      imageModelIds: [] as string[],
    }
    const incoming = {
      ...draft,
      enabledModelIds: ['b', 'a'],
      contextByModel: { b: '200k', a: '1m' },
      thinkingByModel: { a: 'high' },
      paramsByModel: { a: { fast: 'on' } },
      maxModeModelIds: ['a'],
      imageModelIds: ['a'],
    }
    expect(mergeReturningModelSettings(draft, incoming, new Set(['b']), ['a', 'b'])).toMatchObject({
      enabledModelIds: ['b', 'a'],
      contextByModel: { b: '200k', a: '1m' },
      thinkingByModel: { a: 'high' },
      paramsByModel: { a: { fast: 'on' } },
      maxModeModelIds: ['a'],
      imageModelIds: ['a'],
    })
  })

  it('宿主改掉 volatile 设置后，运行时目录跟着变', async () => {
    let saved = emptyModelSettings()
    const catalog = new CursorCatalog()
    catalog.useLiveSettings(() => saved)
    await catalog.refresh('crsr_test_key', {
      async listCatalog() {
        return [listed('default'), listed('composer-2.5')]
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    expect(catalog.current().map(model => model.id)).toEqual(['default'])
    saved = { ...saved, selectionSaved: true, enabledModelIds: ['composer-2.5'] }
    expect(catalog.current().map(model => model.id)).toEqual(['composer-2.5'])
  })

  it('设置里的参数映射按 JSON 字符串读回', () => {
    expect(normalizeModelSettings({
      modelSelectionSaved: true,
      enabledModelIds: ['composer-2.5'],
      contextByModel: '{"composer-2.5":"1m"}',
      thinkingByModel: '{',
      paramsByModel: '{"composer-2.5":{"fast":"true"}}',
    })).toMatchObject({
      selectionSaved: true,
      contextByModel: { 'composer-2.5': '1m' },
      thinkingByModel: {},
      paramsByModel: { 'composer-2.5': { fast: 'true' } },
    })
  })

  it('运行时目录只含已勾选模型，刷新失败保留上一次', async () => {
    const catalog = new CursorCatalog()
    await catalog.refresh('crsr_test_key', {
      async listCatalog() {
        return [composer, listed('default'), listed('auto')]
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    expect(catalog.toDto('ok').models.map(model => model.id)).toEqual(['composer-2.5', 'default'])
    expect(catalog.current().map(model => model.id)).toEqual(['default'])
    catalog.setSettings({ ...emptyModelSettings(), selectionSaved: true, enabledModelIds: ['composer-2.5'] })
    expect(catalog.current().map(model => model.id)).toEqual(['composer-2.5'])
    expect(catalog.selectionFor('composer-2.5').params?.some(param => param.id === 'fast')).toBe(true)
    await expect(catalog.refresh('crsr_test_key', {
      async listCatalog() { throw new Error('upstream failed') },
      async createLocalAgent() { throw new Error('unused') },
    })).rejects.toThrow('upstream failed')
    expect(catalog.current().map(model => model.id)).toEqual(['composer-2.5'])
  })
})
