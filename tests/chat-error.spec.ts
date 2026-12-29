import { describe, expect, it } from 'vitest'
import { classifyCursorChatFailure } from '../src/chat-error.ts'

describe('对话失败分类', () => {
  it.each([
    { error: { code: 'connection_stalled', message: 'socket hung up at /Users/someone/key' } },
    { error: { code: 'CONNECTION_STALLED', message: 'private fixture detail' } },
    { error: { message: 'Connection stalled' } },
    { error: { message: '[connection_stalled] Connection stalled' } },
    { error: { message: 'Error: [connection_stalled] Connection stalled at /Users/someone/key' } },
    { error: 'Connection stalled' },
  ])('把连接中断归为超时并丢掉原文 %#', ({ error }) => {
    expect(classifyCursorChatFailure(error)).toEqual({
      kind: 'timeout',
      status: 408,
      code: 'timeout',
      message: 'request timeout',
    })
  })

  it('只有 connection 而没有 stalled 时仍是上游错误', () => {
    expect(classifyCursorChatFailure({ message: 'Connection blocked by firewall' })).toEqual({
      kind: 'unknown',
      status: 502,
      code: 'upstream_error',
      message: 'cursor upstream error',
    })
  })

  it('原有超时、认证和额度分类保持不变', () => {
    expect(classifyCursorChatFailure({ code: 'ETIMEDOUT', message: 'socket hung up' }).kind).toBe('timeout')
    expect(classifyCursorChatFailure({ name: 'AuthenticationError', status: 401, message: 'nope' }).kind).toBe('auth')
    expect(classifyCursorChatFailure({ status: 429, message: 'slow down' }).kind).toBe('quota')
  })
})
