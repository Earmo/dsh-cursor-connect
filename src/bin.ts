#!/usr/bin/env node
/**
 * 独立的 doctor / status / logout / logout-browser。
 *
 * 这里不能静态引用宿主 peer：`dsh plugin exec` 用普通 Node 解析，
 * 找不到 peer 时进程会在子命令运行前退出。命令行也读不到设置服务，
 * 只看环境变量和本地保管库。
 *
 * @module dsh-cursor-connect/bin
 */

import { once } from 'node:events'
import { createServer } from 'node:net'
import { pathToFileURL } from 'node:url'
import { browserCredentialState, browserStatus } from './auth.ts'
import { CursorAuthStore, cursorLoginBackend, cursorProfileDir } from './auth-store.ts'
import { cursorCliAvailable } from './cursor-cli.ts'
import {
  clearCursorVault,
  CURSOR_API_KEY_ENV,
  cursorStatusOf,
  describeCursorCredential,
  openCursorCredential,
} from './credentials.ts'
import { missingSdkVersion } from './probe-copy.ts'
import { missingKeyProbe, probeCursorKey } from './probe.ts'
import type { CursorSdkRuntime } from './probe.ts'
import { createCursorSdkRuntime } from './sdk-runtime.ts'
import type { OpenedCursorCredential } from './credentials.ts'
import type { CursorAuthStatusDto, CursorProbeDto, CursorStatusDto } from './status-paths.ts'

const MCP_LOOPBACK_HOST = '127.0.0.1'

export interface BinDeps {
  env?: NodeJS.ProcessEnv
  runtime?: CursorSdkRuntime
  cliAvailable?: (env: NodeJS.ProcessEnv) => boolean | Promise<boolean>
}

interface ProfileStatus extends CursorStatusDto {
  auth?: CursorAuthStatusDto
}

interface DoctorReport extends ProfileStatus {
  command: 'doctor'
  exitCode: 0 | 1
  mcpPortAvailable: boolean
  cliAvailable: boolean
  probe: CursorProbeDto
}

interface StatusReport extends ProfileStatus {
  command: 'status'
}

interface LogoutReport extends ProfileStatus {
  command: 'logout' | 'logout-browser'
  cleared: boolean
}

function usageText(): string {
  return [
    'Usage: dsh-cursor-connect <doctor|status|logout|logout-browser> [--profile <name>] [--json]',
    '',
    '  doctor   SDK 版本、Key 是否有效、MCP 回环端口、Cursor CLI 是否可找到',
    '  status   当前生效的 Key 来源、掩码和指纹',
    '  logout           清除本地保管库里的 Key',
    '  logout-browser   退出指定 profile 的 Cursor 账号，须提供 --profile',
    '',
    `环境变量 ${CURSOR_API_KEY_ENV} 优先于保管库。设置页里的 Key 只有宿主进程能看见。`,
    '使用 --profile 查看该 profile 的账号登录状态。',
    '',
  ].join('\n')
}

function parseArgs(argv: readonly string[]): { command?: string, profile?: string, asJson: boolean } | undefined {
  const args: { command?: string, profile?: string, asJson: boolean } = { asJson: false }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--json') {
      args.asJson = true
    } else if (value === '--profile' && args.profile === undefined) {
      const profile = argv[++index]
      if (profile === undefined || profile.startsWith('-')) return undefined
      args.profile = profile
    } else if (value !== undefined && !value.startsWith('-') && args.command === undefined) {
      args.command = value
    } else {
      return undefined
    }
  }
  return args
}

function writeText(report: DoctorReport | StatusReport | LogoutReport): string {
  const lines = report.command === 'doctor' && report.exitCode === 1
    ? ['doctor: 诊断失败', `Key: ${report.status}`]
    : [`${report.command}: ${report.status}`]
  lines.push(`SDK: ${report.sdkVersion ?? missingSdkVersion('zh')}`)
  if (report.auth !== undefined) {
    const auth = report.auth
    lines.push(`认证方式: ${auth.mode ?? '未知'}`)
    lines.push(`账号登录: ${auth.state}`)
    if (auth.account !== undefined) lines.push(`账号: ${auth.account}`)
    if (auth.expiresAtMs !== undefined) lines.push(`到期时间: ${new Date(auth.expiresAtMs).toISOString()}`)
  }
  if (report.configured && report.source !== 'browser-login') {
    lines.push(`来源: ${report.source ?? ''}`)
    lines.push(`掩码: ${report.mask ?? ''}`)
    lines.push(`指纹: ${report.fingerprint ?? ''}`)
  }
  if (report.command === 'doctor') {
    lines.push(`MCP 回环端口 (${MCP_LOOPBACK_HOST}): ${report.mcpPortAvailable ? '可用' : '不可用'}`)
    lines.push(`Cursor CLI: ${report.cliAvailable ? '可用' : '未找到'}`)
    lines.push(report.probe.message)
  }
  if (report.command === 'logout') {
    lines.push(report.cleared ? '已清除保管库中的 Key' : '保管库里没有 Key')
  } else if (report.command === 'logout-browser') {
    lines.push(report.cleared ? '已清除当前 profile 的登录凭据' : '当前 profile 没有登录凭据')
  }
  return `${lines.join('\n')}\n`
}

