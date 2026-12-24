/** 工单 26 的离线 SDK 边界替身：仅发送原始 SDK 事件与 MCP 请求，不预配 DSH 结算标识。 */
import type { InteractionUpdate, RunResult, SDKMessage, SendOptions, TokenUsage } from '@cursor/sdk'
import type { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import { sendLoopback } from './loopback-request.ts'

type SdkLoader = NonNullable<Parameters<typeof createCursorSdkRuntime>[0]>

export type SdkAction =
  | { readonly kind: 'delta', readonly update: InteractionUpdate }
  | { readonly kind: 'message', readonly message: SDKMessage }
  | { readonly kind: 'tools', readonly rpcIds: readonly number[] }
  | { readonly kind: 'callback', readonly name: string }
  | { readonly kind: 'error' }

interface OfflineRun {
  stream(): AsyncIterable<SDKMessage>
  cancel(): Promise<void>
  wait(): Promise<RunResult>
}

interface OfflineAgent {
  send(message: unknown, options?: SendOptions): Promise<OfflineRun>
  close(): void
}

interface SdkCallFixture {
  readonly load: SdkLoader
  readonly directAgent: OfflineAgent
  readonly offeredUpdates: readonly InteractionUpdate[]
  readonly subscriptions: readonly boolean[]
  readonly replies: readonly unknown[]
  readonly sendCount: number
  readonly cancelCount: number
}

/** 每个脚本代表一次 SDK send；可模拟取消后仍到达的事件。所有网络请求限定为回环。 */
export function createSdkCallFixture(
  scripts: readonly (readonly SdkAction[])[],
  options: { readonly emitAfterCancel?: boolean, readonly waitUsage?: TokenUsage } = {},
): SdkCallFixture {
  const offeredUpdates: InteractionUpdate[] = []
  const subscriptions: boolean[] = []
  const replies: unknown[] = []
  let sendCount = 0
  let cancelCount = 0

  function agent(endpoint?: string): OfflineAgent {
    return {
      async send(_message: unknown, sendOptions?: SendOptions): Promise<OfflineRun> {
        const runId = `offline-run-${sendCount}`
        const actions = scripts[sendCount++]
        if (actions === undefined) throw new Error('missing offline SDK script')
        subscriptions.push(sendOptions?.onDelta !== undefined)
        let cancelled = false
        return {
          async *stream(): AsyncIterable<SDKMessage> {
            for (const action of actions) {
              if (cancelled && options.emitAfterCancel !== true) return
              if (action.kind === 'delta') {
                offeredUpdates.push(action.update)
                await sendOptions?.onDelta?.({ update: action.update })
              } else if (action.kind === 'message') {
                yield action.message
              } else if (action.kind === 'callback') {
                const callback = sendOptions?.local?.customTools?.[action.name]
                if (callback === undefined) throw new Error('missing SDK callback')
                replies.push(await callback.execute({ path: 'same.txt' }, {}))
              } else if (action.kind === 'error') {
                throw new Error('401 unauthorized')
              } else {
                if (endpoint === undefined) throw new Error('missing loopback MCP endpoint')
                const url = new URL(endpoint)
                if (url.hostname !== '127.0.0.1') throw new Error('offline fixture requires loopback')
                const batch = await Promise.all(action.rpcIds.map(async (id) => {
                  const response = await sendLoopback(Number(url.port), {
                    method: 'POST',
                    path: url.pathname,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      jsonrpc: '2.0', id, method: 'tools/call',
                      params: { name: 'dsh__read', arguments: { path: 'same.txt' } },
                    }),
                  })
                  if (response.status !== 200) throw new Error(`MCP HTTP ${response.status}`)
                  return JSON.parse(response.body) as unknown
                }))
                replies.push(...batch)
              }
            }
          },
          async cancel(): Promise<void> {
            cancelled = true
            cancelCount += 1
          },
          async wait(): Promise<RunResult> {
            return {
              id: runId, status: cancelled ? 'cancelled' : 'finished',
              ...options.waitUsage === undefined ? {} : { usage: options.waitUsage },
            }
          },
        }
      },
      close(): void {},
    }
  }

  const load: SdkLoader = () => ({
    Cursor: { models: { async list() { return [] } } },
    Agent: { async create(options) { return agent(options.mcpServers?.dsh?.url) } },
  })
  return {
    load,
    directAgent: agent(),
    offeredUpdates,
    subscriptions,
    replies,
    get sendCount() { return sendCount },
    get cancelCount() { return cancelCount },
  }
}

/** 仅核对 SDK 事件内的显式关联；返回值没有桥接或宿主结算编号。 */
export function inspectSdkAssociation(updates: readonly InteractionUpdate[], callId: string):
  | { kind: 'unique', modelCallId: string }
  | { kind: 'ambiguous' }
  | { kind: 'insufficient' } {
  if (callId === '') return { kind: 'insufficient' }
  const tools = updates.filter(update => (update.type === 'tool-call-started'
    || update.type === 'tool-call-completed') && update.callId === callId)
  const models = new Set(tools.map(update => 'modelCallId' in update ? update.modelCallId : ''))
  if (models.has('') || models.size === 0) return { kind: 'insufficient' }
  if (models.size !== 1) return { kind: 'ambiguous' }
  const modelCallId = [...models][0]
  if (modelCallId === undefined) return { kind: 'insufficient' }
  const hasUsage = updates.some(update => update.type === 'model-call-completed' && update.modelCallId === modelCallId)
  return hasUsage ? { kind: 'unique', modelCallId } : { kind: 'insufficient' }
}
