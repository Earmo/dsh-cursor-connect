/** 在隔离的进程内装配指定 DSH 发行版的服务，用可控答复代替审批界面。 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import type { Branded } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type LlmAdapter, type ToolCallId, type ToolSchema, type UserMessage } from '@deepseek-ai/dsh-llm'

type SessionId = Branded<'SessionId'>
type ApprovalAnswer = 'allowed-once' | 'rejected'

interface HostSessionEvent {
  readonly type: string
  readonly data: unknown
}

interface HostSession {
  snapshotEvents(): readonly HostSessionEvent[]
}

interface HostAgent {
  id: SessionId
  session: HostSession
  followup(message: UserMessage): void
  cancel(cause: { kind: 'user' }, options: { keepInbox: boolean }): void
  whenIdle(): Promise<void>
}

interface ApprovalRequest {
  agent: HostAgent
  toolName: string
  callId: ToolCallId
  signal: AbortSignal
}

interface HostTool extends ToolSchema {
  output: {
    schema: { type: 'string' }
    render(args: unknown, value: string): { type: 'text', text: string }[]
  }
  execute(args: unknown, exec: Omit<ApprovalRequest, 'toolName'>): Promise<string>
}

interface ApprovalHost extends Context {
  agents: {
    create(input: { sessionId: SessionId, agentOptions: { provider: string, model: string } }): Promise<{ agent: HostAgent }>
  }
  tools: { register(tool: HostTool): void }
  approval: { request(request: ApprovalRequest): Promise<string> }
  tokenMeter: { measure(session: HostSession): unknown }
  sessionProjections: {
    snapshot(session: HostSession, keys: readonly ('tokenUsage' | 'contextPressure' | 'sessionStats')[]): {
      values: { tokenUsage?: unknown, contextPressure?: unknown, sessionStats?: unknown }
    }
  }
}

interface ApprovalSession {
  agent: HostAgent
  requested: Promise<ToolCallId>
  approve(): void
}

interface HostMeter {
  tokenUsage(session: HostSession): unknown
  contextPressure(session: HostSession): unknown
  sessionStats(session: HostSession): unknown
  measure(session: HostSession): unknown
  deriveTurnTokenUsage(events: readonly HostSessionEvent[]): unknown
}

/** 旧的宿主夹具目录可能只含审批测试需要的模块。 */
export function hasDshMetrics(options: { timeContext?: boolean } = {}): boolean {
  const root = process.env.DSH_TEST_HOST_ROOT
  if (root === undefined) return false
  const resolve = createRequire(join(root, 'package.json')).resolve
  try {
    resolve('@deepseek-ai/dsh-token-meter')
    resolve('@deepseek-ai/dsh-token-meter/client')
    resolve('@deepseek-ai/dsh-session-stats')
    if (options.timeContext) resolve('@deepseek-ai/dsh-time-context')
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error
      && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')) return false
    throw error
  }
}

export async function openDshStopHost(
  adapter: LlmAdapter,
  tool: ToolSchema,
  options: { tokenMeter?: boolean, timeContext?: boolean, pauseAtCall?: number } = {},
): Promise<{
  start(sessionId: SessionId, prompt: string): Promise<ApprovalSession>
  meter?: HostMeter
  close(): Promise<void>
}> {
  const root = process.env.DSH_TEST_HOST_ROOT
  if (root === undefined) throw new Error('DSH_TEST_HOST_ROOT must point to a DSH runtime package directory')
  const resolve = createRequire(join(root, 'package.json')).resolve
  async function load<T>(name: string): Promise<T> {
    const url = pathToFileURL(resolve(`@deepseek-ai/${name}`)).href
    return await import(/* @vite-ignore */ url) as T
  }
  const { Context: HostContext } = await load<{ Context: new () => ApprovalHost }>('cordis')
  const ctx = new HostContext()
  const approvals = new Map<SessionId, {
    requested: PromiseWithResolvers<ToolCallId>
    answer: PromiseWithResolvers<ApprovalAnswer>
    calls: number
  }>()
  let meter: HostMeter | undefined
  try {
    // 0.3 把会话数据和会话服务分开。未安装持久化后端时只使用内存中的事件。
    const session = await load<{ default?: Plugin }>('dsh-session')
    const splitSession = session.default === undefined
    const services = splitSession ? ['dsh-session-data-persisted', 'dsh-session-store'] : ['dsh-session']
    for (const name of ['dsh-llm', ...services, 'dsh-session-projection', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-user-approval']) {
      await ctx.plugin((await load<{ default: Plugin }>(name)).default)
    }
    if (options.tokenMeter === true) {
      const { default: tokenMeter } = await load<{ default?: Plugin }>('dsh-token-meter')
      const { deriveTurnTokenUsage } = await load<{ deriveTurnTokenUsage?: unknown }>('dsh-token-meter/client')
      if (typeof tokenMeter !== 'function' || typeof deriveTurnTokenUsage !== 'function') {
        throw new TypeError('DSH token meter exports are unavailable')
      }
      await ctx.plugin(tokenMeter)
      await ctx.plugin(await load<Plugin>('dsh-session-stats'))
      meter = {
        tokenUsage: session => ctx.sessionProjections.snapshot(session, ['tokenUsage']).values.tokenUsage,
        contextPressure: session => ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure,
        sessionStats: session => ctx.sessionProjections.snapshot(session, ['sessionStats']).values.sessionStats,
        measure: session => ctx.tokenMeter.measure(session),
        deriveTurnTokenUsage: events => deriveTurnTokenUsage(events),
      }
    }
    await ctx.plugin(await load<Plugin>(splitSession ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native'))
    await ctx.plugin((await load<{ default: Plugin }>('dsh-agent-loop')).default, splitSession ? {} : { agents: [] })
    if (options.timeContext) {
      await ctx.plugin(await load<Plugin>('dsh-time-context'), { refreshIntervalMs: 0 })
    }
    ctx.llm.registerAdapter(['cursor'], adapter)
    const onApproval = ctx.on as (event: 'approval/request', answer: (request: ApprovalRequest) => Promise<ApprovalAnswer>) => void
    onApproval.call(ctx, 'approval/request', async (request) => {
      const approval = approvals.get(request.agent.id)
      if (approval === undefined) return 'rejected'
      if (++approval.calls < (options.pauseAtCall ?? 1)) return 'allowed-once'
      approval.requested.resolve(request.callId)
      return approval.answer.promise
    })
    ctx.tools.register({
      ...tool,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(_args, { agent, callId, signal }): Promise<string> {
        const answer = await ctx.approval.request({ agent, toolName: tool.name, callId, signal })
        if (answer !== 'allowed-once') throw new Error('approval was not granted')
        return `approved ${agent.id}`
      },
    })
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
  return {
    ...meter === undefined ? {} : { meter },
    async start(sessionId, prompt): Promise<ApprovalSession> {
      const requested = Promise.withResolvers<ToolCallId>()
      const answer = Promise.withResolvers<ApprovalAnswer>()
      approvals.set(sessionId, { requested, answer, calls: 0 })
      const { agent } = await ctx.agents.create({ sessionId, agentOptions: { provider: 'cursor', model: 'default' } })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
      return { agent, requested: requested.promise, approve: () => answer.resolve('allowed-once') }
    },
    async close(): Promise<void> {
      for (const { answer } of approvals.values()) answer.resolve('rejected')
      await ctx.fiber.dispose()
    },
  }
}
