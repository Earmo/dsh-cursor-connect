import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { CursorAuth } from '../src/auth.ts'
import { CursorAuthStore } from '../src/auth-store.ts'
import type { CursorBrowserCredential } from '../src/auth-store.ts'
import { run } from '../src/bin.ts'
import { AUTH_FIXTURE_KEY, AUTH_FIXTURE_URL, browserCredential } from './auth-fixtures.ts'

const exec = promisify(execFile)

async function profile() {
  const home = await mkdtemp(join(tmpdir(), 'cursor-browser-auth-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, 'profiles', 'example')
  await mkdir(directory, { recursive: true })
  return { home, directory, store: new CursorAuthStore(directory) }
}

afterEach(() => vi.unstubAllEnvs())

describe('Cursor 浏览器登录与 profile 记录', () => {
  it('保存用户授权，重载后使用账号凭据，显式切换或退出不回退到环境 Key', async () => {
    vi.stubEnv('CURSOR_API_KEY', 'crsr_example_env_key_0123456789')
    const { home, store } = await profile()
    const credential = browserCredential()
    const signedIn = Promise.withResolvers<CursorBrowserCredential>()
    const login = vi.fn(() => signedIn.promise)
    const changed = vi.fn()
    const controller = new CursorAuth({ store, runtime: { login }, changed })
    onTestFinished(() => controller.close())

    const flow = await controller.start()
    await expect(controller.start()).rejects.toMatchObject({ kind: 'busy' })
    expect(await controller.read()).toMatchObject({ status: { mode: 'api-key', busy: true } })
    signedIn.resolve(credential)
    await vi.waitFor(() => expect(controller.progress(flow.flowId)?.phase).toBe('complete'))
    const active = await controller.read()
    expect(active).toMatchObject({ apiKey: AUTH_FIXTURE_KEY, status: { mode: 'browser-login', state: 'signed-in' } })
    expect(JSON.stringify(active.status)).not.toContain(AUTH_FIXTURE_KEY)
    expect(changed).toHaveBeenCalled()

    const reloaded = new CursorAuth({ store, runtime: { login }, changed: () => undefined })
    onTestFinished(() => reloaded.close())
    expect((await reloaded.read()).apiKey).toBe(AUTH_FIXTURE_KEY)
    const seenKeys: string[] = []
    const inspect = (command: string, output: string[]) => run([command, '--profile', 'example', '--json'], text => output.push(text), {
      env: { DSH_HOME: home, CURSOR_API_KEY: 'crsr_example_env_key_0123456789' }, cliAvailable: () => false,
      runtime: { version: () => '1.4.1', async listModels(key) { seenKeys.push(key); return [{ id: 'default' }] } },
    })
    const doctor: string[] = []
    await expect(inspect('doctor', doctor)).resolves.toBe(0)
    expect(seenKeys).toEqual([AUTH_FIXTURE_KEY])
    expect(doctor.join('')).not.toContain(AUTH_FIXTURE_KEY)
    await reloaded.changeMode('api-key')
    expect(await reloaded.read()).not.toHaveProperty('apiKey')
    await reloaded.changeMode('browser-login')
    await reloaded.logout()
    expect(await reloaded.read()).toMatchObject({ status: { state: 'signed-out', mode: 'browser-login' } })
    const after: string[] = []
    await expect(inspect('doctor', after)).resolves.toBe(0)
    expect(seenKeys).toEqual([AUTH_FIXTURE_KEY])
    expect(JSON.parse(after.join(''))).toMatchObject({ configured: false, probe: { kind: 'missing-key' } })
  })

  it.each(['cancel', 'timeout', 'unload'] as const)('结束登录后丢弃 SDK 的迟到结果（%s）', async (reason) => {
    const { store } = await profile()
    const signedIn = Promise.withResolvers<CursorBrowserCredential>()
    const started = Promise.withResolvers<AbortSignal>()
    const controller = new CursorAuth({ store, changed: () => undefined, timeoutMs: reason === 'timeout' ? 25 : 60_000,
      runtime: {
        login({ signal, onLoginUrl }) {
          onLoginUrl(AUTH_FIXTURE_URL)
          started.resolve(signal)
          return signedIn.promise
        },
      },
    })
    onTestFinished(() => controller.close())
    const flow = await controller.start()
    const signal = await started.promise
    expect(controller.progress(flow.flowId)).toMatchObject({ phase: 'waiting', authorizationUrl: AUTH_FIXTURE_URL })
    if (reason === 'cancel') controller.cancel(flow.flowId)
    if (reason === 'unload') controller.close()
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
    if (reason === 'timeout') expect(controller.progress(flow.flowId)).toMatchObject({ phase: 'failed', error: 'timeout' })
    signedIn.resolve(browserCredential())
    expect(controller.progress(flow.flowId)).not.toHaveProperty('authorizationUrl')
    expect(await store.read()).toEqual({ kind: 'ok', mode: 'api-key', revision: null })
  })

  it('检测到过期或远端拒绝后不提供凭据，网络失败不注销账号', async () => {
    const { store } = await profile()
    const credential = browserCredential()
    await store.change(() => ({ mode: 'browser-login', login: credential }))
    let now = credential.createdAtMs
    const changed = vi.fn()
    const controller = new CursorAuth({ store, changed, now: () => now, runtime: { login: vi.fn() } })
    onTestFinished(() => controller.close())
    const { status } = await controller.read()
    controller.reportConnection(status.generation, 'network')
    expect(controller.snapshot()).toMatchObject({ apiKey: AUTH_FIXTURE_KEY, status: { state: 'signed-in', connection: 'network' } })
    controller.reportConnection(status.generation, 'rejected')
    expect(controller.snapshot()).not.toHaveProperty('apiKey')
    expect(controller.snapshot().status.state).toBe('rejected')
    expect(changed).toHaveBeenCalledOnce()
    await store.change(() => ({ mode: 'browser-login', login: credential }))
    expect((await controller.read()).status.state).toBe('signed-in')
    now = credential.apiKeyExpiresAtMs
    expect(await controller.read()).toMatchObject({ status: { state: 'expired' } })
    expect(controller.snapshot()).not.toHaveProperty('apiKey')
    expect(controller.matches(status.generation)).toBe(false)
  })

  it('独立 CLI 退出使共享 profile 的宿主失效，另一个 profile 保留登录', async () => {
    const shared = await profile()
    const other = await profile()
    await Promise.all([shared.store, other.store].map(store => store.change(() => ({ mode: 'browser-login', login: browserCredential() }))))
    const invalidated = Promise.withResolvers<void>()
    const first = new CursorAuth({ store: shared.store, runtime: { login: vi.fn() }, changed: invalidated.resolve })
    const second = new CursorAuth({ store: new CursorAuthStore(shared.directory), runtime: { login: vi.fn() }, changed: vi.fn() })
    onTestFinished(() => { first.close(); second.close() })
    const start = await first.read()
    await second.read()
    first.watchProfile()

    const bin = fileURLToPath(new URL('../lib/bin.js', import.meta.url))
    const { stdout } = await exec(process.execPath, [bin, 'logout-browser', '--profile', 'example', '--json'], {
      env: { ...process.env, DSH_HOME: shared.home, CURSOR_API_KEY: '' },
    })
    expect(JSON.parse(stdout)).toMatchObject({ cleared: true, auth: { mode: 'browser-login', state: 'signed-out' } })
    await invalidated.promise
    expect(first.matches(start.status.generation)).toBe(false)
    expect(first.snapshot()).not.toHaveProperty('apiKey')
    expect(await second.read()).toMatchObject({ status: { state: 'signed-out' } })
    expect(await other.store.read()).toMatchObject({ login: { apiKey: AUTH_FIXTURE_KEY } })
  })

  it('另一个进程的退出修订阻止已开始的登录覆盖退出结果', async () => {
    const { directory, store } = await profile()
    const signedIn = Promise.withResolvers<CursorBrowserCredential>()
    const controller = new CursorAuth({ store, runtime: { login: () => signedIn.promise }, changed: vi.fn() })
    onTestFinished(() => controller.close())
    const flow = await controller.start()
    await new CursorAuthStore(directory).logout()
    signedIn.resolve(browserCredential())
    await vi.waitFor(() => expect(controller.progress(flow.flowId)?.phase).toBe('failed'))
    expect(await store.read()).not.toHaveProperty('login')
  })

  it('写入冲突和损坏状态不会泄露凭据或自动回退', async () => {
    const { directory, store } = await profile()
    const locked = join(directory, '.cursor-connect-auth.json.lock')
    await writeFile(locked, '')
    const controller = new CursorAuth({ store, runtime: { login: async () => browserCredential() }, changed: vi.fn() })
    onTestFinished(() => controller.close())
    const flow = await controller.start()
    await vi.waitFor(() => expect(controller.progress(flow.flowId)).toMatchObject({ phase: 'failed', error: 'busy' }))
    expect(await store.read()).not.toHaveProperty('login')
    await writeFile(join(directory, '.cursor-connect-auth.json'), JSON.stringify({ version: 2, apiKey: AUTH_FIXTURE_KEY }))
    expect(await controller.read()).toEqual({ status: expect.objectContaining({ state: 'storage-error', mode: null }) })
    await expect(controller.start()).rejects.toMatchObject({ kind: 'storage' })
  })
})
