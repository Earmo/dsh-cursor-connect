import { readFile, writeFile } from 'node:fs/promises'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { run } from '../src/bin.ts'
import { clearCursorVault, cursorVaultPath, readCursorVault, writeCursorVault } from '../src/credentials.ts'
import type { CursorSdkRuntime } from '../src/probe.ts'
import { INVALID_VAULT_CASES, VAULT_FIXTURE_DETAIL } from './vault-fixtures.ts'

const KEY = 'crsr_example_key_0123456789abcdef'

function isolatedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...extra,
    DSH_HOME: process.env.DSH_HOME,
    PATH: '',
    LOCALAPPDATA: '',
  }
}

const quietRuntime: CursorSdkRuntime = {
  version: () => '1.4.1',
  listModels: async () => [],
}

describe('命令行在没有 Key 时', () => {
  beforeEach(async () => {
    await clearCursorVault(isolatedEnv())
  })

  it('doctor、status 和 logout 都报告未配置，并且不输出 Key', async () => {
    for (const command of ['doctor', 'status', 'logout'] as const) {
      let output = ''
      const code = await run([command, '--json'], text => { output += text }, {
        env: isolatedEnv(),
        runtime: quietRuntime,
        cliAvailable: () => false,
      })
      expect(code).toBe(0)
      expect(output).toContain('未配置')
      expect(output).toContain('"configured": false')
      expect(output).not.toMatch(/\b(?:crsr|cursor)_[A-Za-z0-9_-]{8,}/)
    }
  })

  it('未知子命令返回非零并打印用法', async () => {
    let output = ''
    const code = await run(['explode'], text => { output += text }, { env: isolatedEnv(), runtime: quietRuntime })
    expect(code).toBe(1)
    expect(output).toContain('Usage: dsh-cursor-connect')
  })
})

describe('命令行看到保管库和环境变量', () => {
  beforeEach(async () => {
    await clearCursorVault(isolatedEnv())
  })

  it('status 打印掩码、来源和指纹，不打印 Key，也不探测网络', async () => {
    await writeCursorVault(KEY, isolatedEnv())
    const listModels = vi.fn(async () => [{ id: 'composer-2' }])
    let output = ''
    const code = await run(['status', '--json'], text => { output += text }, {
      env: isolatedEnv(),
      runtime: { version: () => '1.4.1', listModels },
    })
    expect(code).toBe(0)
    expect(listModels).not.toHaveBeenCalled()
    expect(output).toContain('"source": "vault"')
    expect(output).toContain('crsr…cdef')
    expect(output).toContain('key-a9f1c29f5c1c7604')
    expect(output).not.toContain(KEY)
  })

  it('doctor 检查 SDK 版本、Key 是否有效和 CLI', async () => {
    await writeCursorVault(KEY, isolatedEnv())
    const runtime: CursorSdkRuntime = {
      version: () => '1.4.1',
      listModels: async (apiKey) => (apiKey === KEY ? [{ id: 'composer-2' }, { id: 'composer-2.5' }] : []),
    }
    let output = ''
    const code = await run(['doctor', '--json'], text => { output += text }, {
      env: isolatedEnv(),
      runtime,
      cliAvailable: () => true,
    })
    expect(code).toBe(0)
    expect(output).toContain('"sdkVersion": "1.4.1"')
    expect(output).toContain('"cliAvailable": true')
    expect(output).toContain('"modelCount": 2')
    expect(output).toContain('连通正常')
    expect(output).not.toContain(KEY)
  })

  describe.each(INVALID_VAULT_CASES)('保管库 apiKey 为$shape', ({ contents }) => {
    it.each([
      { apiKey: KEY, kind: 'ok' },
      { apiKey: undefined, kind: 'missing-key' },
    ])('doctor 忽略损坏的保管库（$kind）', async ({ apiKey, kind }) => {
      const env = isolatedEnv({ CURSOR_API_KEY: apiKey })
      const path = cursorVaultPath(env)
      await writeFile(path, contents, 'utf8')
      const listModels = vi.fn(async (_apiKey: string) => [{ id: 'default' }])
      let output = ''
      const code = await run(['doctor', '--json'], text => { output += text }, {
        env,
        runtime: { version: () => '1.4.1', listModels },
        cliAvailable: () => false,
      })

      expect(code).toBe(0)
      const report: unknown = JSON.parse(output)
      expect(report).toMatchObject({ command: 'doctor', probe: { kind } })
      if (apiKey === undefined) {
        expect(report).toMatchObject({ configured: false, status: '未配置' })
        expect(report).not.toHaveProperty('source')
        expect(listModels).not.toHaveBeenCalled()
      } else {
        expect(report).toMatchObject({ configured: true, source: 'env', mask: 'crsr…cdef', probe: { modelCount: 1 } })
        expect(listModels).toHaveBeenCalledWith(apiKey)
      }
      expect(output).not.toContain(KEY)
      expect(output).not.toContain(VAULT_FIXTURE_DETAIL)
      expect(await readFile(path, 'utf8')).toBe(contents)
    })
  })

  it('Key 无效时 doctor 说明去 Cursor Dashboard', async () => {
    const runtime: CursorSdkRuntime = {
      version: () => '1.4.1',
      listModels: async () => {
        throw Object.assign(new Error(`nope ${KEY}`), { name: 'AuthenticationError', status: 401 })
      },
    }
    let output = ''
    await run(['doctor', '--json'], text => { output += text }, {
      env: isolatedEnv({ CURSOR_API_KEY: KEY }),
      runtime,
      cliAvailable: () => false,
    })
    expect(output).toContain('"source": "env"')
    expect(output).toContain('"cliAvailable": false')
    expect(output).toContain('invalid-key')
    expect(output).toContain('Cursor Dashboard')
    expect(output).not.toMatch(/https?:\/\//)
    expect(output).not.toContain(KEY)
  })

  it('logout 只清除保管库，环境变量还在', async () => {
    await writeCursorVault(KEY, isolatedEnv())
    let output = ''
    const code = await run(['logout', '--json'], text => { output += text }, {
      env: isolatedEnv({ CURSOR_API_KEY: KEY }),
      runtime: quietRuntime,
    })
    expect(code).toBe(0)
    expect(output).toContain('"cleared": true')
    expect(output).toContain('"source": "env"')
    expect(output).not.toContain(KEY)
    expect(await readCursorVault(isolatedEnv())).toBeUndefined()
  })
})
