import { describe, expect, it } from 'vitest'
import { createMcpBridge } from '../src/mcp-bridge.ts'
import { createCursorShim } from '../src/shim.ts'
import { sendLoopback } from './loopback-request.ts'

type ContentType = string | string[] | undefined

const TEST_REPLY = 'test reply'
const ACCEPTED_CONTENT_TYPES: readonly string[] = [
  'application/json',
  'application/json; charset=utf-8',
  'Application/JSON\t; Charset="UTF-8"; profile="a; b, \\"c\\""; version=1',
]
const REJECTED_CONTENT_TYPES: readonly ContentType[] = [
  undefined,
  'text/plain',
  'application/jsonx',
  'application/json-patch+json',
  'application/json; charset',
  'application/json; charset="utf-8',
  'application/json; charset=utf-8, text/plain',
  ['application/json', 'text/plain'],
]

describe.each([
  { endpoint: '回环对话', send: sendChat, invalidTokenCode: 'invalid_api_key' },
  { endpoint: 'MCP', send: sendMcp, invalidTokenCode: 'invalid_token' },
])('$endpoint 的 JSON 媒体类型校验', ({ send, invalidTokenCode }) => {
  it.each(ACCEPTED_CONTENT_TYPES)('接受 %j 并正常处理请求', async (contentType) => {
    const { response, handled } = await send(contentType)
    expect(response.status).toBe(200)
    expect(response.body).toContain(TEST_REPLY)
    expect(handled).toBe(1)
  })

  const rejected = REJECTED_CONTENT_TYPES.map(contentType => ({ contentType }))
  it.each(rejected)('拒绝 $contentType 且不处理请求', async ({ contentType }) => {
    const { response, handled } = await send(contentType)
    expect({ status: response.status, handled }).toEqual({ status: 415, handled: 0 })
    expect(JSON.parse(response.body)).toEqual({
      error: { message: 'unsupported media type', code: 'invalid_request_error' },
    })
  })

  it('令牌和媒体类型都无效时仍返回令牌错误', async () => {
    const { response, handled } = await send('text/plain', { validToken: false })
    expect({ status: response.status, handled }).toEqual({ status: 401, handled: 0 })
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: invalidTokenCode } })
  })
})

async function sendChat(contentType: ContentType, { validToken = true } = {}) {
  let created = 0
  const shim = createCursorShim({
    resolveApiKey: async () => 'crsr_test_key',
    runtime: {
      async listCatalog() { return [] },
      async createLocalAgent() {
        created += 1
        return {
          async send() {
            return {
              async *stream() { yield { type: 'assistant', text: TEST_REPLY } },
              async cancel() {},
              async wait() { return { status: 'finished' } },
            }
          },
          close() {},
        }
      },
    },
    contextTokens: () => 200_000,
  })
  try {
    await shim.ready
    const response = await sendLoopback(shim.port, {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        authorization: validToken ? `Bearer ${shim.secret}` : 'Bearer not-the-token',
        ...contentType === undefined ? {} : { 'content-type': contentType },
      },
      body: JSON.stringify({ stream: true, model: 'default', messages: [{ role: 'user', content: 'test' }] }),
    })
    return { response, handled: created }
  } finally {
    await shim.close()
  }
}

async function sendMcp(contentType: ContentType, { validToken = true } = {}) {
  let accepted = 0
  const bridge = createMcpBridge({
    batchWindowMs: 0,
    onCallAccepted: () => { accepted += 1 },
  })
  try {
    await bridge.ready
    const run = bridge.openRun([{ name: 'sample' }])
    const dispatched = run.nextBatch().then(batch => {
      for (const call of batch ?? []) {
        run.settle(call.id, { parts: [{ type: 'text', text: TEST_REPLY }], isError: false })
      }
    })
    const response = await sendLoopback(bridge.port, {
      method: 'POST',
      path: validToken ? new URL(run.url).pathname : '/not-the-token',
      headers: contentType === undefined ? {} : { 'content-type': contentType },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsh__sample', arguments: {} },
      }),
    })
    run.cancel()
    await dispatched
    return { response, handled: accepted }
  } finally {
    await bridge.close()
  }
}
