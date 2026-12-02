import { ChildProcess, spawn as spawnProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearCursorVault, readCurrentCursorCredential, writeCursorVault } from '../src/credentials.ts'
import type { CursorLaunchCredential } from '../src/credentials.ts'
import { delegationProcessStateOf, projectedWorkingDirectory } from '../src/delegation-host.ts'
import { createCursorDelegation } from '../src/delegation.ts'
import type { CursorDelegation, CursorDelegationSettings } from '../src/delegation.ts'
import type { SpawnCursorCli } from '../src/delegation-runner.ts'
import type { CursorDelegationPrefs } from '../src/status-paths.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp), realpath: vi.fn(actual.realpath), rm: vi.fn(actual.rm) }
})

const KEY = 'crsr_example_delegation_key_abcd'

function testCredential(apiKey: string): CursorLaunchCredential {
  return { apiKey, source: 'settings', matchesLiveSources: () => true }
}

function refuseUnexpectedSpawn(): never {
  throw new Error('unexpected CLI launch')
}

function observeRemoval(path: string): Promise<void> {
  const remove = vi.mocked(rm).getMockImplementation()
  if (remove === undefined) throw new Error('missing rm implementation')
  const removed = Promise.withResolvers<void>()
  vi.mocked(rm).mockImplementationOnce(async (target, options) => {
    try {
      expect(target).toBe(path)
      await remove(target, options)
      removed.resolve()
    } catch (error) {
      removed.reject(error)
      throw error
    }
  })
  return removed.promise
}

class FakeCli extends EventEmitter {
  readonly stdout = new PassThrough()
  pid?: number

  kill = vi.fn(() => {
    queueMicrotask(() => this.emit('close', null))
    return true
  })

  frame(value: object): void {
    this.stdout.write(`${JSON.stringify(value)}\n`)
  }

  finish(sessionId: string = 'cursor-one', text: string = '已完成'): void {
    this.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-final' })
    this.finishWithResult(sessionId, text)
  }

  finishWithResult(sessionId: string = 'cursor-one', text: string = '已完成'): void {
    this.frame({
      type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: text,
      usage: { inputTokens: 17, outputTokens: 4, cacheReadTokens: 12, cacheWriteTokens: 3 },
    })
    this.stdout.end()
    this.emit('close', 0)
  }
}

