/**
 * 委派的宿主设置和可选服务。宿主缺少工具或命令服务时，provider 照常加载。
 */
import type { Context } from '@deepseek-ai/cordis'
import { hostRoot } from './cordis-root.ts'
import { createCursorDelegationProcessState } from './delegation.ts'
import type { CursorDelegation, CursorDelegationProcessState, CursorDelegationSettings } from './delegation.ts'
import { isCursorDelegationPermission } from './status-paths.ts'

type DelegationSurface = 'tools' | 'commands'
const PROCESS_STATE_SERVICE = 'dsh-cursor-connect:delegation-process-state'

declare module '@deepseek-ai/cordis' {
  interface Context {
    [PROCESS_STATE_SERVICE]: CursorDelegationProcessState
  }
}

/** 用宿主根上下文持有状态，插件 fiber 卸载和源码热重载均不会丢弃它。 */
export function delegationProcessStateOf(ctx: Context): CursorDelegationProcessState | undefined {
  const root = hostRoot(ctx)
  if (root === undefined || typeof root.get !== 'function' || typeof root.provide !== 'function') return undefined
  const existing = root.get(PROCESS_STATE_SERVICE)
  if (existing !== undefined) return existing
  const created = createCursorDelegationProcessState()
  root.provide(PROCESS_STATE_SERVICE, created)
  return created
}

function readSetting(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      // 无法读取实时设置时回到保守默认值，不采信上一次的授权。
      return undefined
    }
  }
  return value
}

/** 旧配置缺少新字段时保持关闭、只读，续接默认为 auto。 */
export function delegationSettingsOf(input: {
  delegation?: unknown
  delegationDefaultDir?: unknown
  delegationAllowedDirs?: unknown
}): CursorDelegationSettings {
  const raw = readSetting(input.delegation)
  const record = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const mode = record['permissionMode']
  const workingDir = readSetting(input.delegationDefaultDir)
  const allowedDirs = readSetting(input.delegationAllowedDirs)
  return {
    enabled: record['enabled'] === true,
    permissionMode: isCursorDelegationPermission(mode) ? mode : 'read-only',
    sessionContinuity: record['sessionContinuity'] === 'off' ? 'off' : 'auto',
    workingDir: typeof workingDir === 'string' ? workingDir.trim() : '',
    allowedDirs: Array.isArray(allowedDirs)
      ? allowedDirs.flatMap(value => typeof value === 'string' && value.trim() !== '' ? [value.trim()] : [])
      : [],
  }
}

/** /cd 改的是工作目录投影；只有尚未记录投影时才使用创建会话的目录。 */
export function projectedWorkingDirectory(ctx: Context, session: unknown): string | null | undefined {
  const service: unknown = ctx.get('sessionProjections')
  if (typeof service !== 'object' || service === null) return undefined
  let state: unknown
  if ('snapshot' in service && typeof service.snapshot === 'function') {
    const snapshot: unknown = service.snapshot(session, ['workingDirectory'])
    if (typeof snapshot === 'object' && snapshot !== null && 'values' in snapshot
      && typeof snapshot.values === 'object' && snapshot.values !== null && 'workingDirectory' in snapshot.values) {
      state = snapshot.values.workingDirectory
    }
  } else if ('stateOf' in service && typeof service.stateOf === 'function') {
    state = service.stateOf(session, 'workingDirectory')
  }
  if (state === undefined) return undefined
  return typeof state === 'string' ? state.trim() || null : null
}

/** 独立挂载两种入口；同一运行器跨设置变更保留频率限制和进度。 */
export function mountCursorDelegation(
  ctx: Context,
  bridge: CursorDelegation,
  readSettings: () => CursorDelegationSettings,
): void {
  const refreshSurfaces = new Set<(enabled: boolean) => void>()
  const refresh = (): void => {
    const settings = readSettings()
    bridge.settingsChanged(settings)
    for (const update of refreshSurfaces) {
      update(settings.enabled)
    }
  }
  // loader 属于宿主插件，没有加为当前包的类型依赖。Cordis 会随当前 fiber 清理监听。
  const onLoaderUpdate = ctx.on as (event: 'loader/volatile-update', listener: () => void) => () => boolean
  const unlisten = onLoaderUpdate?.call(ctx, 'loader/volatile-update', refresh)
  ctx.effect(() => () => {
    unlisten?.()
    return bridge.dispose()
  }, 'dsh-cursor-connect: delegation')

  for (const surface of ['tools', 'commands'] satisfies DelegationSurface[]) {
    ctx.inject([surface], (scope) => {
      const service = (scope as Context & Partial<Record<DelegationSurface, unknown>>)[surface]
      if (typeof service !== 'object' || service === null || !('register' in service)
        || typeof service.register !== 'function') return
      const register = service.register
      let dispose: (() => void) | undefined
      const update = (enabled: boolean): void => {
        if (!enabled) {
          dispose?.()
          dispose = undefined
          return
        }
        if (dispose !== undefined) return
        try {
          const cleanup: unknown = register.call(service, surface === 'tools' ? bridge.tool : bridge.command)
          if (typeof cleanup === 'function') {
            dispose = () => { cleanup() }
          }
        } catch {
          ctx.logger.error?.(`dsh-cursor-connect: delegation ${surface} registration failed`)
        }
      }
      refreshSurfaces.add(update)
      update(readSettings().enabled)
      return () => {
        refreshSurfaces.delete(update)
        update(false)
      }
    })
  }
}
