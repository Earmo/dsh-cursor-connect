/** 用同一份目录验证卡片、保存接口和 Provider 路径。 */
import type { CursorListedModel } from '../src/chat-runtime.ts'

export const variantOnlyThinkingModel: CursorListedModel = {
  id: 'default',
  variants: [
    { isDefault: true, params: [{ id: 'context', value: '1m' }, { id: 'effort', value: 'low' }] },
    { params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }] },
    { isMaxMode: true, params: [{ id: 'context', value: '200k' }, { id: 'effort', value: 'high' }] },
  ],
}

export const thinkingWithMaxFast: CursorListedModel = {
  id: 'default',
  parameters: [
    { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] },
    { id: 'fast', values: [{ value: 'off' }, { value: 'on' }] },
  ],
  variants: [
    { isDefault: true, params: [{ id: 'effort', value: 'low' }, { id: 'fast', value: 'off' }] },
    { params: [{ id: 'effort', value: 'high' }, { id: 'fast', value: 'off' }] },
    { isMaxMode: true, params: [{ id: 'effort', value: 'high' }, { id: 'fast', value: 'on' }] },
  ],
}
