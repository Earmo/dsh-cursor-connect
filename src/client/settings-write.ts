/**
 * 把卡片里的 Key 和带修订号的委派设置交给宿主 settingsScope。
 *
 * 明文只交给作用域的 set / unset。这里不发保存路由。
 *
 * @module dsh-cursor-connect/client/settings-write
 */

import { isCursorDelegationPrefs } from '../status-paths.ts'
import type { CursorDelegationPrefs } from '../status-paths.ts'

/** 委派只修改用户编辑过的字段，并由宿主原子校验草稿基于的修订号。 */
export interface CursorDelegationForm {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
  mutate(edits: readonly DelegationSettingEdit[], expectedRevision: number): Promise<boolean>
}

interface DelegationSettingEdit {
  op: 'set'
  path: readonly ['delegation', keyof CursorDelegationPrefs]
  value: CursorDelegationPrefs[keyof CursorDelegationPrefs]
}

/** 宿主可写快照的稳定修订号和委派值，其他设置不交给委派卡片。 */
export interface CursorDelegationFormState {
  prefs: CursorDelegationPrefs
  revision: number
  writable: boolean
}

export function readDelegationFormState(value: unknown):
  | { status: 'loading' | 'unavailable' }
  | ({ status: 'ready' } & CursorDelegationFormState) {
  if (typeof value !== 'object' || value === null || !('status' in value)) return { status: 'unavailable' }
  if (value.status === 'loading') return { status: 'loading' }
  if (value.status !== 'ready' || !('revision' in value) || typeof value.revision !== 'number'
    || !Number.isSafeInteger(value.revision) || value.revision < 0 || !('value' in value)
    || typeof value.value !== 'object' || value.value === null || !('delegation' in value.value)
    || !isCursorDelegationPrefs(value.value.delegation)) {
    return { status: 'unavailable' }
  }
  const { enabled, permissionMode, sessionContinuity } = value.value.delegation
  return {
    status: 'ready',
    prefs: { enabled, permissionMode, sessionContinuity },
    revision: value.revision,
    writable: 'writable' in value && value.writable === true,
  }
}

export function delegationSettingEdits(
  base: CursorDelegationPrefs,
  draft: CursorDelegationPrefs,
): DelegationSettingEdit[] {
  const fields = ['enabled', 'permissionMode', 'sessionContinuity'] as const
  return fields.flatMap<DelegationSettingEdit>(field => base[field] === draft[field]
    ? []
    : [{ op: 'set', path: ['delegation', field], value: draft[field] }])
}

export interface CursorSettingsScope {
  set(field: string, value: unknown): Promise<boolean | void>
  unset(field: string): Promise<boolean | void>
  delegation?: CursorDelegationForm
}

/** 空字符串表示清除。宿主拒绝时抛错，调用方留着输入。 */
export async function writeCursorApiKey(scope: CursorSettingsScope, apiKey: string): Promise<void> {
  const trimmed = apiKey.trim()
  const accepted = trimmed === '' ? await scope.unset('apiKey') : await scope.set('apiKey', trimmed)
  if (accepted === false) throw new Error('settings write was refused')
}
