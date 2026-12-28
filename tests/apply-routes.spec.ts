import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

vi.mock('../src/sdk-runtime.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/sdk-runtime.ts')>('../src/sdk-runtime.ts')
  return {
    ...actual,
    createCursorSdkRuntime: vi.fn(() => ({
      version: () => '1.4.1',
      async listModels() { return [{ id: 'default' }] },
      async listCatalog() { return [{ id: 'default', displayName: 'Default' }] },
      async createLocalAgent() { throw new Error('chat is not used in route tests') },
    })),
  }
})
import { Context, Service } from '@deepseek-ai/cordis'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createMessage, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { PreparedAdapterCall } from '@deepseek-ai/dsh-llm'
import { redactSecrets } from '@deepseek-ai/dsh-settings'
import type z from '@deepseek-ai/schemastery'
import type { CursorChatRuntime } from '../src/chat-runtime.ts'
import { clearCursorVault, cursorVaultPath, readCursorVault, writeCursorVault } from '../src/credentials.ts'
import { writeCursorApiKey } from '../src/client/settings-write.ts'
import { apply, attachmentStoreFrom, Config, inject, name } from '../src/index.ts'
import { cursorCredentialWritesOf } from '../src/credential-writes.ts'
import { createCursorSdkRuntime } from '../src/sdk-runtime.ts'
import {
  CURSOR_AUTH_PATHS, CURSOR_LOGIN_HEADER, CURSOR_MODELS_PATH, CURSOR_MODELS_REFRESH_PATH, CURSOR_MODELS_SAVE_PATH,
  CURSOR_PROBE_PATH, CURSOR_SAVE_PATH, CURSOR_SAVED_KEY_PATH, CURSOR_STATUS_PATH, isCursorLoginFlowDto,
  CURSOR_DELEGATION_PREFS_PATH, CURSOR_DELEGATION_PROGRESS_PATH,
  type CursorModelDraft,
} from '../src/status-paths.ts'
import { AUTH_FIXTURE_KEY, AUTH_FIXTURE_URL, browserCredential } from './auth-fixtures.ts'
import { sendLoopback } from './loopback-request.ts'
import { variantOnlyThinkingModel } from './model-parameter-fixtures.ts'
import { INVALID_VAULT_CASES, VAULT_FIXTURE_DETAIL } from './vault-fixtures.ts'

const KEY = 'crsr_example_key_0123456789abcdef'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

interface HostAdapter {
  stream(input: { provider: string, model: string, messages: readonly unknown[] }): AsyncIterable<unknown>
  prepareCall(provider: string, model: string): Promise<PreparedAdapterCall>
}

interface HostDouble {
  root?: Context
  logger: { info(message: unknown): void, error?(message: unknown): void }
  settings: {
    describe(): readonly { ns: string, value: unknown, revision: number }[]
    mutate(ns: string, ops: readonly { op?: string, value?: unknown }[]): Promise<void>
  }
  inject(deps: readonly string[], callback: (inner: unknown) => (() => void) | void): void
  get?(name: string): unknown
  on?(name: string, listener: () => void): () => boolean
  onAdapter?(adapter: HostAdapter): void
}

const unloaders: Array<() => void> = []

/**
 * Cordis Context 是运行时代理。测试只补 apply 实际调用的方法，
 * 所以先收成 unknown 再看成 Context。
 */
function useHost(host: HostDouble): Context {
  return {
    ...host,
    get(name: string) { return host.get?.(name) },
    effect(execute: () => unknown) {
      const dispose = execute()
      if (typeof dispose === 'function') unloaders.push(dispose as () => void)
      return () => {}
    },
    llm: {
      registerAdapter(_providers: string[], adapter: HostAdapter) {
        host.onAdapter?.(adapter)
        const handle = (() => {}) as { (): void, replace(providers: string[]): void }
        handle.replace = () => {}
        return handle
      },
      registerConfigurableProviders() { return () => {} },
      registerModelDiscovery() { return () => {} },
    },
  } as unknown as Context
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
    // 读完才会暴露附件服务或运行时的错误。
  }
}

function clearApiKeyEnv(): void {
  delete process.env.CURSOR_API_KEY
}

function live<T>(value: T): { get(): T } {
  return { get: () => value }
}

function pluginConfig(apiKey: Config['apiKey']): Config {
  return {
    apiKey,
    modelSelectionSaved: live(false),
    enabledModelIds: live([]),
    contextByModel: live('{}'),
    thinkingByModel: live('{}'),
    paramsByModel: live('{}'),
    maxModeModelIds: live([]),
    imageModelIds: live([]),
    imageSelectionSaved: live(false),
    delegation: live({ enabled: false, permissionMode: 'read-only', sessionContinuity: 'auto' }),
    delegationDefaultDir: live(''),
    delegationAllowedDirs: live([]),
  }
}

function mountSaveRoute(
  root: Context,
  settings: HostDouble['settings'],
  readKey: () => string | undefined,
  hasSettings = () => true,
): { handle: Handler, dispose: () => Promise<void> } {
  let handle: Handler | undefined
  const ctx = useHost({
    root, settings, logger: { info() {} },
    inject(deps, callback) {
      if (!deps.includes('webServer')) return
      callback({
        webServer: {
          register(route: { path: string, handler: Handler }) {
            if (route.path === CURSOR_SAVE_PATH) {
              handle = route.handler
            }
            return () => {}
          },
        },
      })
    },
  })
  // Cordis 不允许已卸载的上下文再获取注入的服务。
  Object.defineProperty(ctx, 'settings', { get() {
    if (!hasSettings()) throw new Error('settings unavailable in inactive context')
    return settings
  } })
  const firstEffect = unloaders.length
  apply(ctx, pluginConfig({ get: readKey }))
  const effects = unloaders.splice(firstEffect)
  async function dispose(): Promise<void> {
    await Promise.all(effects.splice(0).map(unload => Promise.resolve(unload())))
  }
  onTestFinished(dispose)
  if (handle === undefined) throw new Error('save route missing')
  return { handle, dispose }
}

