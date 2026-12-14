import { Context } from '@deepseek-ai/cordis'
import { createMessage, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { createCursorAdapter } from '../src/adapter.ts'
import { CursorCatalog } from '../src/catalog.ts'
import type { CursorChatRuntime, CursorListedModel, CursorModelSelection } from '../src/chat-runtime.ts'
import { emptyModelSettings } from '../src/model-derive.ts'
import type { CursorModelSettings } from '../src/model-derive.ts'
import { createCursorShim } from '../src/shim.ts'
import type { CursorShim } from '../src/shim.ts'
import { variantOnlyThinkingModel } from './model-parameter-fixtures.ts'

const thinkingModel: CursorListedModel = {
  id: 'default',
  parameters: [{ id: 'effort', values: [{ value: 'off' }, { value: 'low' }, { value: 'high' }] }],
  variants: [{ isDefault: true, params: [{ id: 'effort', value: 'low' }] }],
}

function messages(text = '验证思考档位') {
  return [createMessage({
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })]
}

describe('Cursor 默认思考档位', () => {
  const opened: CursorShim[] = []

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(shim => shim.close()))
  })

  async function setup(
    listed: readonly CursorListedModel[] = [thinkingModel],
    saved: CursorModelSettings = emptyModelSettings(),
  ) {
    const catalog = new CursorCatalog()
    let settings = saved
    let apiKey = 'crsr_test_key'
    catalog.useLiveSettings(() => settings)
    const keys: string[] = []
    const selections: CursorModelSelection[] = []
    const requested: Array<string | undefined> = []
    const runtime: CursorChatRuntime = {
      async listCatalog() { return listed },
      async createLocalAgent(input) {
        keys.push(input.apiKey)
        selections.push(input.model)
        return {
          async send() {
            return {
              async *stream() { yield { type: 'assistant' as const, text: 'ok' } },
              async cancel() {},
              async wait() { return { status: 'finished' } },
            }
          },
          close() {},
        }
      },
    }
    await catalog.refresh('crsr_test_key', runtime)
    const shim = createCursorShim({
      resolveApiKey: async () => apiKey,
      runtime,
      contextTokens: id => catalog.contextTokens(id),
      modelSelection(id, request) {
        requested.push(request.reasoningEffort)
        return catalog.selectionFor(id, request.reasoningEffort)
      },
    })
    opened.push(shim)
    await shim.ready
    const adapter = createCursorAdapter({
      shim,
      models: () => catalog.current(),
      prepareSelection(id) {
        const selection = catalog.prepareSelection(id)
        return effort => {
          requested.push(effort)
          return selection(effort)
        }
      },
    })
    return {
      adapter,
      keys,
      selections,
      requested,
      update(next: CursorModelSettings): void { settings = next },
      async changeIdentity(): Promise<void> {
        apiKey = 'crsr_test_next_key'
        catalog.clear()
        shim.invalidateIdentity?.()
        await catalog.refresh(apiKey, runtime)
      },
    }
  }

  it('目录、精确解析和调用准备都按模型提供默认档位', async () => {
    const { adapter } = await setup([thinkingModel, { ...thinkingModel, id: 'other' }], {
      ...emptyModelSettings(),
      selectionSaved: true,
      enabledModelIds: ['default', 'other'],
      thinkingByModel: { default: 'high', other: 'off' },
    })
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter(['cursor'], adapter)
    try {
      expect((await adapter.listModels('cursor')).map(model => model.id)).toEqual(['default', 'other'])
      for (const [id, effort] of [['default', 'high'], ['other', 'off']] as const) {
        expect.soft((await llm.resolveModelInfo('cursor', id)).reasoning?.defaultEffort).toBe(effort)
        expect.soft((await adapter.resolveModel('cursor', id)).reasoning?.defaultEffort).toBe(effort)
        expect.soft((await adapter.prepareCall('cursor', id)).model.reasoning?.defaultEffort).toBe(effort)
      }
    } finally {
      dispose()
    }
  })

  it('跟随默认按当前上下文的可用变体提供档位，实时设置只影响后续解析', async () => {
    const initial = { ...emptyModelSettings(), contextByModel: { default: '200k' } }
    const { adapter, update } = await setup([variantOnlyThinkingModel], initial)
    const prepared = await adapter.prepareCall('cursor', 'default')
    expect.soft(prepared.model.reasoning?.defaultEffort).toBe('high')
    update({ ...initial, contextByModel: { default: '1m' } })
    expect.soft((await adapter.resolveModel('cursor', 'default')).reasoning?.defaultEffort).toBe('low')
    expect.soft((await adapter.prepareCall('cursor', 'default')).model.reasoning?.defaultEffort).toBe('low')
    expect.soft(prepared.model.reasoning?.defaultEffort).toBe('high')
  })

  it.each([
    { saved: 'high', explicit: undefined, expected: 'high' },
    { saved: undefined, explicit: undefined, expected: 'low' },
    { saved: 'high', explicit: 'low', expected: 'low' },
    { saved: 'high', explicit: 'off', expected: 'off' },
    { saved: 'off', explicit: undefined, expected: 'off' },
  ].flatMap(scenario => [
    { ...scenario, direct: true },
    { ...scenario, direct: false },
  ]))('保存 $saved、会话 $explicit、直接调用 $direct 时发送 $expected', async ({ saved, explicit, expected, direct }) => {
    const { adapter, selections, requested } = await setup([thinkingModel], {
      ...emptyModelSettings(),
      thinkingByModel: saved === undefined ? {} : { default: saved },
    })
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter(['cursor'], adapter)
    try {
      const route = {
        provider: 'cursor',
        model: 'default',
        ...explicit === undefined ? {} : { reasoningEffort: ReasoningEffortId(explicit) },
      }
      const prepared = direct ? undefined : await llm.prepareCall(route)
      if (prepared !== undefined) expect.soft(prepared.config.reasoningEffort).toBe(expected)
      const stream = prepared === undefined
        ? adapter.stream({ ...route, messages: messages() })
        : prepared.stream({ ...prepared.config, messages: messages() })
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(requested).toEqual([expected])
      expect(selections).toEqual([{ id: 'default', params: [{ id: 'effort', value: expected }] }])
    } finally {
      dispose()
    }
  })

  it('已准备调用固定默认档位，后续设置不改写它且手动档位仍优先', async () => {
    const initial = { ...emptyModelSettings(), thinkingByModel: { default: 'high' } }
    const { adapter, update, selections, requested } = await setup([thinkingModel], initial)
    const prepared = await adapter.prepareCall('cursor', 'default')
    update({ ...initial, thinkingByModel: { default: 'low' } })
    const chunks = []
    for await (const chunk of prepared.stream({ provider: 'cursor', model: 'default', messages: messages() })) {
      chunks.push(chunk)
    }
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(requested).toEqual(['high'])
    expect(selections[0]?.params).toEqual([{ id: 'effort', value: 'high' }])
    const manualChunks = []
    for await (const chunk of prepared.stream({
      provider: 'cursor', model: 'default', messages: messages('手动选择'), reasoningEffort: ReasoningEffortId('off'),
    })) {
      manualChunks.push(chunk)
    }
    expect(manualChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(requested).toEqual(['high', 'off'])
    expect(selections[1]?.params).toEqual([{ id: 'effort', value: 'off' }])
  })

  it.each([true, false])('准备后修改上下文仍按原组合发送，直接调用 %s', async direct => {
    const initial = { ...emptyModelSettings(), contextByModel: { default: '200k' } }
    const { adapter, update, selections } = await setup([variantOnlyThinkingModel], initial)
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter(['cursor'], adapter)
    try {
      const route = { provider: 'cursor', model: 'default' }
      const prepared = direct ? undefined : await llm.prepareCall(route)
      const stream = prepared === undefined
        ? adapter.stream({ ...route, messages: messages() })
        : prepared.stream({ ...prepared.config, messages: messages() })
      update({ ...initial, contextByModel: { default: '1m' } })
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(selections[0]?.params).toEqual([
        { id: 'context', value: '200k' },
        { id: 'effort', value: 'high' },
      ])
      expect((await adapter.resolveModel('cursor', 'default')).reasoning?.defaultEffort).toBe('low')
    } finally {
      dispose()
    }
  })

  it('并发的新旧准备调用分别保留 Max 和思考组合', async () => {
    const maxModel: CursorListedModel = {
      id: 'default',
      parameters: [{ id: 'effort', values: [{ value: 'low' }, { value: 'high' }] }],
      variants: [
        { isDefault: true, params: [{ id: 'effort', value: 'low' }] },
        { isMaxMode: true, params: [{ id: 'effort', value: 'high' }] },
      ],
    }
    const initial = {
      ...emptyModelSettings(),
      thinkingByModel: { default: 'high' },
      maxModeModelIds: ['default'],
    }
    const { adapter, update, selections } = await setup([maxModel], initial)
    const old = await adapter.prepareCall('cursor', 'default')
    update({ ...initial, maxModeModelIds: [] })
    const current = await adapter.prepareCall('cursor', 'default')
    expect(old.model.reasoning?.defaultEffort).toBe('high')
    expect(current.model.reasoning?.defaultEffort).toBe('low')
    await Promise.all([old, current].map(async (prepared, index) => {
      const chunks = []
      for await (const chunk of prepared.stream({ provider: 'cursor', model: 'default', messages: messages(`并发 ${index}`) })) {
        chunks.push(chunk)
      }
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    }))
    expect(selections).toHaveLength(2)
    expect(selections).toEqual(expect.arrayContaining([
      { id: 'default', params: [{ id: 'effort', value: 'high' }], maxMode: true },
      { id: 'default', params: [{ id: 'effort', value: 'low' }] },
    ]))
  })

  it.each([true, false])('账号切换后拒绝尚未派发的旧调用，直接调用 %s', async direct => {
    const { adapter, changeIdentity, selections, keys } = await setup([thinkingModel], {
      ...emptyModelSettings(),
      thinkingByModel: { default: 'high' },
    })
    const route = { provider: 'cursor', model: 'default' }
    const prepared = direct ? undefined : await adapter.prepareCall('cursor', 'default')
    const old = direct ? adapter.stream({ ...route, messages: messages() }) : undefined
    await changeIdentity()
    const stale = old ?? prepared?.stream({ ...route, messages: messages() })
    if (stale === undefined) throw new Error('missing stale stream')
    const staleChunks = []
    for await (const chunk of stale) staleChunks.push(chunk)
    expect.soft(selections).toEqual([])
    expect.soft(keys).toEqual([])
    expect(staleChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })

    const freshChunks = []
    for await (const chunk of adapter.stream({ ...route, messages: messages('新身份请求') })) freshChunks.push(chunk)
    expect(freshChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(keys).toEqual(['crsr_test_next_key'])
    expect(selections).toEqual([{ id: 'default', params: [{ id: 'effort', value: 'high' }] }])
  })

  it.each([true, false])('仅 off 可映射时仍允许手动关闭思考，直接调用 %s', async direct => {
    const custom: CursorListedModel = {
      id: 'default',
      parameters: [{ id: 'effort', values: [{ value: 'off' }, { value: 'adaptive' }] }],
      variants: [{ isDefault: true, params: [{ id: 'effort', value: 'adaptive' }] }],
    }
    const { adapter, selections, requested } = await setup([custom])
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter(['cursor'], adapter)
    try {
      expect((await adapter.resolveModel('cursor', 'default')).reasoning?.defaultEffort).toBeUndefined()
      const route = { provider: 'cursor', model: 'default', reasoningEffort: ReasoningEffortId('off') }
      const prepared = direct ? undefined : await llm.prepareCall(route)
      const stream = prepared === undefined
        ? adapter.stream({ ...route, messages: messages() })
        : prepared.stream({ ...prepared.config, messages: messages() })
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(requested).toEqual(['off'])
      expect(selections).toEqual([{ id: 'default', params: [{ id: 'effort', value: 'off' }] }])
    } finally {
      dispose()
    }
  })

  it.each([true, false])('无法映射的默认档位保留 Default，发送时不被自动 off 覆盖，直接调用 %s', async direct => {
    const custom: CursorListedModel = {
      id: 'default',
      parameters: [{ id: 'effort', values: [{ value: 'off' }, { value: 'low' }, { value: 'adaptive' }] }],
      variants: [{ isDefault: true, params: [{ id: 'effort', value: 'adaptive' }] }],
    }
    const { adapter, selections, requested } = await setup([custom])
    expect((await adapter.resolveModel('cursor', 'default')).reasoning?.defaultEffort).toBeUndefined()
    const llm = new LlmRuntime(new Context())
    const dispose = llm.registerAdapter(['cursor'], adapter)
    try {
      const route = { provider: 'cursor', model: 'default' }
      const prepared = direct ? undefined : await llm.prepareCall(route)
      expect(prepared?.config.reasoningEffort).toBeUndefined()
      const stream = prepared === undefined
        ? adapter.stream({ ...route, messages: messages() })
        : prepared.stream({ ...prepared.config, messages: messages() })
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    } finally {
      dispose()
    }
    expect(requested).toEqual([undefined])
    expect(selections[0]?.params).toEqual([{ id: 'effort', value: 'adaptive' }])
  })

  it('未声明思考能力的模型不添加默认档位', async () => {
    const { adapter } = await setup([{ id: 'default' }])
    expect((await adapter.listModels('cursor'))[0]).not.toHaveProperty('reasoning')
    expect((await adapter.resolveModel('cursor', 'default')).reasoning).toBeUndefined()
    expect((await adapter.prepareCall('cursor', 'default')).model.reasoning).toBeUndefined()
  })
})
