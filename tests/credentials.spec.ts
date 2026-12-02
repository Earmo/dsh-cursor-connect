import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearCursorVault,
  cursorKeyFingerprint,
  cursorStatusOf,
  cursorVaultMode,
  cursorVaultPath,
  describeCursorCredential,
  maskCursorKey,
  readCurrentCursorCredential,
  readCursorVault,
  resolveCursorApiKey,
  resolveDshHome,
  writeCursorVault,
} from '../src/credentials.ts'
import { INVALID_VAULT_CASES } from './vault-fixtures.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const SETTINGS_KEY = 'crsr_example_settings_key_0123456789'
const ENV_KEY = 'crsr_example_env_key_0123456789abcd'
const VAULT_KEY = 'crsr_example_vault_key_0123456789abc'
const FINGERPRINT_KEY = 'crsr_example_key_0123456789abcdef'

function isolatedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...extra, DSH_HOME: process.env.DSH_HOME }
}

describe('Key 解析', () => {
  beforeEach(async () => {
    await clearCursorVault()
  })

  it('设置优先于环境变量，环境变量优先于保管库', () => {
    expect(resolveCursorApiKey({
      settingsKey: SETTINGS_KEY,
      envKey: ENV_KEY,
      vaultKey: VAULT_KEY,
    })?.source).toBe('settings')
    expect(resolveCursorApiKey({
      settingsKey: '  ',
      envKey: ENV_KEY,
      vaultKey: VAULT_KEY,
    })?.source).toBe('env')
    expect(resolveCursorApiKey({
      settingsKey: '',
      envKey: '   ',
      vaultKey: VAULT_KEY,
    })?.apiKey).toBe(VAULT_KEY)
    expect(resolveCursorApiKey({ settingsKey: '', envKey: '', vaultKey: '  ' })).toBeUndefined()
  })

  it('磁盘上的保管库只在设置和环境变量都空时生效', async () => {
    await writeCursorVault(VAULT_KEY)
    const fromSettings = await describeCursorCredential({
      settingsKey: SETTINGS_KEY,
      env: isolatedEnv({ CURSOR_API_KEY: ENV_KEY }),
      sdkVersion: null,
    })
    const fromEnv = await describeCursorCredential({
      settingsKey: ' ',
      env: isolatedEnv({ CURSOR_API_KEY: ENV_KEY }),
      sdkVersion: null,
    })
    const fromVault = await describeCursorCredential({
      settingsKey: '',
      env: isolatedEnv(),
      sdkVersion: null,
    })
    expect(fromSettings.source).toBe('settings')
    expect(fromEnv.source).toBe('env')
    expect(fromVault.source).toBe('vault')
    expect(fromVault.fingerprint).toMatch(/^key-[0-9a-f]{16}$/)
    expect(JSON.stringify(fromVault)).not.toContain(VAULT_KEY)
  })

  it('等待保管库时设置发生变化，委派解析使用新设置', async () => {
    await writeCursorVault(VAULT_KEY)
    const env = isolatedEnv()
    const { signal } = new AbortController()
    let settings: string | undefined
    const read = () => readCurrentCursorCredential(() => settings, signal, env)
    const pending = read()
    settings = SETTINGS_KEY
    const snapshot = await pending
    expect(snapshot).toMatchObject({ apiKey: SETTINGS_KEY, source: 'settings' })
    expect(snapshot?.matchesLiveSources()).toBe(true)
    settings = undefined
    env.CURSOR_API_KEY = ENV_KEY
    expect(await read()).toMatchObject({ apiKey: ENV_KEY, source: 'env' })
    expect(snapshot?.matchesLiveSources()).toBe(false)
    delete env.CURSOR_API_KEY
    expect(await read()).toMatchObject({ apiKey: VAULT_KEY, source: 'vault' })
  })

  it('掩码只留头尾，指纹是固定的短哈希', () => {
    expect(maskCursorKey(FINGERPRINT_KEY)).toBe('crsr…cdef')
    expect(maskCursorKey('short')).toBe('••••')
    expect(cursorKeyFingerprint(FINGERPRINT_KEY)).toBe('key-a9f1c29f5c1c7604')
    expect(cursorKeyFingerprint(FINGERPRINT_KEY)).not.toContain(FINGERPRINT_KEY)
    const status = cursorStatusOf(resolveCursorApiKey({ settingsKey: FINGERPRINT_KEY }), null)
    expect(JSON.stringify(status)).not.toContain(FINGERPRINT_KEY)
  })

  it('保管库以 0600 原子写入 DSH 数据目录，读回的是最后一次完整内容', async () => {
    const home = process.env.DSH_HOME ?? ''
    expect(cursorVaultPath()).toBe(join(home, '.cursor-connect.json'))
    await writeCursorVault(VAULT_KEY)
    await writeCursorVault(FINGERPRINT_KEY)
    const path = cursorVaultPath()
    const mode = await cursorVaultMode()
    const names = await fs.readdir(dirname(path))
    expect(existsSync(path)).toBe(true)
    expect(names.filter(name => name.includes('.tmp'))).toEqual([])
    if (process.platform === 'win32') {
      expect(mode).toBeTypeOf('number')
    } else {
      expect(mode).toBe(0o600)
    }
    expect(await readCursorVault()).toBe(FINGERPRINT_KEY)
    expect(await clearCursorVault()).toBe(true)
    expect(await readCursorVault()).toBeUndefined()
    expect(await clearCursorVault()).toBe(false)
  })

  it.each([
    ...INVALID_VAULT_CASES,
    { shape: '未知版本', contents: JSON.stringify({ version: 2, apiKey: VAULT_KEY }) },
    { shape: '错误 JSON', contents: '{"version":1,' },
    { shape: '数组', contents: JSON.stringify([{ version: 1, apiKey: VAULT_KEY }]) },
    { shape: '空文档', contents: 'null' },
  ])('保管库包含$shape 数据时不提供 Key，也不修改文件', async ({ contents }) => {
    const env = isolatedEnv()
    const path = cursorVaultPath(env)
    await fs.writeFile(path, contents, 'utf8')
    expect(await readCursorVault(env)).toBeUndefined()
    expect(await fs.readFile(path, 'utf8')).toBe(contents)
  })

  it('取消保管库读取时结束等待，不使用迟到的 Key', async () => {
    const data = Promise.withResolvers<string>()
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const controller = new AbortController()
    vi.mocked(fs.readFile).mockImplementationOnce(async (_path, options) => {
      started.resolve(typeof options === 'object' && options !== null ? options.signal : undefined)
      return data.promise
    })
    const onKey = vi.fn()
    const onError = vi.fn()
    const pending = readCursorVault(isolatedEnv(), controller.signal).then(onKey, onError)
    try {
      expect(await started.promise).toBe(controller.signal)
      controller.abort()
      await vi.waitFor(() => { expect(onError).toHaveBeenCalledWith(controller.signal.reason) })
    } finally {
      data.resolve(JSON.stringify({ version: 1, apiKey: VAULT_KEY }))
      await pending
    }
    expect(onKey).not.toHaveBeenCalled()
  })

  it('改名失败时保留原来的保管库', async () => {
    await writeCursorVault(VAULT_KEY)
    await expect(writeCursorVault(FINGERPRINT_KEY, process.env, {
      mkdir: fs.mkdir,
      writeFile: fs.writeFile,
      chmod: fs.chmod,
      rename: () => Promise.reject(new Error('rename failed')),
      rm: fs.rm,
    })).rejects.toThrow('rename failed')
    const names = await fs.readdir(dirname(cursorVaultPath()))
    expect(names.filter(name => name.includes('.tmp'))).toEqual([])
    expect(await readCursorVault()).toBe(VAULT_KEY)
  })

  it('空白的 DSH_HOME 回到用户目录下的 .dsh，而不是当前目录', () => {
    expect(resolveDshHome({ DSH_HOME: '   ' })).toBe(resolve(join(homedir(), '.dsh')))
  })
})
