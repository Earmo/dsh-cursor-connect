/**
 * dsh-cursor-connect：把 Cursor 接入 DeepSeek Harness 的 Cordis 插件。
 *
 * 当前认证方式的凭据用于 provider `cursor`。
 * Provider 对话走回环 shim 和本地 agent；CLI 委派已停用。
 *
 * @module dsh-cursor-connect
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { createCursorAdapter, llmHostOf, registerCursorProvider } from './adapter.ts'
import type { CursorProviderRegistration } from './adapter.ts'
import { CursorAuth } from './auth.ts'
import { CursorAuthStore, profileDirectoryOf } from './auth-store.ts'
import { browserAdmission } from './auth-web.ts'
import { CursorCatalog } from './catalog.ts'
import { classifyCursorChatFailure, isCursorCredentialRejected } from './chat-error.ts'
import { cursorCredentialWritesOf } from './credential-writes.ts'
import { draftModelConflicts, keepUnseenModelSettings, normalizeModelSettings, settingsFromDraft } from './model-derive.ts'
import {
  clearCursorVault,
  cursorStatusOf,
  openCursorCredential,
  readCursorSettingsValue,
  readCursorVault,
  trimmedCursorKey,
  writeCursorVault,
} from './credentials.ts'
import type { OpenedCursorCredential } from './credentials.ts'
import { classifyProbeFailure, missingKeyProbe, probeCursorKey } from './probe.ts'
import { createCursorSdkRuntime } from './sdk-runtime.ts'
import { createCursorShim } from './shim.ts'
import { CURSOR_DELEGATION_PERMISSIONS, CURSOR_SETTINGS_NAMESPACES } from './status-paths.ts'
import type { CursorAuthMode, CursorModelDraft, CursorModelsDto, CursorProbeDto, CursorStatusDto } from './status-paths.ts'
import { CURSOR_CONNECT_VERSION } from './version.ts'
import { registerCursorWebRoutes } from './web-status.ts'
import type { CursorWebServer } from './web-status.ts'

export { CURSOR_CONNECT_VERSION }

export const name = 'dsh-cursor-connect'

/** 模型注册和设置服务就绪之后才激活。浏览器路由在 webServer 出现后再挂。 */
export const inject = ['llm', 'settings']

export const Config = z.object({
  apiKey: z.string().role('secret').volatile().description('Cursor API Key。留空则使用环境变量 CURSOR_API_KEY，再否则使用本地保管库。'),
  modelSelectionSaved: z.boolean().default(false).volatile().hidden().description('用户是否保存过要出现在选择器里的模型。'),
  enabledModelIds: z.array(z.string()).default([]).volatile().hidden().description('要出现在选择器里的模型 id。'),
  contextByModel: z.string().default('{}').volatile().hidden().description('每个模型选用的上下文档位，JSON 对象，值是目录声明的原文。'),
  thinkingByModel: z.string().default('{}').volatile().hidden().description('每个模型选用的思考档位，JSON 对象，值是目录声明的原文。'),
  paramsByModel: z.string().default('{}').volatile().hidden().description('每个模型的其他声明参数，JSON 对象，例如 fast。'),
  maxModeModelIds: z.array(z.string()).default([]).volatile().hidden().description('打开 Max 模式的模型 id。默认都不打开。'),
  imageModelIds: z.array(z.string()).default([]).volatile().hidden().description('允许图片输入的模型 id。'),
  imageSelectionSaved: z.boolean().default(false).volatile().hidden().description('用户是否保存过图片勾选。'),
  // 保留旧配置以兼容升级和回退；委派已停用，这些字段不参与运行时装配。
  delegation: z.object({
    enabled: z.boolean().default(false),
    permissionMode: z.union(CURSOR_DELEGATION_PERMISSIONS.map(mode => z.const(mode))).default('read-only'),
    sessionContinuity: z.union([z.const('auto'), z.const('off')]).default('auto'),
  }).default({}).volatile().hidden().description('已停用的 Cursor CLI 委派设置，仅保留兼容旧配置。'),
  delegationDefaultDir: z.string().default('').volatile().hidden().description('已停用的委派默认目录，仅保留兼容旧配置。'),
  delegationAllowedDirs: z.array(z.string()).default([]).volatile().hidden().description('已停用的委派目录白名单，仅保留兼容旧配置。'),
})

