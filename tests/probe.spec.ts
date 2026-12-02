import { describe, expect, it } from 'vitest'
import { classifyProbeFailure, probeCursorKey, probeMessage } from '../src/probe.ts'
import type { CursorSdkRuntime } from '../src/probe.ts'

const KEY = 'crsr_example_key_0123456789abcdef'

function runtime(listModels: CursorSdkRuntime['listModels'], version = '1.4.1'): CursorSdkRuntime {
  return { version: () => version, listModels }
}

describe('探测结果分类', () => {
  it('认证失败引导去 Cursor Dashboard，并且不带明文 Key', async () => {
    const result = await probeCursorKey(KEY, runtime(async () => {
      throw Object.assign(new Error(`rejected ${KEY}`), { name: 'AuthenticationError', status: 401 })
    }))
    expect(result.kind).toBe('invalid-key')
    expect(result.message).toBe(probeMessage('invalid-key'))
    expect(result.message).toContain('Cursor Dashboard')
    expect(result.message).not.toMatch(/https?:\/\//)
    expect(result.message).not.toMatch(/cursor\.com/i)
    expect(result.message).not.toContain(KEY)
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  it('连接失败算网络，未知模型名不算 Key 无效', async () => {
    const network = await probeCursorKey(KEY, runtime(async () => {
      throw Object.assign(new Error('connect ETIMEDOUT'), { name: 'NetworkError', code: 'ETIMEDOUT' })
    }))
    expect(network.kind).toBe('network')
    expect(network.message).toContain('网络')
    expect(network.message).not.toContain('Dashboard')

    const reset = classifyProbeFailure(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
    expect(reset).toBe('network')

    const badModel = classifyProbeFailure(Object.assign(new Error('unknown model'), { name: 'ConfigurationError', status: 400 }))
    expect(badModel).toBe('other')

    const badKey = classifyProbeFailure(Object.assign(new Error('Bad API key'), { name: 'ConfigurationError', status: 400 }))
    expect(badKey).toBe('invalid-key')
  })

  it('列出模型成功时给出 SDK 版本和模型数', async () => {
    const result = await probeCursorKey(KEY, runtime(async (apiKey) => {
      return apiKey === KEY ? [{ id: 'composer-2' }, { id: 'composer-2.5' }] : []
    }))
    expect(result.kind).toBe('ok')
    expect(result.modelCount).toBe(2)
    expect(result.sdkVersion).toBe('1.4.1')
    expect(result.message).toBe('连通正常。SDK 1.4.1，可用模型 2 个。')
    expect(result.message).not.toContain(KEY)
  })

  it('错误原文里的 Key 不会进入其他类失败', async () => {
    const result = await probeCursorKey(KEY, runtime(async () => {
      throw new Error(`sdk exploded ${KEY}`)
    }))
    expect(result.kind).toBe('other')
    expect(result.message).toBe('探测失败。请检查本机 SDK 是否安装。')
    expect(JSON.stringify(result)).not.toContain(KEY)
  })
})