async function openProfileCredential(env: NodeJS.ProcessEnv, runtime: CursorSdkRuntime, store?: CursorAuthStore): Promise<
  OpenedCursorCredential & { status: ProfileStatus }
> {
  const sdkVersion = runtime.version()
  if (store === undefined) return openCursorCredential({ env, sdkVersion })
  const record = await store.read()
  const state = browserCredentialState(record, Date.now(), cursorLoginBackend(env))
  const auth = browserStatus(record, state)
  if (record.kind === 'ok' && record.mode === 'api-key') {
    const legacy = await openCursorCredential({ env, sdkVersion })
    return { ...legacy, status: { ...legacy.status, auth } }
  }
  if (record.kind === 'ok' && state === 'signed-in' && record.login !== undefined) {
    return {
      apiKey: record.login.apiKey,
      status: { schemaVersion: 1, configured: true, status: '已配置', source: 'browser-login', sdkVersion, auth },
    }
  }
  return { status: { ...cursorStatusOf(undefined, sdkVersion), auth } }
}

async function checkMcpPort(): Promise<boolean> {
  const server = createServer(socket => { socket.destroy() })
  try {
    server.listen(0, MCP_LOOPBACK_HOST)
    await once(server, 'listening')
    return true
  } catch {
    return false
  } finally {
    // 绑定失败时未占用端口，close 的 ERR_SERVER_NOT_RUNNING 可忽略。
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

async function doctorReport(
  env: NodeJS.ProcessEnv,
  runtime: CursorSdkRuntime,
  cliAvailable: NonNullable<BinDeps['cliAvailable']>,
  store?: CursorAuthStore,
): Promise<DoctorReport> {
  const mcpPortAvailable = await checkMcpPort()
  const opened = await openProfileCredential(env, runtime, store)
  let probe = opened.apiKey === undefined
    ? missingKeyProbe(opened.status.sdkVersion)
    : await probeCursorKey(opened.apiKey, runtime)
  if (opened.status.source === 'browser-login' && probe.kind === 'invalid-key') {
    probe = { ...probe, message: 'Cursor 已拒绝此凭据，请在设置页重新登录。' }
  }
  return {
    command: 'doctor',
    ...opened.status,
    exitCode: mcpPortAvailable && opened.status.auth?.state !== 'storage-error' ? 0 : 1,
    mcpPortAvailable,
    cliAvailable: await cliAvailable(env),
    probe,
  }
}

async function logoutReport(env: NodeJS.ProcessEnv, runtime: CursorSdkRuntime): Promise<LogoutReport> {
  const cleared = await clearCursorVault(env)
  const status = await describeCursorCredential({ env, sdkVersion: runtime.version() })
  return { command: 'logout', cleared, ...status }
}

export async function run(
  argv: readonly string[],
  stdout: (text: string) => void,
  deps: BinDeps = {},
): Promise<number> {
  const args = parseArgs(argv)
  const env = deps.env ?? process.env
  const runtime = deps.runtime ?? createCursorSdkRuntime()
  const cliAvailable = deps.cliAvailable ?? cursorCliAvailable
  const command = args?.command
  const directory = args?.profile === undefined ? undefined : cursorProfileDir(args.profile, env)
  if (args === undefined || (args.profile !== undefined && directory === undefined)
    || (command !== 'doctor' && command !== 'status' && command !== 'logout' && command !== 'logout-browser')
    || (command === 'logout-browser' && directory === undefined)) {
    stdout(usageText())
    return args !== undefined && command === undefined ? 0 : 1
  }
  const store = directory === undefined ? undefined : new CursorAuthStore(directory)
  let report: DoctorReport | StatusReport | LogoutReport
  try {
    if (command === 'doctor') report = await doctorReport(env, runtime, cliAvailable, store)
    else if (command === 'logout') report = await logoutReport(env, runtime)
    else if (command === 'logout-browser' && store !== undefined) {
      const cleared = await store.logout()
      report = { command, cleared, ...(await openProfileCredential(env, runtime, store)).status }
    } else {
      report = { command: 'status', ...(await openProfileCredential(env, runtime, store)).status }
    }
  } catch {
    stdout(args.asJson ? `${JSON.stringify({ command, error: 'storage-error' })}\n` : '无法完成凭据操作，请检查当前数据目录。\n')
    return 1
  }
  stdout(args.asJson ? `${JSON.stringify(report, null, 2)}\n` : writeText(report))
  if (report.command === 'doctor') return report.exitCode
  return report.auth?.state === 'storage-error' ? 1 : 0
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invoked) {
  void run(process.argv.slice(2), text => { process.stdout.write(text) }).then((code) => {
    process.exitCode = code
  })
}