export type Config = Schemastery.TypeT<typeof Config>

interface WebHost {
  webServer: CursorWebServer
}

export function apply(ctx: Context, config: Config): void {
  const runtime = createCursorSdkRuntime()
  let disposed = false
  // 已卸载的设置引用可能保留旧值，迟到的状态请求不能将其写回保管库。
  const settingsKey = (): string | undefined => disposed ? undefined : readCursorSettingsValue(config.apiKey)
  let observedApiKey = trimmedCursorKey(process.env.CURSOR_API_KEY)
  let observedVaultKey: string | undefined
  try {
    observedApiKey = settingsKey() ?? observedApiKey
  } catch {
    // 启动状态读取会记录受控错误；初始化观察值不能让 apply 同步抛出凭据错误。
  }
  const credentialWrites = cursorCredentialWritesOf(ctx)
  const profileDirectory = ctx.get === undefined ? undefined : profileDirectoryOf(ctx.get('profileContext'))
  const auth = new CursorAuth({
    runtime,
    ...profileDirectory === undefined ? {} : { store: new CursorAuthStore(profileDirectory) },
    changed() {
      catalog.clear()
      shim.invalidateIdentity?.()
      registration?.notify()
      if (registration !== undefined && !auth.busy) {
        void publishCurrentCatalog().catch(logCatalogFailure)
      }
    },
  })

  // 记录真实保管库值；上次使用的 Key 可能尚未镜像，不能作为清空设置后的回退值。
  const observeVault = async (signal?: AbortSignal): Promise<void> => {
    observedVaultKey = await readCursorVault(process.env, signal)
    settingsIdentityChanged()
  }

  // 镜像和保存路由串行，避免先前的镜像写入在清除后重新创建旧 Key。
  const syncVault = (signal?: AbortSignal): Promise<void> => credentialWrites.mirror(async () => {
    if (signal?.aborted) return
    await observeVault(signal)
    const current = settingsKey()
    if (current === undefined || observedVaultKey === current) return
    if (signal?.aborted) return
    try {
      await writeCursorVault(current)
    } finally {
      // 写入可能在设置已清空后才完成；即使原调用已取消，也要确认实际写入结果。
      await observeVault()
    }
  })

  const opened = async (signal?: AbortSignal): Promise<OpenedCursorCredential & { generation: number, mode: CursorAuthMode | null }> => {
    signal?.throwIfAborted()
    const { apiKey, status: { generation, mode, busy } } = await auth.read()
    signal?.throwIfAborted()
    const sdkVersion = runtime.version()
    const empty = { generation, mode, status: cursorStatusOf(undefined, sdkVersion) }
    if (disposed || busy) return empty
    if (mode !== 'api-key') {
      if (apiKey === undefined) return empty
      // 旧状态协议只显示是否已配置，登录账号信息由受认证的专用接口提供。
      const status: CursorStatusDto = { schemaVersion: 1, configured: true, status: '已配置', sdkVersion }
      return { generation, mode, status, apiKey }
    }
    await syncVault(signal)
    signal?.throwIfAborted()
    const currentSettingsKey = settingsKey()
    const legacy = await openCursorCredential({ settingsKey: currentSettingsKey, sdkVersion }, signal)
    if (!await isCurrent(generation)) return empty
    return { ...legacy, generation, mode }
  }

  const currentStatus = async (): Promise<CursorStatusDto> => ({
    ...(await opened()).status,
    ...profileDirectory === undefined ? {} : { browserLoginAvailable: true },
  })

  const probe = async (allowBrowser = true): Promise<CursorProbeDto> => {
    const credential = await opened()
    const { apiKey, generation, mode, status } = credential
    if (apiKey === undefined || (!allowBrowser && mode !== 'api-key')) return missingKeyProbe(status.sdkVersion)
    if (mode === 'browser-login') auth.reportConnection(generation, 'checking')
    let rejected = false
    const result = await probeCursorKey(apiKey, runtime, error => { rejected = isCursorCredentialRejected(error) })
    if (!await isCurrent(generation)) return missingKeyProbe(status.sdkVersion)
    if (mode === 'browser-login') {
      auth.reportConnection(generation, rejected ? 'rejected' : result.kind === 'ok' ? 'ready'
        : result.kind === 'permission' || result.kind === 'network' ? result.kind : 'unavailable')
    }
    return result
  }

  function settingsNamespace(settings: Context['settings']): string {
    const rows = settings.describe({ redactSecrets: true })
    const namespace = CURSOR_SETTINGS_NAMESPACES.find(ns => rows.some(row => row.ns === ns))
    if (namespace === undefined) throw new Error('settings unavailable')
    return namespace
  }

  const catalog = new CursorCatalog()
  catalog.useLiveSettings(() => normalizeModelSettings(config))
  const shim = createCursorShim({
    resolveApiKey: async signal => (await opened(signal)).apiKey,
    browserAuthentication: () => auth.snapshot().status.mode === 'browser-login',
    onCredentialRejected(apiKey) {
      const current = auth.snapshot()
      if (current.apiKey === apiKey) auth.reportConnection(current.status.generation, 'rejected')
    },
    runtime,
    contextTokens: modelId => catalog.contextTokens(modelId),
    modelSelection: (modelId, request) => catalog.selectionFor(modelId, request.reasoningEffort),
    supportsImages: modelId => catalog.supportsImages(modelId),
    onRebuild: reason => ctx.logger.info(`cursor continuation rebuild: ${reason}`),
  })
  // settingsScope 直接提交 volatile 配置，不经过本插件的保存路由。
  const settingsIdentityChanged = (): void => {
    if (disposed) return
    // 比较实际优先级；清空设置时单独使用已确认的保管库值。
    const effective = settingsKey() ?? trimmedCursorKey(process.env.CURSOR_API_KEY) ?? observedVaultKey
    if (effective === observedApiKey) return
    observedApiKey = effective
    if (auth.snapshot().status.mode === 'api-key') shim.invalidateIdentity?.()
  }
  // loader 由宿主提供，避免为监听引入运行时依赖。
  const onLoaderUpdate = ctx.on as (event: 'loader/volatile-update', listener: () => void) => () => boolean
  const unlisten = onLoaderUpdate?.call(ctx, 'loader/volatile-update', settingsIdentityChanged)
  ctx.effect(() => () => { unlisten?.() })

  const chatAdapter = createCursorAdapter({
    shim,
    models: () => catalog.current(),
    prepareSelection: modelId => catalog.prepareSelection(modelId),
    resolveAttachments: () => attachmentStoreFrom(ctx.get('attachments')),
  })
  let registration: CursorProviderRegistration | undefined

  const logCatalogFailure = (error: unknown): void => {
    const kind = classifyCursorChatFailure(error).kind
    ctx.logger.error?.(`dsh-cursor-connect: model catalog refresh failed (${kind})`)
  }

  async function isCurrent(generation: number): Promise<boolean> {
    await auth.read()
    return !disposed && auth.matches(generation)
  }

  async function publishCatalog(apiKey: string, generation: number, signal?: AbortSignal): Promise<boolean> {
    const current = async (): Promise<boolean> => await isCurrent(generation) && signal?.aborted !== true
    if (!await current()) return false
    auth.reportConnection(generation, 'checking')
    try {
      await catalog.refresh(apiKey, runtime, current)
    } catch (error) {
      if (!await current()) return false
      const kind = classifyProbeFailure(error)
      auth.reportConnection(generation, isCursorCredentialRejected(error) ? 'rejected'
        : kind === 'permission' || kind === 'network' ? kind : 'unavailable')
      throw error
    }
    if (!await current()) return false
    auth.reportConnection(generation, 'ready')
    registration?.notify()
    return true
  }

  async function publishCurrentCatalog(): Promise<void> {
    const current = await opened()
    if (current.apiKey !== undefined) await publishCatalog(current.apiKey, current.generation)
  }

  async function writeModelSettings(next: ReturnType<typeof settingsFromDraft>): Promise<void> {
    const settings = ctx.settings
    await settings.mutate(settingsNamespace(settings), [
      { op: 'set', path: ['modelSelectionSaved'], value: true },
      { op: 'set', path: ['enabledModelIds'], value: [...next.enabledModelIds] },
      { op: 'set', path: ['contextByModel'], value: JSON.stringify({ ...next.contextByModel }) },
      { op: 'set', path: ['thinkingByModel'], value: JSON.stringify({ ...next.thinkingByModel }) },
      { op: 'set', path: ['paramsByModel'], value: JSON.stringify(copyParamMap(next.paramsByModel)) },
      { op: 'set', path: ['maxModeModelIds'], value: [...next.maxModeModelIds] },
      { op: 'set', path: ['imageModelIds'], value: [...next.imageModelIds] },
      { op: 'set', path: ['imageSelectionSaved'], value: true },
    ])
    // 选择器走 useLiveSettings 读 config。这里的快照只留给没装实时读取的调用方。
    catalog.setSettings(next)
  }

  const readModels = async (allowBrowser = true): Promise<CursorModelsDto> => {
    const { apiKey, mode } = await opened()
    if (apiKey === undefined || (!allowBrowser && mode !== 'api-key')) return catalog.toDto('missing-key')
    return catalog.toDto('ok')
  }

  const refreshModels = async (allowBrowser = true): Promise<CursorModelsDto> => {
    const { apiKey, generation, mode } = await opened()
    if (apiKey === undefined || (!allowBrowser && mode !== 'api-key')) return catalog.toDto('missing-key')
    try {
      return catalog.toDto(await publishCatalog(apiKey, generation) ? 'ok' : 'refresh-failed')
    } catch (error) {
      logCatalogFailure(error)
      return catalog.toDto('refresh-failed')
    }
  }

  const saveModels = async (draft: CursorModelDraft, allowBrowser = true): Promise<CursorModelsDto | undefined> => {
    const { status } = await auth.read()
    if (status.busy || (!allowBrowser && status.mode !== 'api-key')) return undefined
    if (catalog.listedCount() === 0) return catalog.toDto('refresh-failed')
    const { models } = catalog.toDto('ok')
    const visible = new Set(models.map(model => model.id))
    const saved = catalog.currentSettings()
    const next = settingsFromDraft(keepUnseenModelSettings(draft, saved, visible))
    if (draftModelConflicts(models, next).size > 0) return undefined
    await writeModelSettings(next)
    if (!disposed) registration?.notify()
    return catalog.toDto('ok')
  }

  // 监听成功后再登记。卸载时关掉 shim，并放开已经拿到的登记句柄。
  ctx.effect(() => () => {
    disposed = true
    auth.close()
    registration?.dispose()
    return shim.close().catch(() => {
      // 卸载时端口可能已经关掉。失败不再升级成宿主错误。
    })
  })

  void shim.ready.then(async () => {
    if (disposed) return
    registration = registerCursorProvider(llmHostOf(ctx), chatAdapter, async (request, signal) => {
      const stopped = (): boolean => disposed || signal?.aborted === true
      if (stopped()) return []
      const current = await opened(signal)
      const override = current.mode === 'api-key' && auth.matches(current.generation) ? trimmedCursorKey(request.apiKey) : undefined
      const key = override ?? current.apiKey
      if (key === undefined || stopped()) return []
      let discovered = catalog
      try {
        if (override !== undefined && override !== current.apiKey) {
          // 候选 Key 的发现结果只返回给本次调用者，不能覆盖实际对话使用的目录。
          discovered = new CursorCatalog()
          discovered.useLiveSettings(() => catalog.currentSettings())
          await discovered.refresh(override, runtime)
          if (!await isCurrent(current.generation)) return []
        } else if (!await publishCatalog(key, current.generation, signal)) return []
      } catch (error) {
        throw new Error(classifyCursorChatFailure(error).message)
      }
      if (stopped()) return []
      return discovered.current().map(model => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextTokens,
      }))
    })
    if (disposed) {
      registration.dispose()
      return
    }
    await publishCurrentCatalog().catch(logCatalogFailure)
  }).catch((error: unknown) => {
    const name = error instanceof Error ? error.name : 'Error'
    ctx.logger.error?.(`dsh-cursor-connect: provider registration failed (${name})`)
  })

  // DSH 0.3 的 connection.admit 经 Cordis 代理读取子服务 connection.authentication；
  // 0.4 把关联键改成 connection:authentication，旧点号写法仍会被规范过去。
  // 两套键都按需注入，旧宿主缺少对应子服务时继续直接读取 ctx.get('connection')。
  let connectionCtx: Context = ctx
  if (profileDirectory !== undefined) {
    let connectionBound = false
    const bindConnection = (scoped: Context): (() => void) | void => {
      if (typeof scoped.get !== 'function' || connectionBound) return
      connectionBound = true
      connectionCtx = scoped
      return () => {
        if (connectionCtx === scoped) {
          connectionBound = false
          connectionCtx = ctx
        }
      }
    }
    ctx.inject(['connection', 'connection:authentication'], bindConnection)
    ctx.inject(['connection', 'connection.authentication'], bindConnection)
  }

  ctx.inject(['webServer'], (webCtx) => {
    const host = webCtx as unknown as WebHost
    return registerCursorWebRoutes(host.webServer, {
      ...profileDirectory === undefined ? {} : { auth: { auth, admit: req => browserAdmission(connectionCtx.get('connection'), req) } },
      async savedKey() {
        if (disposed || (await auth.read()).status.busy) return undefined
        const fromSettings = settingsKey()
        return fromSettings ?? await readCursorVault()
      },
      status: currentStatus,
      probe,
      models: readModels,
      refreshModels,
      saveModels,
      save: async (apiKey) => {
        if (disposed) throw new Error('settings unavailable')
        const trimmed = trimmedCursorKey(apiKey)
        // 已接收的写入可以在卸载后继续，排队前取得宿主服务和本插件命名空间。
        const settings = ctx.settings
        const namespace = settingsNamespace(settings)
        await credentialWrites.change(async () => {
          const before = disposed ? undefined : (await openCursorCredential({
            settingsKey: settingsKey(), sdkVersion: runtime.version(),
          })).apiKey
          const after = trimmed ?? trimmedCursorKey(process.env.CURSOR_API_KEY)
          const changesIdentity = before !== after
          // 同值重存不取消对话；真实变更在写入前后均隔离旧调用。
          if (changesIdentity && !disposed && auth.snapshot().status.mode === 'api-key') shim.invalidateIdentity?.()
          try {
            if (trimmed === undefined) {
              await settings.mutate(namespace, [{ op: 'unset', path: ['apiKey'] }])
              await clearCursorVault()
            } else {
              await settings.mutate(namespace, [{ op: 'set', path: ['apiKey'], value: trimmed }])
              await writeCursorVault(trimmed)
            }
          } finally {
            // 包含部分写入失败；等待期间新建的调用也不能跨越这次凭据变更。
            if (changesIdentity && !disposed && auth.snapshot().status.mode === 'api-key') shim.invalidateIdentity?.()
            if (!disposed) await observeVault()
          }
        })
        const { status } = await auth.read()
        if (!disposed && status.mode === 'api-key' && !status.busy) {
          if (trimmed === undefined) {
            catalog.clear()
            registration?.notify()
          } else {
            await publishCatalog(trimmed, status.generation).catch(logCatalogFailure)
          }
        }
        return currentStatus()
      },
    })
  })

  auth.watchProfile()
  void currentStatus().then((status) => {
    const suffix = status.configured ? 'credentials configured' : 'credentials not configured'
    ctx.logger.info(`dsh-cursor-connect ${CURSOR_CONNECT_VERSION}: loaded, ${suffix}`)
  }).catch((error: unknown) => {
    const name = error instanceof Error ? error.name : 'Error'
    ctx.logger.error?.(`dsh-cursor-connect: startup status failed (${name})`)
  })
}

/**
 * 宿主附件服务只在读图方法真能调用时才交给适配器。
 * 仅有同名属性、但不是函数的值按未接入处理。
 */
export function attachmentStoreFrom(value: unknown): AttachmentStore | undefined {
  if (typeof value !== 'object' || value === null || !('readImageRequest' in value)) return undefined
  if (typeof value.readImageRequest !== 'function') return undefined
  return value as AttachmentStore
}

function copyParamMap(
  value: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  const copy: Record<string, Record<string, string>> = {}
  for (const [modelId, params] of Object.entries(value)) {
    copy[modelId] = { ...params }
  }
  return copy
}
