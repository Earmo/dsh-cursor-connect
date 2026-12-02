/** 按 DSH profile 保存认证方式和 SDK 登录凭据，独立于旧 Key 保管库。 */
import { randomUUID } from 'node:crypto'
import { chmod, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { resolveDshHome } from './credentials.ts'
import { isCursorAuthMode } from './status-paths.ts'
import type { CursorAuthMode } from './status-paths.ts'

const AUTH_FILE = '.cursor-connect-auth.json'
export const CURSOR_LOGIN_BACKEND = 'https://api2.cursor.sh'

export interface CursorBrowserCredential {
  version: 1
  backendUrl: string
  apiKey: string
  createdAtMs: number
  apiKeyExpiresAtMs: number
  email?: string
}

interface AuthSelection {
  mode: CursorAuthMode
  login?: CursorBrowserCredential
}

interface StoredAuthSelection extends AuthSelection {
  version: 1
  revision: string
}

export type CursorAuthRecord =
  | { kind: 'ok', revision: string | null, mode: CursorAuthMode, login?: CursorBrowserCredential }
  | { kind: 'storage-error' }

export class CursorAuthConflict extends Error {}

/** 宿主使用实际目录。独立 CLI 必须显式选择 profile。 */
export function cursorProfileDir(name: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!name || name !== name.trim() || /[\\/:\x00-\x1f]/.test(name) || /[. ]$/.test(name)
    || name === '.' || name.toLowerCase() === 'node_modules') return undefined
  return join(resolveDshHome(env), 'profiles', name)
}

export function profileDirectoryOf(profile: unknown): string | undefined {
  if (typeof profile !== 'object' || profile === null || !('dir' in profile)) return undefined
  return typeof profile.dir === 'string' && isAbsolute(profile.dir) ? profile.dir : undefined
}

export function cursorLoginBackend(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CURSOR_BACKEND_URL ?? CURSOR_LOGIN_BACKEND).replace(/\/+$/, '')
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
}

export function isBrowserCredential(value: unknown): value is CursorBrowserCredential {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.version === 1 && record.backendUrl === CURSOR_LOGIN_BACKEND
    && typeof record.apiKey === 'string' && /^\S{1,4096}$/.test(record.apiKey)
    && isTimestamp(record.createdAtMs) && isTimestamp(record.apiKeyExpiresAtMs)
    && record.apiKeyExpiresAtMs > record.createdAtMs
    && (record.email === undefined || (typeof record.email === 'string' && record.email.length <= 320))
}

function parseAuthRecord(value: unknown): CursorAuthRecord {
  if (typeof value !== 'object' || value === null) return { kind: 'storage-error' }
  const record = value as Record<string, unknown>
  if (record.version !== 1 || typeof record.revision !== 'string' || !/^[\da-f-]{36}$/.test(record.revision)
    || !isCursorAuthMode(record.mode) || (record.login !== undefined && !isBrowserCredential(record.login))) {
    return { kind: 'storage-error' }
  }
  return {
    kind: 'ok',
    mode: record.mode,
    revision: record.revision,
    ...record.login === undefined ? {} : { login: record.login },
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

export class CursorAuthStore {
  private readonly path: string

  constructor(profileDirectory: string) {
    this.path = join(profileDirectory, AUTH_FILE)
  }

  async read(): Promise<CursorAuthRecord> {
    try {
      return parseAuthRecord(JSON.parse(await readFile(this.path, 'utf8')))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { kind: 'ok', mode: 'api-key', revision: null }
      return { kind: 'storage-error' }
    }
  }

  /** 只在短暂的文件提交阶段互斥。浏览器等待期间允许另一实例或 CLI 退出。 */
  async change(
    select: (previous: Extract<CursorAuthRecord, { kind: 'ok' }>) => AuthSelection,
    options: { expected?: string | null, beforeCommit?: () => void } = {},
  ): Promise<void> {
    const lockPath = `${this.path}.lock`
    let lock: Awaited<ReturnType<typeof open>>
    try {
      lock = await open(lockPath, 'wx', 0o600)
    } catch (error) {
      if (errorCode(error) === 'EEXIST') throw new CursorAuthConflict('auth store busy')
      throw error
    }
    const temporary = `${this.path}.${randomUUID()}.tmp`
    try {
      const previous = await this.read()
      if (previous.kind !== 'ok') throw new Error('auth store unavailable')
      if (options.expected !== undefined && options.expected !== previous.revision) throw new CursorAuthConflict('auth changed')
      const { mode, login } = select(previous)
      const document: StoredAuthSelection = { version: 1, revision: randomUUID(), mode }
      if (login !== undefined) {
        if (!isBrowserCredential(login)) throw new Error('invalid login credential')
        document.login = {
          version: 1,
          backendUrl: login.backendUrl,
          apiKey: login.apiKey,
          createdAtMs: login.createdAtMs,
          ...login.email === undefined ? {} : { email: login.email },
          apiKeyExpiresAtMs: login.apiKeyExpiresAtMs,
        }
      }
      await writeFile(temporary, `${JSON.stringify(document)}\n`, { flag: 'wx', mode: 0o600 })
      await chmod(temporary, 0o600)
      options.beforeCommit?.()
      await rename(temporary, this.path)
    } finally {
      // 改名成功后临时文件已经不存在。清理失败不会改变本次提交结果。
      await unlink(temporary).catch(() => undefined)
      await lock.close().catch(() => undefined)
      await unlink(lockPath).catch(() => undefined)
    }
  }

  /** 保留所选方式，写入新修订以阻止此前开始的登录在其他进程提交。 */
  async logout(): Promise<boolean> {
    let cleared = false
    await this.change(previous => {
      cleared = previous.login !== undefined
      return { mode: previous.mode }
    })
    return cleared
  }
}