async function listenSaveRoute(serve: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const server = createServer(serve)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()) })
  onTestFinished(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

describe('插件挂上凭据路由', () => {
  it.each([false, true])('委派已停用：旧 enabled=%s 及后续设置变更均不注册入口', async (initialEnabled) => {
    let enabled = initialEnabled
    let notify: (() => void) | undefined
    const registered = new Map<string, unknown>()
    const routes = new Set<string>()
    const legacyPrefs = { permissionMode: 'full', sessionContinuity: 'auto' } as const
    const config = {
      ...pluginConfig({ get: () => undefined }),
      delegation: { get: () => ({ enabled, ...legacyPrefs }) },
    }
    apply(useHost({
      logger: { info() {} },
      settings: { describe: () => [], mutate: async () => {} },
      inject(deps, callback) {
        const service = deps[0]
        if (service === 'webServer') {
          const dispose = callback({
            webServer: {
              register(route: { path: string }) {
                routes.add(route.path)
                return () => { routes.delete(route.path) }
              },
            },
          })
          if (typeof dispose === 'function') unloaders.push(dispose)
          return
        }
        if (service !== 'tools' && service !== 'commands') return
        const dispose = callback({
          [service]: {
            register(definition: { name: string }) {
              registered.set(definition.name, definition)
              return () => { registered.delete(definition.name) }
            },
          },
        })
        if (typeof dispose === 'function') unloaders.push(dispose)
      },
      on(name, listener) {
        if (name === 'loader/volatile-update') notify = listener
        return () => { notify = undefined; return true }
      },
    }), config)
    expect(registered.size).toBe(0)
    enabled = true
    notify?.()
    expect(registered.size).toBe(0)
    expect(routes).toContain(CURSOR_STATUS_PATH)
    expect(routes).not.toContain(CURSOR_DELEGATION_PREFS_PATH)
    expect(routes).not.toContain(CURSOR_DELEGATION_PROGRESS_PATH)
    enabled = false
    notify?.()
    expect(registered.size).toBe(0)
  })

  it('宿主装配只接受可调用的读图方法，卸载时返回关闭 Promise', async () => {
    // 预置同一把测试 Key，读图测试不同时触发两条首次保管库写入。
    await writeCursorVault(KEY)
    expect(attachmentStoreFrom(undefined)).toBeUndefined()
    expect(attachmentStoreFrom({ readImageRequest: 'nope' })).toBeUndefined()
    const image: ImageAttachmentRef = {
      attachmentId: AttachmentId('img-host'),
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const messages = [createMessage({
      role: 'user',
      content: [{ type: 'image', attachment: image }],
      source: { kind: 'user' },
    })]
    const config = {
      ...pluginConfig({ get: () => KEY }),
      imageSelectionSaved: live(true),
      imageModelIds: live(['default']),
    }
    let adapter: HostAdapter | undefined
    const rejected = {
      logger: { info() {} },
      settings: {
        describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
        mutate: async () => {},
      },
      get(name: string) {
        return name === 'attachments' ? { readImageRequest: 'nope' } : undefined
      },
      onAdapter(next: HostAdapter) { adapter = next },
      inject(deps: readonly string[], callback: (inner: unknown) => void) {
        if (!deps.includes('webServer')) return
        callback({ webServer: { register() { return () => {} } } })
      },
    }
    apply(useHost(rejected), config)
    await vi.waitFor(() => { expect(adapter).toBeDefined() })
    const registered = adapter
    if (registered === undefined) throw new Error('adapter was not registered')
    await vi.waitFor(async () => {
      await expect(drain(registered.stream({
        provider: 'cursor',
        model: 'default',
        messages,
      }))).rejects.toThrow(/durable attachment service/)
    })
    const dispose = unloaders.at(-1)
    if (dispose === undefined) throw new Error('missing disposer')
    const pending = dispose()
    expect(pending).toBeInstanceOf(Promise)
    await pending
    unloaders.pop()

    let read = false
    let wiredAdapter: HostAdapter | undefined
    const accepted = {
      ...rejected,
      get(name: string) {
        if (name !== 'attachments') return undefined
        return {
          async readImageRequest() {
            read = true
            return {
              variantId: ImageVariantId('img-host-v'),
              attachment: image,
              data: Uint8Array.from([1]),
              mediaType: 'image/png' as const,
              bytes: 1,
              width: 1,
              height: 1,
              depth: 'uchar' as const,
              space: 'srgb' as const,
              hasAlpha: false,
            }
          },
        }
      },
      onAdapter(next: HostAdapter) { wiredAdapter = next },
    }
    apply(useHost(accepted), config)
    await vi.waitFor(() => { expect(wiredAdapter).toBeDefined() })
    const wired = wiredAdapter
    if (wired === undefined) throw new Error('adapter was not registered')
    // 仅重试等待目录就绪。首次加载 pi-ai 并发送请求可能超过 waitFor 的默认时限。
    await vi.waitFor(async () => {
      const prepared = await wired.prepareCall('cursor', 'default')
      expect(prepared.model.inputModalities).toContain('image')
    })
    await drain(wired.stream({ provider: 'cursor', model: 'default', messages }))
    expect(read).toBe(true)
  })

  it('保留的旧委派配置全部隐藏，通用设置也不展示目录字段', () => {
    const schema = Config as { dict?: Record<string, { meta?: { hidden?: boolean } }> }
    for (const field of ['delegation', 'delegationDefaultDir', 'delegationAllowedDirs']) {
      expect(schema.dict?.[field]?.meta?.hidden, field).toBe(true)
    }
  })

  it('模型目录字段标记为 volatile，宿主才能 mutate', () => {
    const schema = Config as { dict?: Record<string, { meta?: { volatile?: boolean } }> }
    for (const field of [
      'modelSelectionSaved',
      'enabledModelIds',
      'contextByModel',
      'thinkingByModel',
      'paramsByModel',
      'maxModeModelIds',
      'imageModelIds',
      'imageSelectionSaved',
    ]) {
      expect(schema.dict?.[field]?.meta?.volatile).toBe(true)
    }
  })

  const previousKey = process.env.CURSOR_API_KEY

  beforeEach(async () => {
    clearApiKeyEnv()
    await clearCursorVault()
  })

  afterEach(async () => {
    await Promise.all(unloaders.splice(0).map(unload => Promise.resolve(unload())))
    if (previousKey === undefined) delete process.env.CURSOR_API_KEY
    else process.env.CURSOR_API_KEY = previousKey
  })

  it('Cordis 4.2 重载只保留根写入队列，旧路由和模型登记均已释放', async () => {
    const ctx = new Context()
    const routes = new Set<string>()
    ctx.provide('settings', { describe: () => [] })
    ctx.provide('webServer', {
      register(route: { path: string }) {
        routes.add(route.path)
        return () => { routes.delete(route.path) }
      },
    })
    try {
      await ctx.plugin(LlmRuntime)
      const queue = cursorCredentialWritesOf(ctx)
      for (let cycle = 0; cycle < 2; cycle++) {
        const fiber = await ctx.plugin({ name, inject, Config, apply }, {})
        expect(cursorCredentialWritesOf(fiber.ctx)).toBe(queue)
        await vi.waitFor(() => expect(ctx.llm.listProviders()).toEqual([{ id: 'cursor', name: 'Cursor' }]))
        expect(ctx.llm.listConfigurableProviders()).toMatchObject([{ provider: 'cursor', settingsNs: name }])
        expect(routes.has(CURSOR_STATUS_PATH)).toBe(true)
        const request = { provider: 'cursor', apiKey: KEY }
        await expect(ctx.llm.discoverModels(name, request)).resolves.toMatchObject([{ id: 'default' }])
        await fiber.dispose()
        expect(ctx.llm.listProviders()).toEqual([])
        expect(ctx.llm.listConfigurableProviders()).toEqual([])
        await expect(ctx.llm.discoverModels(name, request)).rejects.toMatchObject({ code: 'NO_DISCOVERY' })
        expect(routes.size).toBe(0)
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('DSH 0.3 只允许宿主认证的本机浏览器和桌面会话访问账号与保存的 Key', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'cursor-profile-'))
    onTestFinished(() => rmSync(profile, { recursive: true, force: true }))
    const routes = new Map<string, Handler>()
    const name = `dsh-auth-${'a'.repeat(43)}`
    const browser = `${name}=v1.example.signature`
    const desktop = `dsh-desktop-session=${'d'.repeat(43)}`
    const api = `${name}=v2.example.signature`
    const peer = (kind: string, aborted = false) => ({ principal: { kind }, signal: { aborted } })
    const connection = {
      browserPeer: peer('owner'),
      admit(req: IncomingMessage) {
        const cookie = req.headers.cookie
        if (cookie === browser || cookie === desktop || cookie?.includes(api)
          || req.headers.authorization !== undefined || req.headers['x-other-token'] !== undefined) {
          return { peer: peer('owner') }
        }
        if (cookie === `${name}=v1.busy.signature`) return { rejection: 503 }
        if (cookie === `${name}=v1.guest.signature`) return { peer: peer('guest') }
        if (cookie === `${name}=v1.expired.signature`) return { peer: peer('owner', true) }
        return { rejection: 401 }
      },
    }
    apply(useHost({
      settings: { describe: () => [], mutate: async () => {} },
      logger: { info() {} },
      get(name) {
        if (name === 'profileContext') return { dir: profile }
        if (name === 'connection') return connection
      },
      inject(deps, callback) {
        if (deps.includes('webServer')) callback({
          webServer: { register(route: { path: string, handler: Handler }) { routes.set(route.path, route.handler) } },
        })
      },
    }), pluginConfig(live(KEY)))
    const port = await listenSaveRoute((req, res) => {
      const handler = routes.get(req.url ?? '')
      if (handler === undefined) res.writeHead(404).end()
      else void handler(req, res)
    })
    for (const path of [CURSOR_AUTH_PATHS.status, CURSOR_SAVED_KEY_PATH]) {
      const read = (cookie: string) => sendLoopback(port, { path, method: 'GET', headers: { cookie } })
      for (const cookie of [browser, desktop]) {
        const response = await read(cookie)
        expect(response.status).toBe(200)
        expect(response.body.includes(KEY)).toBe(path === CURSOR_SAVED_KEY_PATH)
      }
      expect((await read(`${name}=v1.busy.signature`)).status).toBe(503)
      const invalid = `${name}=v1.invalid.signature`
      const mixed = await sendLoopback(port, {
        path, method: 'GET', headers: { cookie: invalid, authorization: 'Bearer example', 'x-other-token': 'example' },
      })
      expect(mixed.status).toBe(401)
      expect(mixed.body).not.toContain(KEY)
      for (const cookie of [api, `${name}=v1.guest.signature`, `${name}=v1.expired.signature`, invalid, `${invalid}; ${api}`]) {
        const response = await read(cookie)
        expect([401, 403]).toContain(response.status)
        expect(response.body).not.toContain(KEY)
      }
    }
  })

  it.each(['connection.authentication', 'connection:authentication'] as const)(
    '经子服务 %s 认证的桌面和浏览器会话可通过全部受保护路由',
    async (authenticationService) => {
    const profile = mkdtempSync(join(tmpdir(), 'cursor-cordis-auth-'))
    onTestFinished(() => rmSync(profile, { recursive: true, force: true }))
    const routes = new Map<string, Handler>()
    const cookieName = `dsh-auth-${'b'.repeat(43)}`
    const browser = `${cookieName}=v1.example.signature`
    const desktop = `dsh-desktop-session=${'e'.repeat(43)}`
    const api = `${cookieName}=v2.example.signature`
    const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

    class FakeAuthentication extends Service {
      constructor(ctx: Context) {
        super(ctx, authenticationService)
      }
      authenticate(req: IncomingMessage) {
        const cookie = req.headers.cookie
        if (cookie === browser || cookie === desktop || cookie?.includes(api)) return { peer: ownerPeer() }
        return { rejection: 401 }
      }
    }
    class FakeHostConnection extends Service {
      readonly browserPeer = ownerPeer()
      readonly authentication: FakeAuthentication
      constructor(ctx: Context) {
        super(ctx, 'connection')
        this.authentication = (ctx as unknown as Record<string, FakeAuthentication>)[authenticationService]!
      }
      admit(req: IncomingMessage) {
        // 与宿主 HostConnectionService.admit 相同：通过 this.authentication 读取子服务。
        return this.authentication.authenticate(req)
      }
    }

    const ctx = new Context()
    ctx.provide('settings', { describe: () => [{ ns: name, value: {}, revision: 1 }], mutate: async () => {} })
    ctx.provide('profileContext', { dir: profile })
    ctx.provide('webServer', {
      register(route: { path: string, handler: Handler }) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin((hostCtx: Context) => {
        new FakeAuthentication(hostCtx)
        hostCtx.inject([authenticationService], (scoped) => {
          new FakeHostConnection(scoped)
        })
      })
      const fiber = await ctx.plugin({ name, inject, Config, apply }, { apiKey: KEY })
      const port = await listenSaveRoute((req, res) => {
        const handler = routes.get(req.url ?? '')
        if (handler === undefined) res.writeHead(404).end()
        else void handler(req, res)
      })
      for (const cookie of [desktop, browser]) {
        expect((await sendLoopback(port, { path: CURSOR_AUTH_PATHS.status, method: 'GET', headers: { cookie } })).status).toBe(200)
        expect((await sendLoopback(port, { path: CURSOR_MODELS_PATH, method: 'GET', headers: { cookie } })).status).toBe(200)
        expect((await sendLoopback(port, { path: CURSOR_PROBE_PATH, method: 'POST', headers: { cookie } })).status).toBe(200)
        const saved = await sendLoopback(port, { path: CURSOR_SAVED_KEY_PATH, method: 'GET', headers: { cookie } })
        expect(saved.status).toBe(200)
        expect(saved.body).toContain(KEY)
      }
      const apiRejected = await sendLoopback(port, { path: CURSOR_AUTH_PATHS.status, method: 'GET', headers: { cookie: api } })
      expect(apiRejected.status).toBe(403)
      const apiKeyRejected = await sendLoopback(port, { path: CURSOR_SAVED_KEY_PATH, method: 'GET', headers: { cookie: api } })
      expect(apiKeyRejected.status).toBe(403)
      expect(apiKeyRejected.body).not.toContain(KEY)
      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('设置页账号登录只向发起者返回授权链接，目录和真实回环对话使用同一账号', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'cursor-auth-host-'))
    onTestFinished(() => rmSync(profile, { recursive: true, force: true }))
    const authorized = Promise.withResolvers<ReturnType<typeof browserCredential>>()
    const login = vi.fn<ReturnType<typeof createCursorSdkRuntime>['login']>(async ({ onLoginUrl }) => {
      onLoginUrl(AUTH_FIXTURE_URL)
      return authorized.promise
    })
    const listCatalog = vi.fn(async (_apiKey: string) => [{ id: 'default' }])
    const listModels = vi.fn(async (_apiKey: string) => [{ id: 'default' }])
    const createLocalAgent = vi.fn<CursorChatRuntime['createLocalAgent']>(async () => ({
      async send() {
        return {
          async *stream() { yield { type: 'assistant', text: '账号模式的离线答复' } },
          async cancel() {},
          async wait() { return { status: 'finished' } },
        }
      },
      close() {},
    }))
    vi.mocked(createCursorSdkRuntime).mockReturnValueOnce({
      version: () => '1.4.1', login, listModels, listCatalog, createLocalAgent,
    })
    const adapter = Promise.withResolvers<HostAdapter>()
    const routes = new Map<string, Handler>()
    const browserPeer = {}
    const connection = {
      browserPeer,
      admit(req: IncomingMessage) {
        if (req.headers.cookie === 'dsh=browser') return { peer: browserPeer }
        if (req.headers.authorization === 'Bearer example') return { peer: {} }
        return { rejection: 401 }
      },
    }
    apply(useHost({
      settings: { describe: () => [], mutate: async () => {} },
      logger: { info() {} },
      get(name) {
        if (name === 'profileContext') return { dir: profile }
        if (name === 'connection') return connection
      },
      inject(deps, callback) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: { register(route: { path: string, handler: Handler }) { routes.set(route.path, route.handler) } },
        })
      },
      onAdapter: adapter.resolve,
    }), pluginConfig({ get: () => undefined }))
    const port = await listenSaveRoute((req, res) => {
      const handler = routes.get(req.url ?? '')
      if (handler === undefined) res.writeHead(404).end()
      else void handler(req, res)
    })
    const owner = { cookie: 'dsh=browser' }
    const post = { ...owner, 'Content-Type': 'application/json' }
    const start = (headers?: Record<string, string>, body = '{}', origin?: string) => sendLoopback(port, {
      path: CURSOR_AUTH_PATHS.login, method: 'POST', body,
      ...headers === undefined ? {} : { headers },
      ...origin === undefined ? {} : { origin },
    })
    expect((await start()).status).toBe(401)
    expect((await start({ authorization: 'Bearer example' })).status).toBe(403)
    expect((await start(post, '{}', 'https://example.com')).status).toBe(403)
    expect((await start(owner)).status).toBe(415)
    expect((await start(post, JSON.stringify({ unused: 'x'.repeat(1100) }))).status).toBe(413)
    expect(login).not.toHaveBeenCalled()

    const receipt = await start(post)
    expect(receipt.status).toBe(202)
    const created: unknown = JSON.parse(receipt.body)
    if (!isCursorLoginFlowDto(created)) throw new Error('invalid login response')
    const flowHeaders = { ...owner, [CURSOR_LOGIN_HEADER]: created.flowId }
    const status = await sendLoopback(port, { path: CURSOR_AUTH_PATHS.status, method: 'GET', headers: owner })
    expect(status.headers['cache-control']).toBe('no-store')
    expect(status.body).not.toContain(created.flowId)
    expect(status.body).not.toContain(AUTH_FIXTURE_URL)
    const missing = await sendLoopback(port, { path: CURSOR_AUTH_PATHS.flow, method: 'GET', headers: owner })
    expect(missing.status).toBe(404)
    const flow = await sendLoopback(port, { path: CURSOR_AUTH_PATHS.flow, method: 'GET', headers: flowHeaders })
    expect(JSON.parse(flow.body)).toMatchObject({ phase: 'waiting', authorizationUrl: AUTH_FIXTURE_URL })
    expect((await start(post)).status).toBe(409)

    // 两种凭据同时存在时，账号模式优先使用本次签发的凭据。
    process.env.CURSOR_API_KEY = KEY
    authorized.resolve(browserCredential())
    await vi.waitFor(async () => {
      const current = await sendLoopback(port, { path: CURSOR_AUTH_PATHS.status, method: 'GET', headers: owner })
      expect(JSON.parse(current.body)).toMatchObject({ mode: 'browser-login', state: 'signed-in', connection: 'ready' })
      expect(current.body).not.toContain(AUTH_FIXTURE_KEY)
    })
    expect(listCatalog).toHaveBeenLastCalledWith(AUTH_FIXTURE_KEY)
    const unauthorizedProbe = await sendLoopback(port, { path: CURSOR_PROBE_PATH, method: 'POST' })
    expect(unauthorizedProbe.status).toBe(401)
    expect(listModels).not.toHaveBeenCalled()
    const registered = await adapter.promise
    const chunks: unknown[] = []
    for await (const chunk of registered.stream({
      provider: 'cursor', model: 'default',
      messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)
    expect(JSON.stringify(chunks)).toContain('账号模式的离线答复')
    expect(createLocalAgent).toHaveBeenCalledWith(expect.objectContaining({ apiKey: AUTH_FIXTURE_KEY }))

    const loggedOut = await sendLoopback(port, { path: CURSOR_AUTH_PATHS.logout, method: 'POST', headers: post, body: '{}' })
    expect(JSON.parse(loggedOut.body)).toMatchObject({ mode: 'browser-login', state: 'signed-out' })
    const probe = await sendLoopback(port, { path: CURSOR_PROBE_PATH, method: 'POST', headers: owner })
    expect(JSON.parse(probe.body)).toMatchObject({ kind: 'missing-key' })
    expect(listModels).not.toHaveBeenCalled()
  })

  it.each([
    { direct: true, duringSave: false, failWrite: false, viaScope: false, sameKey: false },
    { direct: false, duringSave: false, failWrite: false, viaScope: false, sameKey: false },
    { direct: true, duringSave: true, failWrite: false, viaScope: false, sameKey: false },
    { direct: false, duringSave: true, failWrite: false, viaScope: false, sameKey: false },
    { direct: true, duringSave: true, failWrite: true, viaScope: false, sameKey: false },
    { direct: false, duringSave: true, failWrite: true, viaScope: false, sameKey: false },
    { direct: true, duringSave: false, failWrite: false, viaScope: true, sameKey: false },
    { direct: false, duringSave: false, failWrite: false, viaScope: true, sameKey: false },
    { direct: true, duringSave: false, failWrite: false, viaScope: false, sameKey: true },
    { direct: false, duringSave: false, failWrite: false, viaScope: false, sameKey: true },
    { direct: true, duringSave: false, failWrite: false, viaScope: true, sameKey: true },
    { direct: false, duringSave: false, failWrite: false, viaScope: true, sameKey: true },
  ])('设置页保存 API Key 的身份隔离，直接调用 $direct，写入中 $duringSave，部分失败 $failWrite，作用域 $viaScope，同值 $sameKey', async ({ direct, duringSave, failWrite, viaScope, sameKey }) => {
    let apiKey: string | undefined = KEY
    let volatileUpdate: (() => void) | undefined
    const replacement = sameKey ? KEY : 'crsr_example_replacement_key_1234'
    const writing = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    await writeCursorVault(KEY)
    const createLocalAgent = vi.fn<CursorChatRuntime['createLocalAgent']>(async () => ({
      async send() {
        return {
          async *stream() { yield { type: 'assistant', text: '新凭据的离线答复' } },
          async cancel() {},
          async wait() { return { status: 'finished' } },
        }
      },
      close() {},
    }))
    vi.mocked(createCursorSdkRuntime).mockReturnValueOnce({
      version: () => '1.4.1',
      async listModels() { return [variantOnlyThinkingModel] },
      async listCatalog() { return [variantOnlyThinkingModel] },
      createLocalAgent,
      async login() { throw new Error('login is not used in route tests') },
    })
    const adapter = Promise.withResolvers<HostAdapter>()
    const routes = new Map<string, Handler>()
    apply(useHost({
      logger: { info() {} },
      settings: {
        describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
        async mutate(_ns, ops) {
          writing.resolve()
          await releaseWrite.promise
          const op = ops[0]
          apiKey = op?.op === 'set' && typeof op.value === 'string' ? op.value : undefined
          volatileUpdate?.()
          if (failWrite) throw new Error('test partial write failure')
        },
      },
      on(name, listener) {
        if (name === 'loader/volatile-update') volatileUpdate = listener
        return () => { volatileUpdate = undefined; return true }
      },
      onAdapter: adapter.resolve,
      inject(deps, callback) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: { register(route: { path: string, handler: Handler }) { routes.set(route.path, route.handler) } },
        })
      },
    }), pluginConfig({ get: () => apiKey }))
    const registered = await adapter.promise
    const port = await listenSaveRoute((req, res) => {
      const handle = routes.get(req.url ?? '')
      if (handle === undefined) res.writeHead(404).end()
      else void handle(req, res)
    })
    const refresh = await sendLoopback(port, { path: CURSOR_MODELS_REFRESH_PATH, method: 'POST' })
    expect(JSON.parse(refresh.body)).toMatchObject({ kind: 'ok', models: [{ id: 'default' }] })
    const input = {
      provider: 'cursor', model: 'default',
      messages: [createMessage({ role: 'user', content: [{ type: 'text', text: '验证凭据切换' }], source: { kind: 'user' } })],
    }
    let prepared = !duringSave && !direct ? await registered.prepareCall('cursor', 'default') : undefined
    let old = !duringSave && direct ? registered.stream(input) : undefined
    const saving = viaScope
      ? writeCursorApiKey({
        async set(_field, value) {
          if (typeof value !== 'string') throw new Error('expected key string')
          apiKey = value
          volatileUpdate?.()
          return true
        },
        async unset() { throw new Error('clear is not used in this case') },
      }, replacement).then(() => ({ status: 200 }))
      : sendLoopback(port, {
        path: CURSOR_SAVE_PATH, method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: replacement }),
      })
    try {
      if (duringSave) {
        await writing.promise
        prepared = direct ? undefined : await registered.prepareCall('cursor', 'default')
        old = direct ? registered.stream(input) : undefined
      }
    } finally {
      releaseWrite.resolve()
    }
    const saved = await saving
    expect(saved.status).toBe(failWrite ? 500 : 200)
    const stale = old ?? prepared?.stream(input)
    if (stale === undefined) throw new Error('missing stale stream')
    const chunks: unknown[] = []
    for await (const chunk of stale) chunks.push(chunk)
    expect.soft(createLocalAgent).toHaveBeenCalledTimes(sameKey ? 1 : 0)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: sameKey ? 'stop' : 'error' } })
    const fresh: unknown[] = []
    for await (const chunk of registered.stream(input)) fresh.push(chunk)
    expect(fresh.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(createLocalAgent).toHaveBeenCalledTimes(sameKey ? 2 : 1)
    expect(createLocalAgent).toHaveBeenCalledWith(expect.objectContaining({ apiKey: replacement }))
  })

  it.each([
    { direct: true, restoreSameKey: false, mirrored: false },
    { direct: false, restoreSameKey: false, mirrored: false },
    { direct: true, restoreSameKey: true, mirrored: false },
    { direct: false, restoreSameKey: true, mirrored: false },
    { direct: true, restoreSameKey: false, mirrored: true },
    { direct: false, restoreSameKey: false, mirrored: true },
    { direct: true, restoreSameKey: true, mirrored: true },
    { direct: false, restoreSameKey: true, mirrored: true },
  ])('作用域清空 Key 时按真实保管库隔离，直接调用 $direct，同值恢复 $restoreSameKey，已镜像 $mirrored', async ({ direct, restoreSameKey, mirrored }) => {
    let apiKey: string | undefined = KEY
    let volatileUpdate: (() => void) | undefined
    await writeCursorVault(KEY)
    const createLocalAgent = vi.fn<CursorChatRuntime['createLocalAgent']>(async () => ({
      async send() {
        return {
          async *stream() { yield { type: 'assistant', text: '保管库凭据的离线答复' } },
          async cancel() {},
          async wait() { return { status: 'finished' } },
        }
      },
      close() {},
    }))
    vi.mocked(createCursorSdkRuntime).mockReturnValueOnce({
      version: () => '1.4.1',
      async listModels() { return [variantOnlyThinkingModel] },
      async listCatalog() { return [variantOnlyThinkingModel] },
      createLocalAgent,
      async login() { throw new Error('login is not used in route tests') },
    })
    const adapter = Promise.withResolvers<HostAdapter>()
    const routes = new Map<string, Handler>()
    apply(useHost({
      logger: { info() {} },
      settings: { describe: () => [], async mutate() {} },
      on(name, listener) {
        if (name === 'loader/volatile-update') volatileUpdate = listener
        return () => { volatileUpdate = undefined; return true }
      },
      onAdapter: adapter.resolve,
      inject(deps, callback) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: { register(route: { path: string, handler: Handler }) { routes.set(route.path, route.handler) } },
        })
      },
    }), pluginConfig({ get: () => apiKey }))
    const registered = await adapter.promise
    const port = await listenSaveRoute((req, res) => {
      const handle = routes.get(req.url ?? '')
      if (handle === undefined) res.writeHead(404).end()
      else void handle(req, res)
    })
    const refresh = await sendLoopback(port, { path: CURSOR_MODELS_REFRESH_PATH, method: 'POST' })
    expect(JSON.parse(refresh.body)).toMatchObject({ kind: 'ok', models: [{ id: 'default' }] })
    const scope = {
      async set(_field: string, value: unknown) {
        if (typeof value !== 'string') throw new Error('expected key string')
        apiKey = value
        volatileUpdate?.()
        return true
      },
      async unset() {
        apiKey = undefined
        volatileUpdate?.()
        return true
      },
    }
    const input = {
      provider: 'cursor', model: 'default',
      messages: [createMessage({ role: 'user', content: [{ type: 'text', text: '验证保管库回退' }], source: { kind: 'user' } })],
    }
    const replacement = 'crsr_example_replacement_key_1234'
    await writeCursorApiKey(scope, replacement)
    if (mirrored) {
      const status = await sendLoopback(port, { path: CURSOR_STATUS_PATH, method: 'GET' })
      expect(status.status).toBe(200)
      expect(await readCursorVault()).toBe(replacement)
    }
    const fallbackKey = mirrored ? replacement : KEY
    const beforeClear = direct ? registered.stream(input) : (await registered.prepareCall('cursor', 'default')).stream(input)
    await writeCursorApiKey(scope, '')
    const fallback = direct ? registered.stream(input) : (await registered.prepareCall('cursor', 'default')).stream(input)
    if (restoreSameKey) await writeCursorApiKey(scope, fallbackKey)
    const staleChunks: unknown[] = []
    for await (const chunk of beforeClear) staleChunks.push(chunk)
    expect.soft(createLocalAgent).toHaveBeenCalledTimes(mirrored ? 1 : 0)
    expect.soft(staleChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: mirrored ? 'stop' : 'error' } })
    const fallbackChunks: unknown[] = []
    for await (const chunk of fallback) fallbackChunks.push(chunk)
    expect(fallbackChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(createLocalAgent).toHaveBeenCalledTimes(mirrored ? 2 : 1)
    expect(createLocalAgent).toHaveBeenCalledWith(expect.objectContaining({ apiKey: fallbackKey }))
  })

  it.each([false, true])('直接保存未声明的 1m/high 时拒绝写入（Max：%s）', async maxOn => {
    vi.mocked(createCursorSdkRuntime).mockReturnValueOnce({
      version: () => '1.4.1',
      async listModels() { return [variantOnlyThinkingModel] },
      async listCatalog() { return [variantOnlyThinkingModel] },
      async createLocalAgent() { throw new Error('chat is not used in route tests') },
      async login() { throw new Error('login is not used in route tests') },
    })
    const mutate = vi.fn<HostDouble['settings']['mutate']>(async () => {})
    const routes = new Map<string, Handler>()
    apply(useHost({
      logger: { info() {} },
      settings: {
        describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
        mutate,
      },
      inject(deps, callback) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: {
            register(route: { path: string, handler: Handler }) {
              routes.set(route.path, route.handler)
              return () => { routes.delete(route.path) }
            },
          },
        })
      },
    }), pluginConfig({ get: () => KEY }))
    const port = await listenSaveRoute((req, res) => {
      const handle = routes.get(req.url ?? '')
      if (handle === undefined) {
        res.writeHead(404).end()
        return
      }
      void handle(req, res)
    })
    const refresh = await sendLoopback(port, { path: CURSOR_MODELS_REFRESH_PATH, method: 'POST' })
    expect(JSON.parse(refresh.body)).toMatchObject({ kind: 'ok', models: [{ id: 'default' }] })
    const draft: CursorModelDraft = {
      enabledModelIds: ['default'],
      contextByModel: { default: '1m' },
      thinkingByModel: { default: 'high' },
      paramsByModel: {},
      maxModeModelIds: maxOn ? ['default'] : [],
      imageModelIds: [],
    }
    const save = (body: CursorModelDraft) => sendLoopback(port, {
      path: CURSOR_MODELS_SAVE_PATH,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

    const rejected = await save(draft)
    expect(rejected.status).toBe(400)
    expect(JSON.parse(rejected.body)).toEqual({ error: 'invalid model parameter combination' })
    expect((await save({ ...draft, enabledModelIds: [] })).status).toBe(400)
    expect(mutate).not.toHaveBeenCalled()
    expect((await save({ ...draft, thinkingByModel: { default: 'low' } })).status).toBe(200)
    expect((await save({ ...draft, contextByModel: { default: '200k' } })).status).toBe(200)
    expect((await save({ ...draft, contextByModel: { default: '200k' }, thinkingByModel: {} })).status).toBe(200)
    expect(mutate).toHaveBeenCalledTimes(3)
  })

  describe.each(INVALID_VAULT_CASES)('保管库 apiKey 为$shape', ({ contents }) => {
    const envKey = 'crsr_example_env_key_0123456789abcd'
    const initialKey = 'crsr_example_previous_key_0123456789'

    it.each([
      { name: '设置优先', settings: KEY, environment: envKey, apiKey: KEY, source: 'settings', mask: 'crsr…cdef' },
      { name: '使用环境变量', settings: ' ', environment: envKey, apiKey: envKey, source: 'env', mask: 'crsr…abcd' },
      { name: '没有有效凭据', settings: ' ', environment: ' ', apiKey: undefined, source: undefined, mask: undefined },
    ])('状态、探测、对话和目录能正常响应：$name', async ({ settings, environment, apiKey, source, mask }) => {
      const listModels = vi.fn(async (_apiKey: string) => [{ id: 'default' }])
      const listCatalog = vi.fn(async (_apiKey: string) => [{ id: 'default', displayName: 'Default' }])
      const createLocalAgent = vi.fn<CursorChatRuntime['createLocalAgent']>(async () => ({
        async send() {
          return {
            async *stream() { yield { type: 'assistant', text: '离线答复' } },
            async cancel() {},
            async wait() { return { status: 'finished' } },
          }
        },
        close() {},
      }))
      vi.mocked(createCursorSdkRuntime).mockReturnValueOnce({
        version: () => '1.4.1', listModels, listCatalog, createLocalAgent,
        async login() { throw new Error('login is not used in route tests') },
      })

      let liveKey = initialKey
      const logs: string[] = []
      const logInfo = vi.fn((message: unknown) => { logs.push(String(message)) })
      const routes = new Map<string, Handler>()
      const adapter = Promise.withResolvers<HostAdapter>()
      apply(useHost({
        logger: {
          info: logInfo,
          error(message) { logs.push(String(message)) },
        },
        settings: { describe: () => [], mutate: async () => {} },
        inject(deps, callback) {
          if (!deps.includes('webServer')) return
          callback({
            webServer: {
              register(route: { path: string, handler: Handler }) {
                routes.set(route.path, route.handler)
                return () => { routes.delete(route.path) }
              },
            },
          })
        },
        onAdapter: adapter.resolve,
      }), pluginConfig({ get: () => liveKey }))
      const registered = await adapter.promise
      // 先载入模型，让清空凭据后的对话也能到达回环端点。
      await vi.waitFor(() => {
        expect(logInfo).toHaveBeenCalled()
        expect(listCatalog).toHaveBeenCalledWith(initialKey)
      })
      listCatalog.mockClear()
      liveKey = settings
      process.env.CURSOR_API_KEY = environment
      const port = await listenSaveRoute((req, res) => {
        const handle = routes.get(req.url ?? '')
        if (handle === undefined) {
          res.writeHead(404).end()
          return
        }
        void handle(req, res)
      })

      // 设置会镜像到保管库；每个入口都从同一份损坏数据开始。
      const vaultPath = cursorVaultPath()
      const damageVault = () => { writeFileSync(vaultPath, contents, 'utf8') }
      const expectVaultAfterRead = (entry: string): void => {
        const remaining = readFileSync(vaultPath, 'utf8')
        if (source === 'settings') {
          expect.soft(JSON.parse(remaining), entry).toEqual({ version: 1, apiKey: KEY })
        } else {
          expect.soft(remaining, entry).toBe(contents)
        }
      }
      const request = async (path: string, method: 'GET' | 'POST') => {
        damageVault()
        const response = await sendLoopback(port, { path, method })
        expectVaultAfterRead(path)
        return response
      }
      const status = await request(CURSOR_STATUS_PATH, 'GET')
      const statusDto: unknown = JSON.parse(status.body)
      const expectedStatus = apiKey === undefined
        ? { configured: false, status: '未配置' }
        : { configured: true, status: '已配置', source, mask, fingerprint: expect.stringMatching(/^key-[0-9a-f]{16}$/) }
      expect.soft({ status: status.status, body: statusDto }, '状态').toEqual({
        status: 200,
        body: { schemaVersion: 1, sdkVersion: '1.4.1', ...expectedStatus },
      })

      const probe = await request(CURSOR_PROBE_PATH, 'POST')
      const probeDto: unknown = JSON.parse(probe.body)
      expect.soft({ status: probe.status, body: probeDto }, '探测').toMatchObject({
        status: 200,
        body: apiKey === undefined ? { kind: 'missing-key' } : { kind: 'ok', modelCount: 1 },
      })

      const refresh = await request(CURSOR_MODELS_REFRESH_PATH, 'POST')
      const refreshDto: unknown = JSON.parse(refresh.body)
      expect.soft({ status: refresh.status, body: refreshDto }, '目录刷新').toMatchObject({
        status: 200,
        body: apiKey === undefined ? { kind: 'missing-key' } : { kind: 'ok', models: [{ id: 'default' }] },
      })

      damageVault()
      const chunks: unknown[] = []
      for await (const chunk of registered.stream({
        provider: 'cursor',
        model: 'default',
        messages: [createMessage({ role: 'user', content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } })],
      })) {
        chunks.push(chunk)
      }
      expectVaultAfterRead('Provider 对话')
      if (apiKey === undefined) {
        expect.soft(chunks, '未配置时的对话').toContainEqual(expect.objectContaining({
          type: 'finish',
          reason: { kind: 'error', failure: expect.objectContaining({
            code: 'AUTH', status: 401, message: expect.stringContaining('api key is not configured'),
          }) },
        }))
        expect(listModels).not.toHaveBeenCalled()
        expect(listCatalog).not.toHaveBeenCalled()
        expect(createLocalAgent).not.toHaveBeenCalled()
      } else {
        expect.soft(chunks, '对话回复').toContainEqual(expect.objectContaining({ type: 'text-delta', text: '离线答复' }))
        expect.soft(listModels).toHaveBeenCalledWith(apiKey)
        expect.soft(listCatalog).toHaveBeenCalledWith(apiKey)
        expect.soft(createLocalAgent).toHaveBeenCalledWith(expect.objectContaining({ apiKey }))
      }
      const visible = [status.body, probe.body, refresh.body, JSON.stringify(chunks), ...logs].join('\n')
      expect(visible).not.toContain(KEY)
      expect(visible).not.toContain(envKey)
      expect(visible).not.toContain(initialKey)
      expect(visible).not.toContain(VAULT_FIXTURE_DETAIL)
      expect(visible).not.toMatch(/TypeError|trim is not a function/)
    })
  })

  it.each(INVALID_VAULT_CASES)('保管库 apiKey 为$shape 时仍能保存新 Key，卡片状态只显示脱敏字段', async ({ contents }) => {
    let handler: Handler | undefined
    let written: unknown
    const logs: string[] = []
    const settings = { apiKey: KEY as string | undefined }
    const ctx = {
      logger: {
        info(message: unknown) {
          logs.push(String(message))
        },
      },
      settings: {
        describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
        mutate: async (_ns: string, ops: readonly { op?: string, value?: unknown }[]) => {
          const op = ops[0]
          written = op?.value
          settings.apiKey = op?.op === 'set' && typeof op.value === 'string' ? op.value : undefined
        },
      },
      inject(deps: readonly string[], callback: (inner: unknown) => void) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: {
            register(route: { handler: Handler }) {
              handler = route.handler
              return () => {}
            },
          },
        })
      },
    }
    apply(useHost(ctx), pluginConfig({ get: () => settings.apiKey }))
    await vi.waitFor(() => {
      expect(logs.join('\n')).toContain('credentials configured')
    })
    expect(logs.join('\n')).not.toContain(KEY)
    // schemastery 的 z<never> 在 exactOptionalPropertyTypes 下不接受带可选字段的对象模式。
    const described = redactSecrets(Config as z<never>, { apiKey: KEY })
    expect(JSON.stringify(described.value)).not.toContain(KEY)
    expect(described.secrets).toContainEqual({ path: ['apiKey'], set: true })
    if (handler === undefined) throw new Error('route was not registered')
    const route = handler
    const server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    try {
      const save = await sendLoopback(address.port, {
        method: 'POST',
        path: CURSOR_SAVE_PATH,
        origin: 'http://127.0.0.1:8080',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: KEY }),
      })
      expect(save.status).toBe(200)
      expect(save.body).toContain('"source":"settings"')
      expect(save.body).toContain('crsr…cdef')
      expect(save.body).toContain('key-a9f1c29f5c1c7604')
      expect(save.body).not.toContain(KEY)
      expect(written).toBe(KEY)
      expect(await readCursorVault()).toBe(KEY)

      const status = await sendLoopback(address.port, {
        method: 'GET',
        path: CURSOR_STATUS_PATH,
        origin: 'http://localhost:8080',
      })
      expect(status.status).toBe(200)
      expect(status.body).toContain('已配置')
      expect(status.body).not.toContain(KEY)

      const other = 'crsr_other_example_key_9999abcd'
      writeFileSync(cursorVaultPath(), contents, 'utf8')
      const updated = await sendLoopback(address.port, {
        method: 'POST',
        path: CURSOR_SAVE_PATH,
        origin: 'http://127.0.0.1:8080',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: other }),
      })
      expect(updated.status).toBe(200)
      expect(updated.body).toContain('"source":"settings"')
      expect(updated.body).toContain('crsr…abcd')
      expect(updated.body).not.toContain(other)
      expect(updated.body).not.toContain(KEY)
      expect(updated.body).not.toContain(VAULT_FIXTURE_DETAIL)
      expect(written).toBe(other)
      expect(await readCursorVault()).toBe(other)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
    }
  })

  it.each(['dsh-cursor-connect', 'plugin:dsh-cursor-connect', undefined])('清除只修改本插件的命名空间（%s）', async (namespace) => {
    const foreignNamespace = 'dsh-cursor-connect-extra'
    const foreignKey = 'crsr_example_foreign_key_9999abcd'
    const keys = new Map<string, string | undefined>([[foreignNamespace, foreignKey]])
    if (namespace !== undefined) {
      keys.set(namespace, KEY)
    }
    await writeCursorVault(KEY)
    let handler: Handler | undefined
    apply(useHost({
      logger: { info() {} },
      settings: {
        describe: () => [...keys].map(([ns, apiKey]) => ({ ns, value: { apiKey }, revision: 1 })),
        async mutate(ns, ops) {
          if (ops[0]?.op === 'unset') {
            keys.set(ns, undefined)
          }
        },
      },
      inject(deps, callback) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: {
            register(route: { path: string, handler: Handler }) {
              if (route.path === CURSOR_SAVE_PATH) {
                handler = route.handler
              }
              return () => {}
            },
          },
        })
      },
    }), pluginConfig({ get: () => namespace === undefined ? undefined : keys.get(namespace) }))
    if (handler === undefined) throw new Error('route was not registered')
    const route = handler
    const server = createServer((req, res) => { void route(req, res) })
    onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()) }))
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')

    const result = await sendLoopback(address.port, {
      method: 'POST',
      path: CURSOR_SAVE_PATH,
      origin: 'http://127.0.0.1:8080',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: '' }),
    })
    expect(keys.get(foreignNamespace)).toBe(foreignKey)
    if (namespace === undefined) {
      expect(result.status).toBe(500)
      expect(await readCursorVault()).toBe(KEY)
    } else {
      expect(result.status).toBe(200)
      expect(result.body).toContain('"configured":false')
      expect(keys.get(namespace)).toBeUndefined()
      expect(await readCursorVault()).toBeUndefined()
    }
  })

  it('保管库写失败时启动记日志，响应里不带 Key', async () => {
    const home = join(tmpdir(), `cursor-vault-block-${Date.now()}`)
    mkdirSync(home)
    const blocker = join(home, 'not-a-directory')
    writeFileSync(blocker, 'x')
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = blocker
    const logs: string[] = []
    try {
      apply(useHost({
        logger: {
          info(message: unknown) { logs.push(String(message)) },
          error(message: unknown) { logs.push(String(message)) },
        },
        settings: {
          describe: () => [],
          mutate: async () => {},
        },
        inject() {},
      }), pluginConfig({ get: () => KEY }))
      await vi.waitFor(() => {
        expect(logs.join('\n')).toContain('startup status failed')
      })
      expect(logs.join('\n')).not.toContain(KEY)
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('启动时读状态失败会记到日志，不留下未处理拒绝', async () => {
    const logs: string[] = []
    const ctx = {
      logger: {
        info(message: unknown) { logs.push(String(message)) },
        error(message: unknown) { logs.push(String(message)) },
      },
      settings: {
        describe: () => [],
        mutate: async () => {},
      },
      inject() {},
    }
    apply(useHost(ctx), pluginConfig({
      get: () => {
        throw new Error(`disk ${KEY}`)
      },
    }))
    await vi.waitFor(() => {
      expect(logs.join('\n')).toContain('startup status failed')
    })
    expect(logs.join('\n')).not.toContain(KEY)
  })

  it('停用后再启用，不会因为旧路由还在而注册失败', () => {
    const registered = new Set<string>()
    let release: (() => void) | undefined
    const ctx = {
      logger: { info() {} },
      settings: {
        describe: () => [],
        mutate: async () => {},
      },
      inject(deps: readonly string[], callback: (inner: unknown) => (() => void) | void) {
        if (!deps.includes('webServer')) return
        const dispose = callback({
          webServer: {
            register(route: { path: string }) {
              if (registered.has(route.path)) throw new Error(`duplicate ${route.path}`)
              registered.add(route.path)
              return () => { registered.delete(route.path) }
            },
          },
        })
        if (typeof dispose === 'function') release = dispose
      },
    }
    apply(useHost(ctx), pluginConfig({ get: () => undefined }))
    release?.()
    expect(() => apply(useHost(ctx), pluginConfig({ get: () => undefined }))).not.toThrow()
  })

  it.each(['原实例', '重新激活', '源码热重载'])('%s：清除仍能完成，旧配置不会恢复委派工具', async (activation) => {
    await writeCursorVault(KEY)
    let selectedKey: string | undefined = KEY
    let previousConfigDetached = false
    const unsetting = Promise.withResolvers<void>()
    const completeUnset = Promise.withResolvers<void>()
    const routes = new Map<string, Handler>()
    const tools = new Set<string>()
    const host: HostDouble = {
      root: new Context(),
      logger: { info() {} },
      settings: {
        describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
        async mutate() {
          if (activation === '原实例') {
            selectedKey = undefined
          }
          unsetting.resolve()
          await completeUnset.promise
          selectedKey = undefined
        },
      },
      inject(deps, callback) {
        if (deps.includes('tools')) {
          callback({
            tools: {
              register(definition: { name: string }) {
                tools.add(definition.name)
                return () => {}
              },
            },
          })
        } else if (deps.includes('webServer')) {
          callback({
            webServer: {
              register(route: { path: string, handler: Handler }) {
                routes.set(route.path, route.handler)
                return () => {}
              },
            },
          })
        }
      },
    }
    const configWithKey = (get: () => string | undefined): Config => ({
      ...pluginConfig({ get }),
      delegation: live({ enabled: true, permissionMode: 'edit', sessionContinuity: 'off' }),
    })
    apply(useHost(host), configWithKey(() => previousConfigDetached ? KEY : selectedKey))
    const route = routes.get(CURSOR_SAVE_PATH)
    expect(tools.size).toBe(0)
    if (route === undefined) throw new Error('save route missing')
    const server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const clearing = sendLoopback(address.port, {
      method: 'POST',
      path: CURSOR_SAVE_PATH,
      origin: 'http://127.0.0.1:8080',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: '' }),
    })
    try {
      await unsetting.promise
      if (activation !== '原实例') {
        await Promise.all(unloaders.splice(0).map(unload => Promise.resolve(unload())))
        // 已卸载实例的设置引用仍停留在卸载时的值。
        previousConfigDetached = true
        const config = configWithKey(() => selectedKey)
        if (activation === '源码热重载') {
          vi.resetModules()
          const reloaded = await import('../src/index.ts')
          reloaded.apply(useHost(host), config)
        } else {
          apply(useHost(host), config)
        }
        expect(tools.size).toBe(0)
      }
      expect(tools.size).toBe(0)
      expect(await readCursorVault()).toBe(KEY)
    } finally {
      completeUnset.resolve()
      await clearing
      await new Promise<void>(resolve => { server.close(() => resolve()) })
    }
    expect(await clearing).toMatchObject({ status: 200, body: expect.stringContaining('"configured":false') })
    expect(await readCursorVault()).toBeUndefined()
  })

  it('已接收的清除排在旧写入之后，卸载不打断清除或调换新写入的顺序', async () => {
    const root = new Context()
    const firstStarted = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const receivedClear = Promise.withResolvers<void>()
    const receivedReplacement = Promise.withResolvers<void>()
    let liveKey: string | undefined = KEY
    let isOldActive = true
    const writes: (string | undefined)[] = []
    const replacement = 'crsr_example_after_reload_key_1234'
    await writeCursorVault(KEY)
    const settings: HostDouble['settings'] = {
      describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
      async mutate(_ns, ops) {
        const key = ops[0]?.op === 'set' && typeof ops[0].value === 'string' ? ops[0].value : undefined
        if (key === KEY) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        writes.push(key)
        liveKey = key
      },
    }
    const original = mountSaveRoute(root, settings, () => liveKey, () => isOldActive)
    let handle = original.handle
    const port = await listenSaveRoute((req, res) => {
      void handle(req, res)
      const step = req.headers['x-test-step']
      // 等请求体读完及路由入队，不用真实时间等待。
      if (step === 'clear') {
        req.on('end', () => { setImmediate(receivedClear.resolve) })
      }
      if (step === 'replace') {
        req.on('end', () => { setImmediate(receivedReplacement.resolve) })
      }
    })
    const save = (apiKey: string, step: string) => sendLoopback(port, {
      method: 'POST', path: CURSOR_SAVE_PATH,
      headers: { 'content-type': 'application/json', 'x-test-step': step },
      body: JSON.stringify({ apiKey }),
    })
    const first = save(KEY, 'first')
    const requests = [first]
    try {
      await firstStarted.promise
      requests.push(save('', 'clear'))
      await receivedClear.promise
      await original.dispose()
      isOldActive = false
      handle = mountSaveRoute(root, settings, () => liveKey).handle
      requests.push(save(replacement, 'replace'))
      await receivedReplacement.promise
      expect(writes).toEqual([])
    } finally {
      releaseFirst.resolve()
      await Promise.all(requests)
    }
    expect((await Promise.all(requests)).map(result => result.status)).toEqual([200, 200, 200])
    expect(writes).toEqual([KEY, undefined, replacement])
    expect(await readCursorVault()).toBe(replacement)
  })

  it('清除完成后，旧实例才收完正文的保存请求不能恢复 Key', async () => {
    const root = new Context()
    let liveKey: string | undefined = KEY
    const settings: HostDouble['settings'] = {
      describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
      async mutate(_ns, ops) {
        liveKey = ops[0]?.op === 'set' && typeof ops[0].value === 'string' ? ops[0].value : undefined
      },
    }
    await writeCursorVault(KEY)
    const original = mountSaveRoute(root, settings, () => liveKey)
    let handle = original.handle
    const received = Promise.withResolvers<void>()
    const port = await listenSaveRoute((req, res) => {
      void handle(req, res)
      if (req.headers['x-test-step'] === 'old') {
        received.resolve()
      }
    })
    const late = Promise.withResolvers<number>()
    const req = httpRequest({
      hostname: '127.0.0.1', port, method: 'POST', path: CURSOR_SAVE_PATH,
      headers: { 'content-type': 'application/json', 'x-test-step': 'old' },
    }, (res) => {
      res.on('end', () => { late.resolve(res.statusCode ?? 0) })
      res.resume()
    })
    req.on('error', late.reject)
    req.flushHeaders()
    try {
      await received.promise
      await original.dispose()
      handle = mountSaveRoute(root, settings, () => liveKey).handle
      const clear = await sendLoopback(port, {
        method: 'POST', path: CURSOR_SAVE_PATH,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: '' }),
      })
      expect(clear.status).toBe(200)
      req.end(JSON.stringify({ apiKey: KEY }))
      expect(await late.promise).toBe(500)
      expect(liveKey).toBeUndefined()
      expect(await readCursorVault()).toBeUndefined()
    } finally {
      req.destroy()
      await late.promise.catch(() => undefined)
    }
  })

  it('设置里的 Key 变了，下一次状态就把保管库对齐；清空设置仍回退到保管库', async () => {
    const other = 'crsr_other_example_key_9999abcd'
    await writeCursorVault(KEY)
    const settings = { apiKey: undefined as string | undefined }
    let handler: Handler | undefined
    const ctx = {
      logger: { info() {} },
      settings: {
        describe: () => [{ ns: 'dsh-cursor-connect', value: {}, revision: 1 }],
        mutate: async () => {},
      },
      inject(deps: readonly string[], callback: (inner: unknown) => void) {
        if (!deps.includes('webServer')) return
        callback({
          webServer: {
            register(route: { handler: Handler }) {
              handler = route.handler
              return () => {}
            },
          },
        })
      },
    }
    apply(useHost(ctx), pluginConfig({ get: () => settings.apiKey }))
    if (handler === undefined) throw new Error('route was not registered')
    const route = handler
    const server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    try {
      const before = await sendLoopback(address.port, {
        method: 'GET',
        path: CURSOR_STATUS_PATH,
        origin: 'http://127.0.0.1:8080',
      })
      expect(before.body).toContain('"source":"vault"')
      expect(await readCursorVault()).toBe(KEY)

      settings.apiKey = other
      const next = await sendLoopback(address.port, {
        method: 'GET',
        path: CURSOR_STATUS_PATH,
        origin: 'http://127.0.0.1:8080',
      })
      expect(next.body).toContain('"source":"settings"')
      expect(next.body).toContain('crsr…abcd')
      expect(next.body).not.toContain(other)
      expect(await readCursorVault()).toBe(other)

      settings.apiKey = undefined
      const cleared = await sendLoopback(address.port, {
        method: 'GET',
        path: CURSOR_STATUS_PATH,
        origin: 'http://127.0.0.1:8080',
      })
      expect(cleared.body).toContain('"source":"vault"')
      expect(cleared.body).not.toContain(other)
      expect(await readCursorVault()).toBe(other)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
    }
  })
})

