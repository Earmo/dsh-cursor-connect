import { describe, expect, it } from 'vitest'
import { contextTokensOf, CursorCatalog, selectDefaultModel } from '../src/catalog.ts'
import type { CursorListedModel } from '../src/chat-runtime.ts'

function model(id: string, extra: Partial<CursorListedModel> = {}): CursorListedModel {
  return { id, ...extra }
}

describe('默认模型目录', () => {
  it('即使 default 不在第一位，也选它，并跳过 auto', () => {
    const picked = selectDefaultModel([
      model('auto'),
      model('composer-2.5'),
      model('default', { displayName: 'Default' }),
    ])
    expect(picked?.id).toBe('default')
  })

  it('没有 id 为 default 的模型时目录为空，变体默认标记不算', () => {
    expect(selectDefaultModel([
      model('composer-2'),
      model('composer-2.5', { variants: [{ isDefault: true, params: [] }] }),
    ])).toBeUndefined()
    expect(selectDefaultModel([model('AUTO'), model('composer-2')])).toBeUndefined()
  })

  it('空列表或只剩路由模型时没有目录项', () => {
    expect(selectDefaultModel([])).toBeUndefined()
    expect(selectDefaultModel([model('auto'), model('')])).toBeUndefined()
  })

  it('上下文认 200k、1m 和纯数字，认不出时用 200000', () => {
    expect(contextTokensOf(model('default', {
      variants: [{ isDefault: true, params: [{ id: 'context', value: '200k' }] }],
    }))).toBe(200_000)
    expect(contextTokensOf(model('default', {
      variants: [{ params: [{ id: 'context', value: '1m' }] }],
    }))).toBe(1_000_000)
    expect(contextTokensOf(model('default', {
      variants: [{ params: [{ id: 'context', value: '200000' }] }],
    }))).toBe(200_000)
    expect(contextTokensOf(model('default', {
      variants: [{ params: [{ id: 'context', value: '1.5k' }] }],
    }))).toBe(1_500)
    expect(contextTokensOf(model('default'))).toBe(200_000)
  })

  it('刷新失败时保留上一次的模型', async () => {
    const catalog = new CursorCatalog()
    await catalog.refresh('crsr_test_key', {
      async listCatalog() {
        return [model('default', { displayName: 'Default' })]
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    expect(catalog.current().map(item => item.id)).toEqual(['default'])
    await expect(catalog.refresh('crsr_test_key', {
      async listCatalog() { throw new Error('cursor upstream raw path') },
      async createLocalAgent() { throw new Error('unused') },
    })).rejects.toThrow('cursor upstream raw path')
    expect(catalog.current().map(item => item.name)).toEqual(['Default'])
    catalog.clear()
    expect(catalog.current()).toEqual([])
  })

  it('清除之后，更早的刷新不能把模型写回来', async () => {
    let release: ((models: CursorListedModel[]) => void) | undefined
    const catalog = new CursorCatalog()
    const pending = catalog.refresh('crsr_test_key', {
      listCatalog() {
        return new Promise(resolve => {
          release = resolve
        })
      },
      async createLocalAgent() { throw new Error('unused') },
    })
    catalog.clear()
    release?.([model('default', { displayName: 'Default' })])
    await pending
    expect(catalog.current()).toEqual([])
  })
})