describe('Cursor 委派入口', () => {
  let workspace: string
  let now = Date.now()
  const bridges: CursorDelegation[] = []

  beforeEach(async () => {
    now += 2 * 60 * 60 * 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    workspace = await realpath(await mkdtemp(join(tmpdir(), 'cursor-workspace-')))
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await Promise.all(bridges.splice(0).map(bridge => bridge.dispose()))
    await rm(workspace, { recursive: true, force: true })
  })

  function fixture(
    prefs: Partial<CursorDelegationPrefs> = {},
    directories: {
      workingDir?: string
      allowedDirs?: readonly string[]
      projectedDirectory?(session: unknown): string | null | undefined
    } = {},
    resolveApiKey: (signal: AbortSignal) => Promise<string | CursorLaunchCredential | undefined> = async () => KEY,
    locateCli: (signal: AbortSignal) => string | undefined | Promise<string | undefined> = () => join(workspace, 'index.js'),
  ) {
    const preferences: CursorDelegationPrefs = { enabled: true, permissionMode: 'read-only', sessionContinuity: 'auto', ...prefs }
    const children = new Map<number, PromiseWithResolvers<FakeCli>>()
    let nextChild = 0
    const childStarted = (index: number): PromiseWithResolvers<FakeCli> => {
      const existing = children.get(index)
      if (existing !== undefined) return existing
      const started = Promise.withResolvers<FakeCli>()
      children.set(index, started)
      return started
    }
    const warn = vi.fn<(text: string) => void>()
    const spawn = vi.fn<SpawnCursorCli>(() => {
      const child = new FakeCli()
      childStarted(nextChild).resolve(child)
      nextChild += 1
      return child
    })
    const bridge = createCursorDelegation({
      settings: () => ({ ...preferences, workingDir: directories.workingDir ?? '', allowedDirs: directories.allowedDirs ?? [] }),
      async resolveCredential(signal) {
        const credential = await resolveApiKey(signal)
        return typeof credential === 'string' ? testCredential(credential) : credential
      },
      locateCli,
      ...(directories.projectedDirectory === undefined ? {} : { projectedDirectory: directories.projectedDirectory }),
      spawn,
      warn,
    })
    bridges.push(bridge)
    const invocation = (id = 'dsh-one') => ({ agent: { id, session: { header: { cwd: workspace } } } })
    const childAt = (index: number): Promise<FakeCli> => childStarted(index).promise
    return { bridge, preferences, spawn, childAt, invocation, warn }
  }

  it('只读默认档不启动 CLI；单次切到可改文件或全部放行才启动', async () => {
    const { bridge, spawn, childAt, invocation } = fixture()
    const invoke = (permissionMode?: string) => bridge.tool.execute({ message: '检查改动', permission_mode: permissionMode }, invocation())
    expect(await invoke()).toMatchObject({ ok: false, text: expect.stringContaining('只读') })
    expect(spawn).not.toHaveBeenCalled()

    const editing = invoke('edit')
    ;(await childAt(0)).finish()
    expect(await editing).toMatchObject({ ok: true, text: '已完成', usage: { inputTokens: 17, outputTokens: 4 } })
    expect(spawn).toHaveBeenLastCalledWith(process.execPath, [
      join(workspace, 'index.js'), '-p', '--output-format', 'stream-json', '--stream-partial-output', 'agent', '--', '检查改动',
    ], expect.objectContaining({ shell: false, cwd: workspace, env: expect.objectContaining({ CURSOR_API_KEY: KEY }) }))

    const full = invoke('full')
    ;(await childAt(1)).finish()
    expect(await full).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1]).toContain('--force')
    expect(await invoke()).toMatchObject({ ok: false })
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  function finishUsageRun(child: FakeCli, terminal: object): void {
    // 逐轮帧可以确认模型轮次，即使终止帧不含汇总用量。
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-1' })
    child.frame({ type: 'result', ...terminal })
    child.stdout.end()
    child.emit('close', 0)
  }

  it.each([
    {
      name: '未上报汇总用量',
      reported: {},
      expectedUsage: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null },
      summary: '输入 未知，输出 未知，缓存读取 未知，缓存写入 未知',
    },
    {
      name: '只上报部分用量',
      reported: { usage: { inputTokens: 23, cacheReadTokens: 0 } },
      expectedUsage: { inputTokens: 23, outputTokens: null, cacheReadTokens: 0, cacheWriteTokens: null },
      summary: '输入 23，输出 未知，缓存读取 0，缓存写入 未知',
    },
    {
      name: '部分用量的类型或数值无效',
      reported: { usage: { inputTokens: '19', outputTokens: -1, cacheReadTokens: 8, cacheWriteTokens: 1.5 } },
      expectedUsage: { inputTokens: null, outputTokens: null, cacheReadTokens: 8, cacheWriteTokens: null },
      summary: '输入 未知，输出 未知，缓存读取 8，缓存写入 未知',
    },
    {
      name: '明确上报零用量',
      reported: { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      expectedUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      summary: '输入 0，输出 0，缓存读取 0，缓存写入 0',
    },
    {
      name: '上报全部用量',
      reported: { usage: { inputTokens: 17, outputTokens: 4, cacheReadTokens: 12, cacheWriteTokens: 3 } },
      expectedUsage: { inputTokens: 17, outputTokens: 4, cacheReadTokens: 12, cacheWriteTokens: 3 },
      summary: '输入 17，输出 4，缓存读取 12，缓存写入 3',
    },
  ])('$name 时，工具和命令返回相同的委派用量', async ({ reported, expectedUsage, summary }) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const args = { message: '检查' }
    const terminal = { subtype: 'success', is_error: false, result: '已完成', ...reported }
    const text = `已完成\n\nCursor 用量：${summary} token。`

    const tool = bridge.tool.execute(args, invocation())
    finishUsageRun(await childAt(0), terminal)
    const result = await tool
    expect(result).toEqual({ ok: true, text: '已完成', usage: expectedUsage, truncated: false })
    expect(bridge.tool.output.render(args, result)).toEqual([{ type: 'text', text }])

    const command = bridge.command.handler({ ...invocation(), rawInput: '--edit 检查' })
    finishUsageRun(await childAt(1), terminal)
    expect(await command).toEqual({ kind: 'success', text })
  })

  it('CLI 返回 -0 时保留已知零，超出安全整数的用量视为未知', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const result = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-1' })
    // 保留 CLI 实际可送入的 -0，JSON.stringify 会提前把它写成 0。
    const terminal = JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: '已完成',
      usage: { inputTokens: 0, cacheWriteTokens: Number.MAX_SAFE_INTEGER + 1 },
    }).replace('"inputTokens":0', '"inputTokens":-0')
    child.stdout.end(`${terminal}\n`)
    child.emit('close', 0)
    expect(await result).toMatchObject({
      ok: true,
      usage: { inputTokens: 0, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null },
    })
  })

  const hostRoot = process.env.DSH_TEST_HOST_ROOT
  it.skipIf(hostRoot === undefined)('原版 DSH 接受 cursor_ask 输出定义与 CLI 返回的零和未知用量', async () => {
    if (hostRoot === undefined) throw new Error('DSH_TEST_HOST_ROOT is required')
    const resolve = createRequire(join(hostRoot, 'package.json')).resolve
    const toolsUrl = pathToFileURL(resolve('@deepseek-ai/dsh-tools')).href
    const { assertSupportedJsonSchema, validateJsonSchemaValue }: {
      assertSupportedJsonSchema(schema: unknown): void
      validateJsonSchemaValue(schema: unknown, value: unknown): readonly string[]
    } = await import(/* @vite-ignore */ toolsUrl)
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const { schema } = bridge.tool.output
    // DSH 的 tools.register 在写入注册表之前调用同一校验。
    expect(() => assertSupportedJsonSchema(schema)).not.toThrow()

    const result = bridge.tool.execute({ message: '检查' }, invocation())
    finishUsageRun(await childAt(0), {
      subtype: 'success', is_error: false, result: '已完成', usage: { inputTokens: 0 },
    })
    const value = await result
    expect(value).toMatchObject({ ok: true })
    expect(validateJsonSchemaValue(schema, value)).toEqual([])
  })

  it('委派用量的四个字段按宿主支持的格式声明整数或 null', () => {
    const { bridge } = fixture()
    const tokenCount = { oneOf: [{ type: 'integer' }, { type: 'null' }] }
    expect(bridge.tool.output.schema).toHaveProperty('properties.usage.properties', {
      inputTokens: tokenCount,
      outputTokens: tokenCount,
      cacheReadTokens: tokenCount,
      cacheWriteTokens: tokenCount,
    })
  })

  it('委派用量未知时仍截断长答复并标明', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const command = bridge.command.handler({ ...invocation(), rawInput: '--edit 检查' })
    finishUsageRun(await childAt(0), { subtype: 'success', is_error: false, result: '文'.repeat(25_000) })

    expect(await command).toEqual({
      kind: 'success',
      text: `${'文'.repeat(20_000)}\n\n[Cursor 回复已截断]\n\n`
        + 'Cursor 用量：输入 未知，输出 未知，缓存读取 未知，缓存写入 未知 token。',
    })
  })

  it('未上报委派用量时，失败结果仍只显示受控错误', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const command = bridge.command.handler({ ...invocation(), rawInput: '--edit 检查' })
    finishUsageRun(await childAt(0), { subtype: 'error', is_error: true, result: 'CLI 错误详情' })

    expect(await command).toEqual({ kind: 'error', text: 'Cursor CLI 未能完成委派。' })
  })

  it('委派固定使用内存凭据存储，不继承宿主的文件存储选择', async () => {
    vi.stubEnv('AGENT_CLI_CREDENTIAL_STORE', 'file')
    const { bridge, spawn, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    ;(await childAt(0)).finish()
    expect(await pending).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[2].env).toMatchObject({
      AGENT_CLI_CREDENTIAL_STORE: 'memory',
      CURSOR_API_KEY: KEY,
    })
    expect(process.env.AGENT_CLI_CREDENTIAL_STORE).toBe('file')
  })

  it('只有 PATH 上的同名程序时，委派不会启动进程或交出 Key', async () => {
    const tools = join(workspace, 'tools')
    await mkdir(tools)
    await writeFile(join(tools, 'cursor-agent.cmd'), '@echo off\n')
    await writeFile(join(tools, 'index.js'), 'export {}\n')
    vi.stubEnv('LOCALAPPDATA', join(workspace, 'missing'))
    vi.stubEnv('HOME', join(workspace, 'missing'))
    vi.stubEnv('PATH', tools)
    const spawn = vi.fn<SpawnCursorCli>(refuseUnexpectedSpawn)
    const bridge = createCursorDelegation({
      settings: () => ({ enabled: true, permissionMode: 'edit', sessionContinuity: 'off', workingDir: '', allowedDirs: [] }),
      resolveCredential: async () => testCredential(KEY),
      spawn,
    })
    bridges.push(bridge)
    const result = await bridge.tool.execute({ message: '检查' }, { agent: { id: 'dsh-one', session: { header: { cwd: workspace } } } })
    expect(result).toMatchObject({ ok: false, text: expect.stringContaining('未找到 Cursor CLI') })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('/cursor 以只读档评审，单次 --edit 不转发也不改变默认档', async () => {
    const { bridge, spawn, childAt, invocation } = fixture({ permissionMode: 'full' })
    const command = (rawInput: string) => bridge.command.handler({ ...invocation(), rawInput })
    expect(await command('  ')).toMatchObject({ kind: 'error', text: expect.stringContaining('只读') })
    await expect(bridge.command.handler(invocation())).resolves.toMatchObject({ kind: 'error', text: expect.stringContaining('只读') })
    expect(spawn).not.toHaveBeenCalled()

    const review = command(' --edit ')
    ;(await childAt(0)).finish()
    expect(await review).toMatchObject({ kind: 'success', text: expect.stringContaining('已完成') })
    expect(spawn.mock.lastCall?.[1].at(-1)).toContain('评审当前工作区里未提交的改动')
    expect(spawn.mock.lastCall?.[1]).not.toContain('--force')

    const edit = command(' --edit\n修正测试')
    ;(await childAt(1)).finish()
    await edit
    expect(spawn.mock.lastCall?.[1].slice(-2)).toEqual(['--', '修正测试'])
    expect(spawn.mock.lastCall?.[1]).not.toContain('--edit')

    const custom = command(' 看一下 --edit 的用法')
    ;(await childAt(2)).finish()
    await custom
    expect(spawn.mock.lastCall?.[1]).toContain('--force')
    expect(spawn.mock.lastCall?.[1].at(-1)).toBe('看一下 --edit 的用法')
  })

  it('/cursor 没有会话工作区时不使用配置的默认目录，工具调用仍可使用', async () => {
    const { bridge, spawn, childAt } = fixture({ permissionMode: 'edit' }, { workingDir: workspace })
    const invocation = { agent: { id: 'dsh-one', session: { header: {} } } }
    await spawn.withImplementation(refuseUnexpectedSpawn, async () => {
      expect(await bridge.command.handler({ ...invocation, rawInput: '--edit 继续' }))
        .toMatchObject({ kind: 'error', text: expect.stringContaining('会话没有工作区') })
      expect(spawn).not.toHaveBeenCalled()
    })

    const tool = bridge.tool.execute({ message: '继续' }, invocation)
    ;(await childAt(0)).finish()
    expect(await tool).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[2].cwd).toBe(workspace)
  })

  it.each(['snapshot', 'stateOf'] as const)('/cursor 按 %s 投影启动，区分未记录、/cd 和显式清空', async (api) => {
    const afterCd = join(workspace, 'after-cd')
    await mkdir(afterCd)
    const ctx = new Context()
    let projection: string | null | undefined
    const snapshot = vi.fn(() => ({ values: projection === undefined ? {} : { workingDirectory: projection } }))
    const stateOf = vi.fn(() => projection)
    const releaseProjection = ctx.provide('sessionProjections', api === 'snapshot' ? { snapshot, stateOf } : { stateOf })
    const { bridge, spawn, childAt, invocation } = fixture({ permissionMode: 'edit' }, {
      workingDir: workspace,
      projectedDirectory: session => projectedWorkingDirectory(ctx, session),
    })
    const call = { ...invocation(), rawInput: '--edit 检查' }
    try {
      const original = bridge.command.handler(call)
      ;(await childAt(0)).finish()
      expect(await original).toMatchObject({ kind: 'success' })
      expect(spawn.mock.lastCall?.[2].cwd).toBe(workspace)

      projection = afterCd
      const changed = bridge.command.handler(call)
      ;(await childAt(1)).finish()
      expect(await changed).toMatchObject({ kind: 'success' })
      expect(spawn.mock.lastCall?.[2].cwd).toBe(afterCd)

      projection = null
      await spawn.withImplementation(refuseUnexpectedSpawn, async () => {
        expect(await bridge.command.handler(call))
          .toMatchObject({ kind: 'error', text: expect.stringContaining('会话没有工作区') })
      })
      expect(spawn).toHaveBeenCalledTimes(2)
      if (api === 'snapshot') {
        expect(snapshot).toHaveBeenCalledWith(call.agent.session, ['workingDirectory'])
        expect(stateOf).not.toHaveBeenCalled()
      } else {
        expect(stateOf).toHaveBeenCalledWith(call.agent.session, 'workingDirectory')
      }
    } finally {
      await releaseProjection()
    }
  })

  it('拒绝非法权限档和模型；有效模型变体在工具和命令中作为一个参数传递', async () => {
    const { bridge, spawn, childAt, invocation } = fixture()
    const model = 'claude-opus-4-8[context=1m,effort=high,fast=false]'
    expect(await bridge.tool.execute({ message: '开始', permission_mode: 'override' }, invocation()))
      .toEqual({ ok: false, text: expect.stringContaining('read-only, edit, full') })
    await spawn.withImplementation(refuseUnexpectedSpawn, async () => {
      expect(await bridge.tool.execute({ message: '开始', permission_mode: 'edit', model: '--force' }, invocation()))
        .toEqual({ ok: false, text: expect.stringContaining('模型') })
      expect(spawn).not.toHaveBeenCalled()
    })

    const tool = bridge.tool.execute({ message: '--force', permission_mode: 'edit', model }, invocation())
    ;(await childAt(0)).finish()
    expect(await tool).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1].slice(-5)).toEqual(['--model', model, 'agent', '--', '--force'])

    const command = bridge.command.handler({ ...invocation(), rawInput: ` --model ${model} --edit 检查解析器` })
    ;(await childAt(1)).finish()
    expect(await command).toMatchObject({ kind: 'success' })
    const args = spawn.mock.lastCall?.[1] ?? []
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', model])
    expect(args.slice(-2)).toEqual(['--', '检查解析器'])
  })

  it('工具与命令使用同一会话历史，不跨 DSH 会话和权限档，且可以关闭', async () => {
    const { bridge, preferences, spawn, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const startTool = (session = 'dsh-one', mode = 'edit') => bridge.tool.execute({
      message: '继续', permission_mode: mode,
    }, invocation(session))
    const first = startTool()
    ;(await childAt(0)).finish('cursor-one')
    await first

    const next = bridge.command.handler({ ...invocation(), rawInput: '--edit 接着做' })
    ;(await childAt(1)).finish('cursor-two')
    await next
    expect(spawn.mock.calls[1]?.[1].slice(-5)).toEqual(['--resume', 'cursor-one', 'agent', '--', '接着做'])

    const separate = startTool('dsh-two')
    ;(await childAt(2)).finish('cursor-other')
    await separate
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')

    const full = startTool('dsh-one', 'full')
    ;(await childAt(3)).finish('cursor-full')
    await full
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')

    preferences.sessionContinuity = 'off'
    const off = startTool('dsh-one', 'full')
    ;(await childAt(4)).finish('cursor-off')
    await off
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')

    preferences.sessionContinuity = 'auto'
    const on = startTool('dsh-one', 'full')
    ;(await childAt(5)).finish()
    await on
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')
  })

  it('CLI 未能启动时保留上次成功的续接记录', async () => {
    const { bridge, childAt, spawn, invocation } = fixture({ permissionMode: 'edit' })
    const invoke = () => bridge.tool.execute({ message: '继续' }, invocation())
    const first = invoke()
    ;(await childAt(0)).finish('cursor-saved')
    expect(await first).toMatchObject({ ok: true })

    spawn.mockImplementationOnce(() => { throw new Error('cannot spawn') })
    expect(await invoke()).toEqual({ ok: false, text: expect.stringContaining('启动') })
    const missing = invoke()
    const child = await childAt(1)
    expect(spawn.mock.lastCall?.[1]).toContain('cursor-saved')
    child.emit('error', new Error('cannot spawn'))
    child.emit('close', null)
    expect(await missing).toEqual({ ok: false, text: expect.stringContaining('启动') })

    const next = invoke()
    ;(await childAt(2)).finish()
    expect(await next).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1]).toContain('cursor-saved')
  })

  it('Node 未加载 CLI 入口时保留续接；CLI 已进入会话后失败则不继续该会话', async () => {
    const { bridge, childAt, spawn, invocation } = fixture({ permissionMode: 'edit' })
    const invoke = () => bridge.tool.execute({ message: '继续' }, invocation())
    const first = invoke()
    ;(await childAt(0)).finish('cursor-saved')
    expect(await first).toMatchObject({ ok: true })

    // 默认夹具入口不存在。启动真正的 Node，但不会运行 Cursor 或访问网络。
    spawn.mockImplementationOnce((file, args, options) => spawnProcess(file, args, options))
    expect(await invoke()).toMatchObject({ ok: false })

    const failed = invoke()
    const child = await childAt(1)
    expect(spawn.mock.lastCall?.[1]).toContain('cursor-saved')
    child.frame({ type: 'system', subtype: 'init', session_id: 'cursor-saved' })
    child.stdout.end()
    child.emit('close', 1)
    expect(await failed).toMatchObject({ ok: false })

    const next = invoke()
    ;(await childAt(2)).finish()
    expect(await next).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')
  })

  it('准备期间 CLI 安装入口变更时使用最新入口', async () => {
    const waiting = Promise.withResolvers<void>()
    const key = Promise.withResolvers<string>()
    let entry = join(workspace, 'old', 'index.js')
    const { bridge, childAt, spawn, invocation } = fixture({ permissionMode: 'edit' }, {}, () => {
      waiting.resolve()
      return key.promise
    }, () => entry)
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    await waiting.promise
    entry = join(workspace, 'current', 'index.js')
    key.resolve(KEY)
    ;(await childAt(0)).finish()
    expect(await pending).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1][0]).toBe(entry)
  })

  it.each(['crsr_example_replacement_key_abcd', undefined])('准备期间凭据换成 %s 后不以旧 Key 启动', async (nextKey) => {
    const locating = Promise.withResolvers<void>()
    const entry = Promise.withResolvers<string>()
    let activeKey: string | undefined = KEY
    const { bridge, spawn, childAt, invocation } = fixture({ permissionMode: 'edit' }, {}, async () => activeKey, () => {
      locating.resolve()
      return entry.promise
    })
    const invoke = () => bridge.tool.execute({ message: '检查' }, invocation())
    await spawn.withImplementation(refuseUnexpectedSpawn, async () => {
      const pending = invoke()
      await locating.promise
      activeKey = nextKey
      entry.resolve(join(workspace, 'index.js'))
      expect(await pending).toEqual({ ok: false, text: expect.stringContaining('凭据已变更') })
      expect(spawn).not.toHaveBeenCalled()
    })

    if (nextKey === undefined) {
      await spawn.withImplementation(refuseUnexpectedSpawn, async () => {
        expect(await invoke()).toMatchObject({ ok: false, text: expect.stringContaining('配置 Cursor API Key') })
        expect(spawn).not.toHaveBeenCalled()
      })
    } else {
      const pending = invoke()
      ;(await childAt(0)).finish()
      expect(await pending).toMatchObject({ ok: true })
      expect(spawn.mock.lastCall?.[2].env.CURSOR_API_KEY).toBe(nextKey)
    }
  })

  it('清除设置后保管库暂时仍有同值的旧 Key，已准备的调用不得启动', async () => {
    const env = { DSH_HOME: join(workspace, 'test-vault') }
    await writeCursorVault(KEY, env)
    let configured: string | undefined = KEY
    const locating = Promise.withResolvers<void>()
    const entry = Promise.withResolvers<string>()
    const { bridge, spawn, invocation } = fixture({ permissionMode: 'edit' }, {},
      signal => readCurrentCursorCredential(() => configured, signal, env), () => {
        locating.resolve()
        return entry.promise
      })
    spawn.mockImplementation(refuseUnexpectedSpawn)
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    await locating.promise
    configured = undefined
    entry.resolve(join(workspace, 'index.js'))
    expect(await pending).toEqual({ ok: false, text: expect.stringContaining('凭据已变更') })
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each([undefined, 'crsr_example_replaced_vault_key_abcd'])('最终目录检查期间保管库换成 %s，不以旧 Key 启动', async (nextKey) => {
    const env = { DSH_HOME: join(workspace, 'test-vault') }
    await writeCursorVault(KEY, env)
    const { bridge, spawn, invocation, childAt } = fixture({ permissionMode: 'edit' }, {},
      signal => readCurrentCursorCredential(() => undefined, signal, env))
    const checkingDirectory = Promise.withResolvers<void>()
    const allowDirectoryCheck = Promise.withResolvers<void>()
    const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let checks = 0
    const invoke = () => bridge.tool.execute({ message: '检查' }, invocation())

    await spawn.withImplementation(refuseUnexpectedSpawn, () => vi.mocked(realpath).withImplementation(async (path, options) => {
      if (path === workspace && ++checks === 2) {
        checkingDirectory.resolve()
        await allowDirectoryCheck.promise
      }
      return disk.realpath(path, options)
    }, async () => {
      const pending = invoke()
      await checkingDirectory.promise
      try {
        if (nextKey === undefined) {
          await clearCursorVault(env)
        } else {
          await writeCursorVault(nextKey, env)
        }
      } finally {
        allowDirectoryCheck.resolve()
      }
      expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('凭据已变更') })
      expect(spawn).not.toHaveBeenCalled()
    }))

    if (nextKey !== undefined) {
      const pending = invoke()
      ;(await childAt(0)).finish()
      expect(await pending).toMatchObject({ ok: true })
      expect(spawn.mock.lastCall?.[2].env.CURSOR_API_KEY).toBe(nextKey)
    }
  })

  it('凭据读取挂起时卸载不等待，迟到的凭据也不会启动 CLI', async () => {
    const reading = Promise.withResolvers<AbortSignal>()
    const key = Promise.withResolvers<string>()
    const { bridge, spawn, invocation } = fixture({ permissionMode: 'edit' }, {}, (signal) => {
      reading.resolve(signal)
      return key.promise
    })
    const pending = bridge.command.handler({ ...invocation(), rawInput: '--edit 检查' })
    const signal = await reading.promise
    try {
      const unload = bridge.dispose()
      expect(await Promise.race([Promise.all([pending, unload]), new Promise(resolve => setImmediate(() => resolve(null)))]))
        .toEqual([{ kind: 'error', text: expect.stringContaining('已取消') }, undefined])
      expect(bridge.progress('dsh-one')).toBeNull()
      expect(signal.aborted).toBe(true)
    } finally {
      key.resolve(KEY)
      await pending
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('查找 CLI 入口挂起时也结束准备，迟到的入口不会被启动', async () => {
    const locating = Promise.withResolvers<void>()
    const entry = Promise.withResolvers<string>()
    const { bridge, spawn, invocation } = fixture({ permissionMode: 'edit' }, {}, async () => KEY, () => {
      locating.resolve()
      return entry.promise
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    spawn.mockImplementationOnce(() => { throw new Error('unexpected CLI launch') })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    await locating.promise
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await Promise.race([pending, Promise.resolve(null)]))
        .toEqual({ ok: false, text: 'Cursor 委派准备超时。' })
    } finally {
      entry.resolve(join(workspace, 'index.js'))
      await pending
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('目录准备超时会结束委派，迟到的临时目录仍会被删除', async () => {
    const { bridge, spawn } = fixture({ permissionMode: 'edit' })
    const opening = Promise.withResolvers<string>()
    const allowDirectory = Promise.withResolvers<void>()
    const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(mkdtemp).mockImplementationOnce(async (prefix) => {
      const path = await disk.mkdtemp(prefix, 'utf8')
      opening.resolve(path)
      await allowDirectory.promise
      return path
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    spawn.mockImplementationOnce(() => { throw new Error('unexpected CLI launch') })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    const temporary = await opening.promise
    const removed = observeRemoval(temporary)
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await Promise.race([pending, Promise.resolve(null)])).toEqual({
        ok: false, text: expect.stringContaining('准备超时'),
      })
      expect(bridge.progress('dsh-one')).toBeNull()
    } finally {
      allowDirectory.resolve()
      await pending
      await removed
    }
    await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('成功 close 后消费结果前发生取消，既不返回成功也不保存会话号', async () => {
    const { bridge, childAt, spawn, invocation } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    const pending = bridge.tool.execute({ message: '检查' }, { ...invocation(), signal: controller.signal })
    ;(await childAt(0)).finish('cursor-cancelled')
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('已取消') })

    const next = bridge.tool.execute({ message: '再次检查' }, invocation())
    ;(await childAt(1)).finish()
    expect(await next).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')
  })

  it('临时目录清理完成前取消，不返回成功', async () => {
    const { bridge, childAt } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    const cleanupStarted = Promise.withResolvers<void>()
    const cleanupAllowed = Promise.withResolvers<void>()
    const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(rm).mockImplementationOnce(async (path, options) => {
      cleanupStarted.resolve()
      await cleanupAllowed.promise
      await disk.rm(path, options)
    })

    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, {
      agent: { id: 'dsh-one' }, signal: controller.signal,
    })
    ;(await childAt(0)).finish()
    try {
      await cleanupStarted.promise
      controller.abort()
    } finally {
      cleanupAllowed.resolve()
    }
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('已取消') })
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it('运行中只显示当前会话的工具次数与去重后的输出字数，结束时清除', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    const pending = bridge.tool.execute({ message: '检查' }, { ...invocation(), signal: controller.signal })
    const child = await childAt(0)
    try {
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 0, chars: 0 })
      const message = { content: [{ type: 'text', text: '你好🧪' }] }
      child.frame({ type: 'assistant', timestamp_ms: 1, message })
      child.frame({ type: 'assistant', timestamp_ms: 2, model_call_id: 'duplicate', message })
      child.frame({ type: 'assistant', message })
      child.frame({ type: 'thinking', model_call_id: 'duplicate', text: '隐藏的思考' })
      child.frame({ type: 'tool_call', subtype: 'started', call_id: 'cmd-1', tool_call: { input: KEY } })
      child.frame({ type: 'tool_call', subtype: 'completed', call_id: 'cmd-1' })
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 1, chars: 3 })
      expect(bridge.progress('dsh-two')).toBeNull()
      child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'duplicate' })
      child.finishWithResult('cursor-one', `输出 ${KEY}`)
      expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
      expect(bridge.progress('dsh-one')).toBeNull()
    } finally {
      controller.abort()
      await pending
    }
  })

  it.each(['cursor_ask', '/cursor'] as const)('%s 在原 A12 替身帧序列中显示正文计数', async (entry) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    const context = { ...invocation(), signal: controller.signal }
    const pending = entry === 'cursor_ask'
      ? bridge.tool.execute({ message: '检查' }, context)
      : bridge.command.handler({ ...context, rawInput: '--edit 检查' })
    const child = await childAt(0)
    try {
      child.frame({ type: 'system', subtype: 'init', session_id: 'qa-fixture-cli-session' })
      child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'qa-round-1' })
      child.frame({
        type: 'assistant', timestamp_ms: 1, model_call_id: 'qa-round-1',
        message: { content: [{ type: 'text', text: '等待期间文字' }] },
      })
      child.frame({ type: 'tool_call', subtype: 'started', call_id: 'qa-tool-1', model_call_id: 'qa-round-1' })
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 1, chars: 6 })
      expect(bridge.progress('dsh-two')).toBeNull()

      child.finishWithResult('qa-fixture-cli-session')
      expect(await pending).toMatchObject(entry === 'cursor_ask' ? { ok: true } : { kind: 'success' })
      expect(bridge.progress('dsh-one')).toBeNull()
    } finally {
      controller.abort()
      await pending
    }
  })

  it.each([
    ['cursor_ask', '完成'], ['cursor_ask', '失败'], ['cursor_ask', '取消'],
    ['/cursor', '完成'], ['/cursor', '失败'], ['/cursor', '取消'],
  ] as const)('%s 的分片和累计快照按会话计数，%s后清除', async (entry, end) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    const context = { ...invocation(), signal: controller.signal }
    const pending = entry === 'cursor_ask'
      ? bridge.tool.execute({ message: '检查' }, context)
      : bridge.command.handler({ ...context, rawInput: '--edit 检查' })
    const child = await childAt(0)
    const assistant = (text: string, timestamp?: number, modelCallId = 'model-1') => {
      child.frame({
        type: 'assistant', model_call_id: modelCallId,
        ...(timestamp === undefined ? {} : { timestamp_ms: timestamp }),
        message: { content: [{ type: 'text', text }] },
      })
    }
    try {
      assistant('甲🧪', 1)
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 0, chars: 2 })
      assistant('乙', 2)
      expect(bridge.progress('dsh-one')?.chars).toBe(3)
      assistant('乙', 2)
      expect(bridge.progress('dsh-one')?.chars).toBe(3)
      assistant('甲🧪乙')
      expect(bridge.progress('dsh-one')?.chars).toBe(3)
      assistant('甲🧪乙丙', 3)
      expect(bridge.progress('dsh-one')?.chars).toBe(4)
      child.frame({ type: 'tool_call', subtype: 'started', call_id: 'tool-1', model_call_id: 'model-1' })
      assistant('甲🧪乙丙', 3)
      assistant('甲🧪乙')
      assistant('甲🧪', 1)
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 1, chars: 4 })
      expect(bridge.progress('dsh-two')).toBeNull()
      assistant('甲🧪', 4, 'model-2')
      expect(bridge.progress('dsh-one')?.chars).toBe(6)

      if (end === '完成') child.finishWithResult()
      else if (end === '失败') child.emit('close', 1)
      else controller.abort()
      const result = await pending
      const succeeded = end === '完成'
      expect(result).toMatchObject(entry === 'cursor_ask' ? { ok: succeeded } : { kind: succeeded ? 'success' : 'error' })
      if (!succeeded) expect(result.text).toContain(end === '取消' ? '已取消' : '未能完成委派')
      expect(bridge.progress('dsh-one')).toBeNull()
      expect(bridge.progress('dsh-two')).toBeNull()
    } finally {
      controller.abort()
      await pending
    }
  })

  it('有可靠轮次编号时成功答复仍移除当前 Key', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    ;(await childAt(0)).finish('cursor-one', `输出 ${KEY}`)

    expect(await pending).toMatchObject({ ok: true, text: '输出 [redacted]' })
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.each([
    { type: 'retry', subtype: 'starting' },
    { type: 'retry', subtype: 'resuming' },
    { type: 'interaction_query', subtype: 'request' },
    { type: 'tool_call', subtype: 'started', call_id: 'call-1' },
    { type: 'usage', subtype: 'model_call', model_call_id: 'model-first' },
  ])('进度不计入 $type/$subtype 前重发的正文，后续重复输出仍计数', async (boundary) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    const pending = bridge.tool.execute({ message: '检查' }, { ...invocation(), signal: controller.signal })
    const child = await childAt(0)
    let timestamp = 0
    const assistant = (text: string) => {
      timestamp += 1
      child.frame({
        type: 'assistant',
        session_id: 'cursor-one',
        timestamp_ms: timestamp,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      })
    }
    try {
      assistant('你好')
      assistant('🧪')
      expect(bridge.progress('dsh-one')?.chars).toBe(3)
      assistant('你好🧪')
      const beforeBoundary = bridge.progress('dsh-one')?.chars
      child.frame({ ...boundary, session_id: 'cursor-one', timestamp_ms: timestamp })
      expect(bridge.progress('dsh-one')?.chars).toBe(3)
      expect(beforeBoundary).toBe(3)

      assistant('哈')
      assistant('哈')
      assistant('。')
      expect(bridge.progress('dsh-one')?.chars).toBe(6)
      child.finish()
      expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
      expect(bridge.progress('dsh-one')).toBeNull()
    } finally {
      controller.abort()
      await pending
    }
  })

  it('显式目录须在授权范围内，拒绝越界链接和敏感目录', async () => {
    const allowed = join(workspace, 'project')
    const outside = join(workspace, 'sibling')
    const sensitive = join(allowed, '.ssh')
    await mkdir(outside)
    await mkdir(sensitive, { recursive: true })
    const link = join(allowed, 'alias')
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')

    const { bridge, spawn, childAt } = fixture({ permissionMode: 'edit' }, { allowedDirs: [allowed] })
    const invoke = (working_dir: string) => bridge.tool.execute({ message: '检查', working_dir }, {
      agent: { id: 'dsh-one', session: { header: {} } },
    })
    await spawn.withImplementation(refuseUnexpectedSpawn, async () => {
      for (const rejected of [outside, link, sensitive]) {
        expect(await invoke(rejected)).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
        expect(spawn).not.toHaveBeenCalled()
      }
    })
    const accepted = invoke(allowed)
    ;(await childAt(0)).finish()
    expect(await accepted).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[2].cwd).toBe(allowed)
  })

  it('只能显式在临时目录中运行，运行结束删除临时目录且不续接', async () => {
    const { bridge, spawn, childAt } = fixture({ permissionMode: 'edit' })
    const invoke = (allow_unattended: boolean) => bridge.tool.execute({ message: '检查', allow_unattended }, {
      agent: { id: 'dsh-one', session: { header: {} } },
    })
    expect(await invoke(false)).toMatchObject({ ok: false })
    for (let i = 0; i < 2; i += 1) {
      const pending = invoke(true)
      const child = await childAt(i)
      const cwd = spawn.mock.lastCall?.[2].cwd
      if (cwd === undefined) throw new Error('missing temporary directory')
      expect((await stat(cwd)).isDirectory()).toBe(true)
      expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')
      child.finish()
      expect(await pending).toMatchObject({ ok: true })
      await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('准备期间临时目录被替换时，不在新目录启动也不删除它', async () => {
    vi.stubEnv('TEMP', workspace)
    vi.stubEnv('TMP', workspace)
    vi.stubEnv('TMPDIR', workspace)
    const checkingKey = Promise.withResolvers<void>()
    const confirmKey = Promise.withResolvers<string>()
    let reads = 0
    const { bridge, spawn } = fixture({ permissionMode: 'edit' }, {}, async () => {
      if (++reads === 1) return KEY
      checkingKey.resolve()
      return confirmKey.promise
    })
    spawn.mockImplementation(refuseUnexpectedSpawn)
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    await checkingKey.promise
    const name = (await readdir(workspace)).find(path => path.startsWith('cursor-delegation-'))
    if (name === undefined) throw new Error('missing temporary directory')
    const temporary = join(workspace, name)
    try {
      await rename(temporary, join(workspace, 'moved-original'))
      await mkdir(temporary)
    } finally {
      confirmKey.resolve(KEY)
    }
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    expect(spawn).not.toHaveBeenCalled()
    expect((await stat(temporary)).isDirectory()).toBe(true)
  })

  it.each([false, true])('系统临时根位于 DSH 数据目录时拒绝创建（经链接：%s）', async (linked) => {
    const data = join(workspace, 'host-data')
    const inside = join(data, 'tmp')
    await mkdir(inside, { recursive: true })
    let systemTemp = inside
    if (linked) {
      systemTemp = join(workspace, 'tmp-alias')
      await symlink(inside, systemTemp, process.platform === 'win32' ? 'junction' : 'dir')
    }
    vi.stubEnv('DSH_HOME', data)
    vi.stubEnv('TEMP', systemTemp)
    vi.stubEnv('TMP', systemTemp)
    vi.stubEnv('TMPDIR', systemTemp)
    vi.mocked(mkdtemp).mockClear()

    const { bridge, spawn } = fixture({ permissionMode: 'edit' })
    spawn.mockImplementation(refuseUnexpectedSpawn)
    const result = await bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    expect(result).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    expect(mkdtemp).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('临时目录清理失败时记录脱敏诊断，并在重新激活时重试', async () => {
    const { bridge, childAt, spawn, warn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    const child = await childAt(0)
    const temporary = spawn.mock.lastCall?.[2].cwd
    if (temporary === undefined) throw new Error('missing temporary directory')
    try {
      vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error(`${temporary} ${KEY}`), { code: 'EBUSY' }))
      child.finish()
      expect(await pending).toMatchObject({ ok: true })
      expect(warn).toHaveBeenCalledWith('委派临时目录清理失败，已保留待重试。')
      expect((await stat(temporary)).isDirectory()).toBe(true)
      const removed = observeRemoval(temporary)
      fixture()
      await removed
      await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })

  it.each([false, true])('临时目录被同名目录替换后不删除新目录（清理重试：%s）', async (retry) => {
    vi.stubEnv('TEMP', workspace)
    vi.stubEnv('TMP', workspace)
    vi.stubEnv('TMPDIR', workspace)
    const { bridge, childAt, spawn, warn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    const child = await childAt(0)
    const temporary = spawn.mock.lastCall?.[2].cwd
    if (temporary === undefined) throw new Error('missing temporary directory')

    if (retry) {
      vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('operation busy'), { code: 'EBUSY' }))
      child.finish()
      expect(await pending).toMatchObject({ ok: true })
    }
    const original = join(workspace, 'moved-original')
    await rename(temporary, original)
    await mkdir(temporary)
    const marker = join(temporary, 'keep.txt')
    await writeFile(marker, 'replacement')

    if (retry) {
      const attempted = Promise.withResolvers<void>()
      const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      await vi.mocked(rm).withImplementation(async (target, options) => {
        try {
          await disk.rm(target, options)
        } finally {
          if (target === temporary) {
            attempted.resolve()
          }
        }
      }, async () => {
        const remounted = fixture()
        remounted.warn.mockImplementation(() => { attempted.resolve() })
        await attempted.promise
      })
    } else {
      child.finish()
      expect(await pending).toMatchObject({ ok: true })
    }
    expect(await readFile(marker, 'utf8')).toBe('replacement')
    expect((await stat(original)).isDirectory()).toBe(true)
    if (!retry) {
      expect(warn).toHaveBeenCalledWith('委派临时目录身份已变更，已停止清理。')
    }
  })

  it.each([
    { code: 'EACCES', retries: 2 },
    { code: 'EIO', retries: 0 },
  ])('删除报 $code 并停止重试后，新建同名目录不会继承旧记录', async ({ code, retries }) => {
    const { bridge, childAt, spawn, warn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    const child = await childAt(0)
    const temporary = spawn.mock.lastCall?.[2].cwd
    if (temporary === undefined) throw new Error('missing temporary directory')
    const refused = Object.assign(new Error('operation refused'), { code })
    const pendingWarning = '委派临时目录清理失败，已保留待重试。'
    const stoppedWarning = '委派临时目录清理失败，已停止自动重试。'
    try {
      vi.mocked(rm).mockRejectedValueOnce(refused)
      child.finish()
      expect(await pending).toMatchObject({ ok: true })
      expect(warn).toHaveBeenCalledWith(retries === 0 ? stoppedWarning : pendingWarning)
      for (let attempt = 1; attempt <= retries; attempt += 1) {
        vi.mocked(rm).mockRejectedValueOnce(refused)
        const remounted = fixture()
        const warned = Promise.withResolvers<void>()
        remounted.warn.mockImplementation(() => { warned.resolve() })
        await warned.promise
        expect(remounted.warn).toHaveBeenCalledWith(attempt < retries ? pendingWarning : stoppedWarning)
      }
      const removals = () => vi.mocked(rm).mock.calls.filter(([path]) => path === temporary).length
      expect(removals()).toBe(1 + retries)
      fixture()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(removals()).toBe(1 + retries)

      await rm(temporary, { recursive: true, force: true })
      await mkdir(temporary)
      vi.mocked(mkdtemp).mockResolvedValueOnce(temporary)
      const next = fixture({ permissionMode: 'edit' })
      const again = next.bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
      const nextChild = await next.childAt(0)
      vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('operation busy'), { code: 'EBUSY' }))
      nextChild.finish()
      expect(await again).toMatchObject({ ok: true })
      expect(next.warn).toHaveBeenCalledWith(pendingWarning)
      const removed = observeRemoval(temporary)
      fixture()
      await removed
      await expect(stat(temporary)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })

  it('命令和工具共用频率限制，准备失败也计入次数', async () => {
    const { bridge, spawn } = fixture({ permissionMode: 'edit' })
    const args = { message: '检查' }
    for (let i = 0; i < 6; i += 1) {
      expect(await bridge.tool.execute(args, { agent: { id: 'dsh-one' } }))
        .toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    }
    expect(await bridge.command.handler({ rawInput: '检查', agent: { id: 'dsh-one' } }))
      .toMatchObject({ kind: 'error', text: expect.stringContaining('会话每小时上限') })
    for (let i = 0; i < 14; i += 1) {
      expect(await bridge.tool.execute(args, { agent: { id: `dsh-${i}` } })).toMatchObject({ ok: false })
    }
    expect(await bridge.tool.execute(args, { agent: { id: 'dsh-new' } }))
      .toMatchObject({ ok: false, text: expect.stringContaining('宿主每小时上限') })
    now += 3_600_000
    expect(await bridge.tool.execute(args, { agent: { id: 'dsh-one' } }))
      .toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('同进程内重新激活不会重置每小时 20 次的计数', async () => {
    const { bridge } = fixture({ permissionMode: 'edit' })
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const id = `dsh-session-${Math.floor(attempt / 5)}`
      expect(await bridge.tool.execute({ message: '检查' }, { agent: { id } }))
        .toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    }
    await bridge.dispose()
    const remounted = fixture({ permissionMode: 'edit' })
    const invoke = () => remounted.bridge.tool.execute({ message: '检查' }, { agent: { id: 'dsh-new' } })
    expect(await invoke()).toMatchObject({ ok: false, text: expect.stringContaining('宿主每小时上限') })
    now += 3_600_000
    expect(await invoke()).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
  })

  it('宿主根在模块重新导入后继续使用同一进程配额', async () => {
    const root = new Context()
    const deps = {
      settings: (): CursorDelegationSettings => ({
        enabled: true, permissionMode: 'edit', sessionContinuity: 'auto', workingDir: '', allowedDirs: [],
      }),
      resolveCredential: async () => testCredential(KEY),
      locateCli: () => join(workspace, 'index.js'),
    }
    const previous = createCursorDelegation(deps, delegationProcessStateOf(root.extend()))
    bridges.push(previous)
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const id = `before-reload-${Math.floor(attempt / 5)}`
      expect(await previous.tool.execute({ message: '检查' }, { agent: { id } }))
        .toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    }
    await previous.dispose()
    vi.resetModules()
    const reloaded = await import('../src/delegation.ts')
    const host = await import('../src/delegation-host.ts')
    expect(reloaded.createCursorDelegation).not.toBe(createCursorDelegation)
    const next = reloaded.createCursorDelegation(deps, host.delegationProcessStateOf(root.extend()))
    bridges.push(next)
    expect(await next.tool.execute({ message: '检查' }, { agent: { id: 'after-reload' } }))
      .toMatchObject({ ok: false, text: expect.stringContaining('宿主每小时上限') })
  })

  it('账号凭据通过内存模式交给 CLI，切换身份终止运行并丢弃旧续接', async () => {
    const replacement = 'crsr_example_new_account_key'
    let currentKey = KEY
    const { bridge, childAt, spawn, invocation } = fixture({ permissionMode: 'edit' }, {}, async () => {
      const apiKey = currentKey
      return {
        apiKey, source: 'browser-login',
        matchesLiveSources: () => currentKey === apiKey,
        matchesVaultFile: async () => currentKey === apiKey,
      }
    })
    const run = () => bridge.tool.execute({ message: '离线验收' }, invocation())
    const first = run()
    ;(await childAt(0)).finish('example-old-session')
    expect(await first).toMatchObject({ ok: true })
    const pending = run()
    const child = await childAt(1)
    expect(spawn.mock.lastCall?.[1]).toContain('--resume')
    expect(spawn.mock.lastCall?.[2].env).toMatchObject({ CURSOR_API_KEY: KEY, AGENT_CLI_CREDENTIAL_STORE: 'memory' })
    currentKey = replacement
    bridge.invalidateIdentity()
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('已取消') })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')

    const next = run()
    ;(await childAt(2)).finish()
    expect(await next).toMatchObject({ ok: true })
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')
    expect(spawn.mock.lastCall?.[2].env.CURSOR_API_KEY).toBe(replacement)
  })

  it('运行期间不重叠委派，关闭委派时会取消并移除进度', async () => {
    const { bridge, childAt, invocation, preferences, spawn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    expect(await bridge.command.handler({ ...invocation(), rawInput: '--edit 查看' }))
      .toMatchObject({ kind: 'error', text: expect.stringContaining('委派在运行') })
    preferences.enabled = false
    bridge.settingsChanged()
    expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 0, chars: 0 })
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('已取消') })
    expect(bridge.progress('dsh-one')).toBeNull()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('工具调用数达到上限时终止 CLI，已输出的文本不冒充成功', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let i = 0; i < 32; i += 1) {
      child.frame({ type: 'tool_call', subtype: 'started', call_id: `call-${i}` })
    }
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('工具调用上限') })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it('提前成功帧之后的同轮工具调用仍受 32 次上限约束', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-first' })
    child.frame({ type: 'result', subtype: 'success', is_error: false, result: '提前上报的答复' })
    for (let call = 1; call <= 31; call += 1) {
      child.frame({ type: 'tool_call', subtype: 'started', call_id: `call-${call}`, model_call_id: 'model-first' })
    }
    expect(child.kill).not.toHaveBeenCalled()
    child.frame({ type: 'tool_call', subtype: 'started', call_id: 'call-32', model_call_id: 'model-first' })
    const terminationCallsBeforeExit = child.kill.mock.calls.length
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: 'Cursor 委派达到工具调用上限。' })
    expect(terminationCallsBeforeExit).toBe(1)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it('逐轮用量帧显示超过 10 个模型轮次时终止 CLI', async () => {
    const { bridge, childAt, invocation, spawn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    expect(spawn.mock.lastCall?.[2].env.CURSOR_EMIT_MODEL_CALL_USAGE).toBe('1')
    for (let round = 1; round <= 10; round += 1) {
      child.frame({ type: 'usage', subtype: 'model_call', model_call_id: `model-${round}` })
    }
    expect(child.kill).not.toHaveBeenCalled()
    expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 0, chars: 0 })
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-11' })
    child.finishWithResult()
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('模型轮次上限') })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it.each([false, true])('只收到助手帧时，第 11 轮终止 CLI 并清理委派状态（成功帧先到：%s）', async (earlyResult) => {
    const { bridge, childAt, spawn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    const child = await childAt(0)
    const cwd = spawn.mock.lastCall?.[2].cwd
    if (cwd === undefined) throw new Error('missing temporary directory')
    for (let round = 1; round <= 11; round += 1) {
      if (round === 11 && earlyResult) {
        child.frame({ type: 'result', subtype: 'success', is_error: false, result: '提前上报的答复' })
      }
      child.frame({
        type: 'assistant', model_call_id: `model-${round}`, timestamp_ms: round,
        message: { role: 'assistant', content: [{ type: 'text', text: '部分答复' }] },
      })
    }
    child.finishWithResult('cursor-over-limit', '超过上限的答复')

    expect(await pending).toEqual({ ok: false, text: 'Cursor 委派达到模型轮次上限。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
    await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('思考帧的 11 个轮次不能被末轮单次用量和成功结果绕过', async () => {
    const { bridge, childAt, spawn } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, { agent: { id: 'dsh-one' } })
    const child = await childAt(0)
    const cwd = spawn.mock.lastCall?.[2].cwd
    if (cwd === undefined) throw new Error('missing temporary directory')
    for (let round = 1; round <= 11; round += 1) {
      child.frame({ type: 'thinking', model_call_id: `model-${round}`, text: '思考分片' })
    }
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-11' })
    child.finishWithResult('cursor-over-limit', '超过上限的答复')

    expect(await pending).toEqual({ ok: false, text: 'Cursor 委派达到模型轮次上限。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
    await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([false, true])('仅思考帧的第 10 轮可完成，重复分片不加轮次（末轮用量：%s）', async (withUsage) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let round = 1; round <= 10; round += 1) {
      const thinking = { type: 'thinking', model_call_id: `model-${round}`, text: '第一段思考' }
      child.frame(thinking)
      child.frame({ ...thinking, text: '第二段思考' })
      child.frame(thinking)
    }
    if (withUsage) {
      child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-10' })
    }
    expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 0, chars: 0 })
    child.finishWithResult()

    expect(await pending).toMatchObject({ ok: true, text: '已完成' })
    expect(child.kill).not.toHaveBeenCalled()
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.each([false, true])('思考帧第 11 轮立即终止命令并清除续接记录（成功帧先到：%s）', async (earlyResult) => {
    const { bridge, childAt, invocation, spawn } = fixture({ permissionMode: 'edit' })
    const previous = bridge.tool.execute({ message: '检查' }, invocation())
    ;(await childAt(0)).finish('cursor-previous')
    expect(await previous).toMatchObject({ ok: true })

    const pending = bridge.command.handler({ ...invocation(), rawInput: '--edit 继续检查' })
    const child = await childAt(1)
    expect(spawn.mock.lastCall?.[1]).toContain('cursor-previous')
    for (let round = 1; round <= 10; round += 1) {
      child.frame({ type: 'thinking', model_call_id: `model-${round}`, text: '思考分片' })
    }
    expect(child.kill).not.toHaveBeenCalled()
    if (earlyResult) {
      child.frame({ type: 'result', subtype: 'success', is_error: false, result: '提前上报的答复' })
      expect(child.kill).not.toHaveBeenCalled()
    }
    child.frame({ type: 'thinking', model_call_id: 'model-11', text: '超限思考' })

    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect(await pending).toEqual({ kind: 'error', text: 'Cursor 委派达到模型轮次上限。' })
    expect(bridge.progress('dsh-one')).toBeNull()
    const next = bridge.tool.execute({ message: '重新检查' }, invocation())
    const nextChild = await childAt(2)
    expect(spawn.mock.lastCall?.[1]).not.toContain('--resume')
    nextChild.finish()
    expect(await next).toMatchObject({ ok: true })
  })

  it('前段思考完全无编号时，末轮单次用量仍不能证明轮次完整', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let fragment = 0; fragment < 10; fragment += 1) {
      child.frame({ type: 'thinking', text: '无法归属的思考' })
    }
    child.frame({ type: 'thinking', model_call_id: 'model-final', text: '末轮思考' })
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-final' })
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.each(['assistant', 'tool_call'])('前段 %s 完全无编号时，末轮单次用量不能证明轮次完整', async (type) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let fragment = 0; fragment < 10; fragment += 1) {
      child.frame(type === 'assistant'
        ? { type, timestamp_ms: fragment, message: { content: [{ type: 'text', text: '无法归属的正文' }] } }
        : { type, subtype: 'started', call_id: `call-${fragment}` })
    }
    child.frame({ type: 'assistant', model_call_id: 'model-final', message: { content: [{ type: 'text', text: '末轮正文' }] } })
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-final' })
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.each([undefined, '', ' ', 11, null, {}])('无法归属的思考帧不能由末轮单次用量确认（编号：%j）', async (modelCallId) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let round = 1; round <= 9; round += 1) {
      child.frame({ type: 'thinking', model_call_id: `model-${round}`, text: '已编号的思考' })
    }
    child.frame({ type: 'thinking', model_call_id: modelCallId, text: '无法归属的思考' })
    child.frame({ type: 'thinking', model_call_id: 'model-11', text: '最后一轮思考' })
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-11' })
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.each([false, true])('第 10 轮可完成，思考、助手和用量的分片及重复帧合计一次（逐轮用量：%s）', async (withUsage) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let round = 1; round <= 10; round += 1) {
      const modelCallId = `model-${round}`
      const thinking = { type: 'thinking', model_call_id: modelCallId, text: '第一段思考' }
      child.frame(thinking)
      child.frame({ ...thinking, text: '第二段思考' })
      child.frame(thinking)
      const assistant = {
        type: 'assistant', model_call_id: modelCallId,
        message: { content: [{ type: 'text', text: '第一段' }] },
      }
      child.frame(assistant)
      child.frame({ ...assistant, message: { content: [{ type: 'text', text: '第二段' }] } })
      child.frame(assistant)
      if (withUsage) {
        child.frame({ type: 'assistant', model_call_id: modelCallId, timestamp_ms: round, message: { content: [{ type: 'text', text: '增量' }] } })
        const usage = { type: 'usage', subtype: 'model_call', model_call_id: modelCallId }
        child.frame(usage)
        child.frame(usage)
      }
    }
    child.finishWithResult()

    expect(await pending).toMatchObject({ ok: true, text: '已完成' })
    expect(child.kill).not.toHaveBeenCalled()
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it('没有助手正文和逐轮用量时，工具帧也能确认模型轮次', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let round = 1; round <= 11; round += 1) {
      child.frame({ type: 'tool_call', subtype: 'started', call_id: `tool-${round}`, model_call_id: `model-${round}` })
    }
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: 'Cursor 委派达到模型轮次上限。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('只收到汇总用量而无模型轮次信息时，命令拒绝成功结果', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.command.handler({ ...invocation(), rawInput: '--edit 检查' })
    const child = await childAt(0)
    child.finishWithResult('cursor-unverified', '无法验证轮次的答复')

    expect(await pending).toEqual({ kind: 'error', text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.each([false, true])('后续新编号不能掩盖缺失的模型轮次（后续有用量：%s）', async (withUsage) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    for (let round = 1; round <= 9; round += 1) {
      child.frame({ type: 'assistant', model_call_id: `model-${round}` })
    }
    child.frame({ type: 'assistant', timestamp_ms: 10, message: { content: [{ type: 'text', text: '无法归属的输出' }] } })
    child.frame({ type: 'assistant', model_call_id: 'model-11' })
    if (withUsage) {
      child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-11' })
    }
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it.each(['model-next', undefined])('成功帧之后的新编号或无编号助手输出仍会拒绝（编号：%s）', async (modelCallId) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    child.frame({ type: 'usage', subtype: 'model_call', model_call_id: 'model-first' })
    child.frame({ type: 'result', subtype: 'success', is_error: false, result: '提前上报的答复' })
    child.frame({ type: 'assistant', model_call_id: modelCallId })
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it.each([
    { type: 'assistant', confirmedBy: 'usage' },
    { type: 'assistant', confirmedBy: 'assistant' },
    { type: 'usage', confirmedBy: 'usage' },
  ])('拒绝无法归属的 $type 帧，重复上报旧的 $confirmedBy 帧也不放行', async ({ type, confirmedBy }) => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    const verified = confirmedBy === 'usage'
      ? { type: 'usage', subtype: 'model_call', model_call_id: 'model-first' }
      : { type: 'assistant', model_call_id: 'model-first', message: { content: [{ type: 'text', text: '已知输出' }] } }
    child.frame(verified)
    child.frame(type === 'usage'
      ? { type: 'usage', subtype: 'model_call', model_call_id: ' ' }
      : { type: 'assistant', message: { content: [{ type: 'text', text: '无法归属的输出' }] } })
    child.frame(verified)
    child.finishWithResult()

    expect(await pending).toEqual({ ok: false, text: '无法确认 Cursor 委派的模型轮次。' })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(bridge.progress('dsh-one')).toBeNull()
  })

  it.runIf(process.platform === 'win32')('Windows 限制 taskkill 环境，并在 CLI 已关闭时限制等待辅助进程', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const helper = new ChildProcess()
    // 假系统目录和子进程；测试不会向真实 PID 发出终止操作。
    vi.stubEnv('SystemRoot', workspace)
    vi.stubEnv('CURSOR_API_KEY', KEY)
    vi.stubEnv('SECRET_EXAMPLE', 'host-only-value')
    vi.mocked(spawnProcess).mockReturnValueOnce(helper)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const pending = bridge.tool.execute({ message: '检查' }, { ...invocation(), signal: controller.signal })
    const child = await childAt(0)
    child.pid = 12345
    try {
      controller.abort()
      expect(spawnProcess).toHaveBeenCalledWith(join(workspace, 'System32', 'taskkill.exe'), ['/PID', '12345', '/T', '/F'],
        expect.objectContaining({ shell: false, env: { SystemRoot: workspace } }))
      child.emit('close', null)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await Promise.race([pending, Promise.resolve(null)])).toEqual({ ok: false, text: 'Cursor 委派已取消。' })
      expect(bridge.progress('dsh-one')).toBeNull()
    } finally {
      helper.emit('close', 0)
      child.emit('close', null)
      await pending
    }
  })

  it('超时终止 CLI，正常退出的过长答复截断并标记', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('超时') })
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    vi.useRealTimers()

    const long = bridge.command.handler({ ...invocation(), rawInput: '--edit 检查' })
    ;(await childAt(1)).finish('cursor-long', '文'.repeat(25_000))
    const result = await long
    expect(result.kind).toBe('success')
    expect(result.text.split('\n')[0]).toHaveLength(20_000)
    expect(result.text).toContain('回复已截断')
  })

  it('单帧过大时返回受控失败，不把部分答复当作成功', async () => {
    const { bridge, childAt, invocation } = fixture({ permissionMode: 'edit' })
    const pending = bridge.tool.execute({ message: '检查' }, invocation())
    const child = await childAt(0)
    child.frame({ type: 'result', subtype: 'success', is_error: false, result: '文'.repeat(2 * 1024 * 1024) })
    expect(await pending).toEqual({ ok: false, text: 'Cursor CLI 输出超过单帧限制。' })
  })

  it('准备调用时调低默认权限档或撤销目录，不会沿用旧授权启动', async () => {
    const allowed = join(workspace, 'project')
    await mkdir(allowed)
    const directories = { allowedDirs: [allowed] }
    const waiting = Promise.withResolvers<void>()
    let key = Promise.withResolvers<string>()
    const { bridge, invocation, preferences, spawn } = fixture({ permissionMode: 'full' }, directories, () => {
      waiting.resolve()
      return key.promise
    })
    spawn.mockImplementation(refuseUnexpectedSpawn)
    const first = bridge.tool.execute({ message: '检查' }, invocation())
    await waiting.promise
    preferences.permissionMode = 'read-only'
    key.resolve(KEY)
    expect(await first).toMatchObject({ ok: false, text: expect.stringContaining('设置已变更') })
    expect(spawn).not.toHaveBeenCalled()

    const ready = Promise.withResolvers<void>()
    key = Promise.withResolvers<string>()
    const other = fixture({}, directories, () => {
      ready.resolve()
      return key.promise
    })
    other.spawn.mockImplementation(refuseUnexpectedSpawn)
    const second = other.bridge.tool.execute({ message: '检查', working_dir: allowed, permission_mode: 'edit' }, {
      agent: { id: 'dsh-one' },
    })
    await ready.promise
    directories.allowedDirs = []
    key.resolve(KEY)
    expect(await second).toMatchObject({ ok: false, text: expect.stringContaining('设置已变更') })
    expect(other.spawn).not.toHaveBeenCalled()
  })

  it('/cursor 工作区未变时不受工具专用的目录设置变更影响', async () => {
    const directories = { workingDir: '', allowedDirs: [workspace] }
    const reading = Promise.withResolvers<void>()
    const key = Promise.withResolvers<string>()
    const { bridge, childAt, invocation, spawn } = fixture({ permissionMode: 'edit' }, directories, () => {
      reading.resolve()
      return key.promise
    })
    const pending = bridge.command.handler({ ...invocation(), rawInput: '检查' })
    await reading.promise
    directories.workingDir = join(workspace, 'tool-only')
    directories.allowedDirs = []
    key.resolve(KEY)
    const started = await Promise.race([pending, childAt(0)])
    if (started instanceof FakeCli) {
      started.finish()
    }
    expect(await pending).toMatchObject({ kind: 'success' })
    expect(spawn.mock.lastCall?.[2].cwd).toBe(workspace)
  })

  it('配置的 DSH 数据目录经链接指向工作区时拒绝启动', async () => {
    const data = join(workspace, 'private-data')
    const alias = join(workspace, 'data-alias')
    await mkdir(data)
    await symlink(data, alias, process.platform === 'win32' ? 'junction' : 'dir')
    vi.stubEnv('DSH_HOME', alias)
    const { bridge, invocation, spawn } = fixture({ permissionMode: 'edit' })
    spawn.mockImplementation(refuseUnexpectedSpawn)
    const pending = bridge.tool.execute({ message: '检查', working_dir: data }, invocation())
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('读取 Key 期间目录链接改指授权范围外时拒绝启动', async () => {
    const allowed = join(workspace, 'project')
    const inside = join(allowed, 'inside')
    const outside = join(workspace, 'outside')
    const link = join(allowed, 'current')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(inside, { recursive: true })
    await mkdir(outside)
    await symlink(inside, link, linkType)

    const waiting = Promise.withResolvers<void>()
    const key = Promise.withResolvers<string>()
    const { bridge, spawn } = fixture({ permissionMode: 'edit' }, { allowedDirs: [allowed] }, () => {
      waiting.resolve()
      return key.promise
    })
    spawn.mockImplementationOnce(() => { throw new Error('unexpected CLI launch') })
    const pending = bridge.tool.execute({ message: '检查', working_dir: link }, {
      agent: { id: 'dsh-one' },
    })
    try {
      await waiting.promise
      await rename(link, join(allowed, 'previous'))
      await symlink(outside, link, linkType)
    } finally {
      key.resolve(KEY)
    }
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('复核 Key 期间启动目录被换成指向敏感位置的链接时，拒绝启动', async () => {
    const original = join(workspace, 'project')
    const sensitive = join(workspace, 'data')
    await mkdir(original)
    await mkdir(sensitive)
    vi.stubEnv('DSH_HOME', sensitive)
    const reading = Promise.withResolvers<void>()
    const key = Promise.withResolvers<string>()
    let reads = 0
    const { bridge, spawn, invocation } = fixture({ permissionMode: 'edit' }, {}, async () => {
      reads += 1
      if (reads === 1) return KEY
      reading.resolve()
      return key.promise
    })
    spawn.mockImplementation(refuseUnexpectedSpawn)
    const session = invocation()
    session.agent.session.header.cwd = original
    const pending = bridge.tool.execute({ message: '检查' }, session)
    await reading.promise
    try {
      await rename(original, join(workspace, 'previous-project'))
      await symlink(sensitive, original, process.platform === 'win32' ? 'junction' : 'dir')
    } finally {
      key.resolve(KEY)
    }
    expect(await pending).toMatchObject({ ok: false, text: expect.stringContaining('工作目录') })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('退出未确认时返回错误，保留进度、临时目录和同会话运行限制直到实际关闭', async () => {
    const { bridge, childAt, spawn, invocation } = fixture({ permissionMode: 'edit' })
    const controller = new AbortController()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pending = bridge.tool.execute({ message: '检查', allow_unattended: true }, {
      agent: { id: 'dsh-one' }, signal: controller.signal,
    })
    const child = await childAt(0)
    const cwd = spawn.mock.lastCall?.[2].cwd
    if (cwd === undefined) throw new Error('missing temporary directory')
    child.frame({ type: 'tool_call', subtype: 'started', call_id: 'call-1' })
    child.kill.mockImplementationOnce(() => false)
    try {
      controller.abort()
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 1, chars: 0 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await Promise.race([pending, Promise.resolve(null)])).toEqual({
        ok: false, text: expect.stringContaining('未确认 Cursor CLI 已退出'),
      })
      expect(await stat(cwd)).toBeDefined()
      expect(bridge.progress('dsh-one')).toEqual({ toolCalls: 1, chars: 0 })
      expect(await bridge.tool.execute({ message: '继续' }, invocation()))
        .toMatchObject({ ok: false, text: expect.stringContaining('委派在运行') })
      expect(spawn).toHaveBeenCalledTimes(1)

      await bridge.dispose()
      const remounted = fixture({ permissionMode: 'edit' })
      expect(remounted.bridge.progress('dsh-one')).toEqual({ toolCalls: 1, chars: 0 })
      expect(await remounted.bridge.command.handler({ ...invocation(), rawInput: '--edit 继续' }))
        .toMatchObject({ kind: 'error', text: expect.stringContaining('委派在运行') })
      expect(remounted.spawn).not.toHaveBeenCalled()

      const removed = observeRemoval(cwd)
      child.emit('close', null)
      await removed
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(remounted.bridge.progress('dsh-one')).toBeNull()
      await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      const next = remounted.bridge.tool.execute({ message: '继续' }, invocation())
      const nextChild = await remounted.childAt(0)
      nextChild.finish()
      expect(await next).toMatchObject({ ok: true })
    } finally {
      child.emit('close', null)
      await pending
    }
  })
})
