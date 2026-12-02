/**
 * Cursor API Key 的解析、掩码、指纹和本地保管库。
 *
 * 优先级：设置 → 环境变量 `CURSOR_API_KEY` → 保管库。
 * 保管库在 DSH 数据目录下，权限 0600，写入先落临时文件再改名。
 *
 * @module dsh-cursor-connect/credentials
 */

import { createHash, randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { withAbortSignal } from './abortable.ts'
import type { CursorKeySource, CursorStatusDto } from './status-paths.ts'

export const CURSOR_API_KEY_ENV = 'CURSOR_API_KEY'
const VAULT_FILENAME = '.cursor-connect.json'
const VAULT_VERSION = 1

export interface ResolvedCursorKey {
  apiKey: string
  source: CursorKeySource
  mask: string
  fingerprint: string
}

interface VaultDocument {
  version: typeof VAULT_VERSION
  apiKey?: string
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/** `$DSH_HOME`，空白视为没设置，然后才是 `~/.dsh`。 */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_HOME
  const selected = fromEnv !== undefined && fromEnv.trim() !== '' ? expandHome(fromEnv.trim()) : join(homedir(), '.dsh')
  return resolve(selected)
}

export function cursorVaultPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), VAULT_FILENAME)
}

export function trimmedCursorKey(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** 设置里的 Key 可能是普通字符串，也可能是宿主的 volatile 引用。 */
export function readCursorSettingsValue(value: unknown): string | undefined {
  if (typeof value === 'string') return trimmedCursorKey(value)
  if (typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function') {
    const current: unknown = value.get()
    return typeof current === 'string' ? trimmedCursorKey(current) : undefined
  }
  return undefined
}

/** 只留头尾四位。短 Key 全部用圆点代替，避免短串被原样露出。 */
export function maskCursorKey(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 8) return '••••'
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`
}

/** `key-` 加 SHA-256 前 16 位。指纹能对上同一把 Key，不能还原它。 */
export function cursorKeyFingerprint(apiKey: string): string {
  const hex = createHash('sha256').update(apiKey.trim(), 'utf8').digest('hex').slice(0, 16)
  return `key-${hex}`
}

export function resolveCursorApiKey(input: {
  settingsKey?: string | undefined
  envKey?: string | undefined
  vaultKey?: string | undefined
}): ResolvedCursorKey | undefined {
  const settingsKey = trimmedCursorKey(input.settingsKey)
  const envKey = trimmedCursorKey(input.envKey)
  const vaultKey = trimmedCursorKey(input.vaultKey)
  const found = settingsKey !== undefined
    ? { apiKey: settingsKey, source: 'settings' as const }
    : envKey !== undefined
      ? { apiKey: envKey, source: 'env' as const }
      : vaultKey !== undefined
        ? { apiKey: vaultKey, source: 'vault' as const }
        : undefined
  if (found === undefined) return undefined
  return {
    apiKey: found.apiKey,
    source: found.source,
    mask: maskCursorKey(found.apiKey),
    fingerprint: cursorKeyFingerprint(found.apiKey),
  }
}

export function redactCursorKey(text: string, apiKey: string | undefined): string {
  const secret = trimmedCursorKey(apiKey)
  if (secret === undefined || !text.includes(secret)) return text
  return text.split(secret).join('[redacted]')
}

function isVaultDocument(value: unknown): value is VaultDocument {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return 'version' in value && value.version === VAULT_VERSION
    && (!('apiKey' in value) || typeof value.apiKey === 'string')
}

/** 读不到、坏掉或版本不对时视为没有保管库；取消会立即停止等待。 */
export async function readCursorVault(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return readVaultKey(cursorVaultPath(env), signal)
}

async function readVaultKey(path: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted()
  let raw: string
  try {
    const read = (): Promise<string> => readFile(path, { encoding: 'utf8', signal })
    raw = signal === undefined ? await read() : await withAbortSignal(signal, read)
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
  signal?.throwIfAborted()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isVaultDocument(parsed)) return undefined
  return trimmedCursorKey(parsed.apiKey)
}

/** 委派准备时读取的 Key 和来源；同步检查不读取保管库。 */
export interface CursorLaunchCredential {
  readonly apiKey: string
  readonly source: CursorKeySource
  matchesLiveSources(): boolean
  /** 保管库来源还要确认原文件未被删除、替换或修改，不重新打开 Key。 */
  matchesVaultFile?(signal: AbortSignal): Promise<boolean>
}

async function vaultFileInfo(path: string, signal: AbortSignal): Promise<BigIntStats | undefined> {
  signal.throwIfAborted()
  try {
    const info = await stat(path, { bigint: true })
    signal.throwIfAborted()
    return info.isFile() && info.ino !== 0n ? info : undefined
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

/** 委派只读生效凭据；等待保管库返回后重新读取更高优先级的设置和环境变量。 */
export async function readCurrentCursorCredential(
  readSettingsKey: () => string | undefined,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CursorLaunchCredential | undefined> {
  signal.throwIfAborted()
  const configured = (): ResolvedCursorKey | undefined => resolveCursorApiKey({
    settingsKey: readSettingsKey(),
    envKey: env[CURSOR_API_KEY_ENV],
  })
  let key = configured()
  let vault: { path: string, file: BigIntStats } | undefined
  if (key === undefined) {
    const path = cursorVaultPath(env)
    // 打开前记录文件身份，防止读到随后被独立退出或原子替换的旧文件。
    const file = await vaultFileInfo(path, signal)
    const vaultKey = file === undefined ? undefined : await readVaultKey(path, signal)
    key = configured() ?? resolveCursorApiKey({ vaultKey })
    if (file !== undefined) {
      vault = { path, file }
    }
  }
  if (key === undefined) return undefined
  const { apiKey, source } = key
  const snapshot: CursorLaunchCredential = {
    apiKey,
    source,
    matchesLiveSources() {
      const live = configured()
      return source === 'vault' ? live === undefined : live?.apiKey === apiKey && live.source === source
    },
  }
  if (source !== 'vault' || vault === undefined) return snapshot
  const { path, file } = vault
  return {
    ...snapshot,
    async matchesVaultFile(checkSignal): Promise<boolean> {
      if (cursorVaultPath(env) !== path) return false
      const current = await vaultFileInfo(path, checkSignal)
      return current !== undefined && current.dev === file.dev && current.ino === file.ino
        && current.birthtimeNs === file.birthtimeNs && current.ctimeNs === file.ctimeNs
        && current.mtimeNs === file.mtimeNs && current.size === file.size && cursorVaultPath(env) === path
    },
  }
}

interface VaultIo {
  mkdir: typeof mkdir
  writeFile: typeof writeFile
  chmod: typeof chmod
  rename: typeof rename
  rm: typeof rm
}

const vaultIo: VaultIo = { mkdir, writeFile, chmod, rename, rm }

/** 先写入同目录临时文件并收成 0600，再改名替换，避免写出半截 JSON。 */
export async function writeCursorVault(
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
  io: VaultIo = vaultIo,
): Promise<void> {
  const key = trimmedCursorKey(apiKey)
  if (key === undefined) throw new Error('vault key is empty')
  const path = cursorVaultPath(env)
  await io.mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  const body = `${JSON.stringify({ version: VAULT_VERSION, apiKey: key } satisfies VaultDocument)}\n`
  try {
    await io.writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 })
    await io.chmod(temporary, 0o600)
    await io.rename(temporary, path)
    await io.chmod(path, 0o600)
  } catch (error) {
    await io.rm(temporary, { force: true })
    throw error
  }
}

export async function clearCursorVault(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    await rm(cursorVaultPath(env), { force: false })
    return true
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'ENOENT') return false
    throw error
  }
}

export async function cursorVaultMode(env: NodeJS.ProcessEnv = process.env): Promise<number | undefined> {
  try {
    const info = await stat(cursorVaultPath(env))
    return info.mode & 0o777
  } catch {
    return undefined
  }
}

export function cursorStatusOf(resolved: ResolvedCursorKey | undefined, sdkVersion: string | null): CursorStatusDto {
  if (resolved === undefined) {
    return { schemaVersion: 1, configured: false, status: '未配置', sdkVersion }
  }
  return {
    schemaVersion: 1,
    configured: true,
    status: '已配置',
    source: resolved.source,
    mask: resolved.mask,
    fingerprint: resolved.fingerprint,
    sdkVersion,
  }
}

export interface OpenedCursorCredential {
  status: CursorStatusDto
  apiKey?: string
}

/** 一次读完状态、探测或对话要用的 Key；允许取消保管库读取。 */
export async function openCursorCredential(input: {
  settingsKey?: string | undefined
  env?: NodeJS.ProcessEnv
  sdkVersion: string | null
}, signal?: AbortSignal): Promise<OpenedCursorCredential> {
  const env = input.env ?? process.env
  const resolved = resolveCursorApiKey({
    settingsKey: input.settingsKey,
    envKey: env[CURSOR_API_KEY_ENV],
    vaultKey: await readCursorVault(env, signal),
  })
  const status = cursorStatusOf(resolved, input.sdkVersion)
  if (resolved === undefined) return { status }
  return { status, apiKey: resolved.apiKey }
}

/** 设置由调用方传入。环境变量和保管库在这里读。 */
export async function describeCursorCredential(input: {
  settingsKey?: string | undefined
  env?: NodeJS.ProcessEnv
  sdkVersion: string | null
}): Promise<CursorStatusDto> {
  return (await openCursorCredential(input)).status
}
