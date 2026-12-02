/**
 * 服务端和浏览器共用的路由与状态形状。
 *
 * 这里不能引用 Node API：浏览器包会把这个文件一起打进去。
 *
 * @module dsh-cursor-connect/status-paths
 */

/** Loader 入口 id，同时是设置页分区 id。 */
export const CURSOR_PLUGIN_ID = 'dsh-cursor-connect'

export const CURSOR_SETTINGS_NS = CURSOR_PLUGIN_ID

/** 宿主设置入口的精确名称，优先使用随包的 Loader id。 */
export const CURSOR_SETTINGS_NAMESPACES = [CURSOR_SETTINGS_NS, `plugin:${CURSOR_SETTINGS_NS}`] as const

/** 卡片读取的当前凭据摘要。不含明文 Key。 */
export const CURSOR_STATUS_PATH = '/plugins/dsh-cursor-connect/status'

/** 用 SDK 列出模型，确认当前 Key 是否可用。 */
export const CURSOR_PROBE_PATH = '/plugins/dsh-cursor-connect/probe'

/** 把卡片里提交的 Key 写入设置，并镜像到本地保管库。 */
export const CURSOR_SAVE_PATH = '/plugins/dsh-cursor-connect/__save'

/** 用户主动查看或复制本插件保存的 Key；不读取环境变量。 */
export const CURSOR_SAVED_KEY_PATH = '/plugins/dsh-cursor-connect/saved-key'

export interface CursorSavedKeyDto {
  schemaVersion: 1
  apiKey: string
}

export function isCursorSavedKeyDto(value: unknown): value is CursorSavedKeyDto {
  return isRecord(value) && value.schemaVersion === 1 && typeof value.apiKey === 'string' && value.apiKey.trim() !== ''
}

const AUTH_PREFIX = '/plugins/dsh-cursor-connect/auth'
export const CURSOR_AUTH_PATHS = {
  status: `${AUTH_PREFIX}/status`,
  login: `${AUTH_PREFIX}/login`,
  flow: `${AUTH_PREFIX}/flow`,
  cancel: `${AUTH_PREFIX}/cancel`,
  logout: `${AUTH_PREFIX}/logout`,
  mode: `${AUTH_PREFIX}/mode`,
} as const
export const CURSOR_LOGIN_HEADER = 'x-dsh-cursor-login'

export type CursorAuthMode = 'api-key' | 'browser-login'
const AUTH_STATES = ['signed-out', 'signed-in', 'expired', 'rejected', 'storage-error', 'backend-changed'] as const
const AUTH_CONNECTIONS = ['unchecked', 'checking', 'ready', 'permission', 'network', 'unavailable'] as const
const LOGIN_PHASES = ['starting', 'waiting', 'verifying', 'complete', 'failed', 'cancelled'] as const
const AUTH_ERRORS = ['busy', 'timeout', 'permission', 'network', 'storage', 'backend', 'login-failed'] as const
export type CursorAuthState = typeof AUTH_STATES[number]
export type CursorAuthConnection = typeof AUTH_CONNECTIONS[number]
export type CursorLoginPhase = typeof LOGIN_PHASES[number]
export type CursorAuthErrorKind = typeof AUTH_ERRORS[number]

export interface CursorAuthStatusDto {
  schemaVersion: 1
  mode: CursorAuthMode | null
  state: CursorAuthState
  connection: CursorAuthConnection
  busy: boolean
  /** 仅用于比较同一次宿主激活中的身份变化。 */
  generation: number
  account?: string
  expiresAtMs?: number
}

export interface CursorLoginFlowDto {
  schemaVersion: 1
  flowId: string
  phase: CursorLoginPhase
  authorizationUrl?: string
  error?: CursorAuthErrorKind
}

export function isCursorAuthMode(value: unknown): value is CursorAuthMode {
  return value === 'api-key' || value === 'browser-login'
}

export function isCursorLoginFlowId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}

export function isCursorAuthorizationUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false
  try {
    const url = new URL(value)
    return url.origin === 'https://cursor.com' && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

export function isCursorAuthErrorKind(value: unknown): value is CursorAuthErrorKind {
  return AUTH_ERRORS.some(kind => kind === value)
}

export function isCursorAuthStatusDto(value: unknown): value is CursorAuthStatusDto {
  return isRecord(value) && value.schemaVersion === 1
    && (value.mode === null || isCursorAuthMode(value.mode))
    && AUTH_STATES.some(state => state === value.state)
    && AUTH_CONNECTIONS.some(connection => connection === value.connection)
    && typeof value.busy === 'boolean'
    && typeof value.generation === 'number' && Number.isSafeInteger(value.generation) && value.generation >= 0
    && (value.account === undefined || (typeof value.account === 'string' && value.account.length <= 320))
    && (value.expiresAtMs === undefined || (typeof value.expiresAtMs === 'number'
      && Number.isSafeInteger(value.expiresAtMs) && value.expiresAtMs > 0 && value.expiresAtMs <= 8.64e15))
}

export function isCursorLoginFlowDto(value: unknown): value is CursorLoginFlowDto {
  return isRecord(value) && value.schemaVersion === 1 && isCursorLoginFlowId(value.flowId)
    && LOGIN_PHASES.some(phase => phase === value.phase)
    && (value.error === undefined || isCursorAuthErrorKind(value.error))
    && (value.authorizationUrl === undefined || (value.phase === 'waiting' && isCursorAuthorizationUrl(value.authorizationUrl)))
}

/** 委派权限设置和当前 DSH 会话的进度都只读；设置写入走宿主 settingsScope。 */
export const CURSOR_DELEGATION_PREFS_PATH = '/plugins/dsh-cursor-connect/delegation'
export const CURSOR_DELEGATION_PROGRESS_PATH = '/plugins/dsh-cursor-connect/delegation/progress'

export const CURSOR_DELEGATION_PERMISSIONS = ['read-only', 'edit', 'full'] as const
export type CursorDelegationPermission = typeof CURSOR_DELEGATION_PERMISSIONS[number]

/** 卡片和宿主共用的委派设置。不含凭据及目录配置。 */
export interface CursorDelegationPrefs {
  enabled: boolean
  permissionMode: CursorDelegationPermission
  sessionContinuity: 'auto' | 'off'
}

/** 运行中的计数；输出字数以 Unicode 码点计，不包含原始工具参数或正文。 */
export interface CursorDelegationProgress {
  toolCalls: number
  chars: number
}

export function isCursorDelegationPermission(value: unknown): value is CursorDelegationPermission {
  return CURSOR_DELEGATION_PERMISSIONS.some(mode => mode === value)
}

export function isCursorDelegationPrefs(value: unknown): value is CursorDelegationPrefs {
  return isRecord(value) && typeof value['enabled'] === 'boolean'
    && isCursorDelegationPermission(value['permissionMode'])
    && (value['sessionContinuity'] === 'auto' || value['sessionContinuity'] === 'off')
}

export function isCursorDelegationProgress(value: unknown): value is CursorDelegationProgress {
  if (!isRecord(value)) return false
  const { toolCalls, chars } = value
  return typeof toolCalls === 'number' && Number.isSafeInteger(toolCalls) && toolCalls >= 0
    && typeof chars === 'number' && Number.isSafeInteger(chars) && chars >= 0
}

export function isDelegationSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim() && !value.includes('\0')
}

export type CursorKeySource = 'settings' | 'env' | 'vault' | 'browser-login'

export type CursorProbeKind = 'ok' | 'invalid-key' | 'network' | 'permission' | 'other' | 'missing-key'

export interface CursorStatusDto {
  schemaVersion: 1
  configured: boolean
  status: '未配置' | '已配置'
  source?: CursorKeySource
  mask?: string
  fingerprint?: string
  sdkVersion: string | null
  browserLoginAvailable?: true
}

export interface CursorProbeDto {
  schemaVersion: 1
  kind: CursorProbeKind
  sdkVersion: string | null
  modelCount?: number
  message: string
}

/** 卡片读取当前目录，不触发 SDK。 */
export const CURSOR_MODELS_PATH = '/plugins/dsh-cursor-connect/models'

/** 用当前 Key 重新向 SDK 要一份模型目录。 */
export const CURSOR_MODELS_REFRESH_PATH = '/plugins/dsh-cursor-connect/models/refresh'

/** 把卡片里的模型草稿写入设置。 */
export const CURSOR_MODELS_SAVE_PATH = '/plugins/dsh-cursor-connect/models/save'

export type CursorModelsKind = 'ok' | 'missing-key' | 'refresh-failed'

export type ImageCapability = 'supported' | 'unsupported' | 'unknown'

export interface CursorModelOption {
  value: string
  label: string
  /** 这个取值只出现在 Max 变体上。Max 关闭时不能选，也不能发给 SDK。 */
  requiresMax?: boolean
}

/** 一个声明过的参数。savedValue 缺省表示还在跟随默认变体。 */
export interface CursorModelChoiceDto {
  id: string
  label: string
  values: readonly CursorModelOption[]
  defaultValue?: string
  savedValue?: string
  /** 可选值全部由变体提供，没有独立的参数声明。 */
  variantOnly?: boolean
}

export interface CursorModelVariantDto {
  isMaxMode?: boolean
  params: readonly { id: string, value: string }[]
}

export interface CursorModelRowDto {
  id: string
  name: string
  enabled: boolean
  context?: CursorModelChoiceDto
  thinking?: CursorModelChoiceDto
  params: readonly CursorModelChoiceDto[]
  /**
   * 请求会带上的全部其他参数，含卡片不单独列出的单值参数。
   * 缺省时冲突检查只看 `params`。
   */
  selectionChoices?: readonly CursorModelChoiceDto[]
  /** 用于匹配变体组合及判断是否需要 Max。旧目录可省略。 */
  variants?: readonly CursorModelVariantDto[]
  maxAvailable: boolean
  maxEnabled: boolean
  image: ImageCapability
  imageEnabled: boolean
}

export interface CursorModelsDto {
  schemaVersion: 1
  kind: CursorModelsKind
  selectionSaved: boolean
  imageSelectionSaved: boolean
  models: readonly CursorModelRowDto[]
}

/** 卡片上还没保存的勾选和参数。空字符串不会出现，跟随默认就不写这个键。 */
export interface CursorModelDraft {
  enabledModelIds: readonly string[]
  contextByModel: Readonly<Record<string, string>>
  thinkingByModel: Readonly<Record<string, string>>
  paramsByModel: Readonly<Record<string, Readonly<Record<string, string>>>>
  maxModeModelIds: readonly string[]
  imageModelIds: readonly string[]
}

const KEY_SOURCES: readonly CursorKeySource[] = ['settings', 'env', 'vault', 'browser-login']
const PROBE_KINDS: readonly CursorProbeKind[] = ['ok', 'invalid-key', 'network', 'permission', 'other', 'missing-key']
const MODEL_KINDS: readonly CursorModelsKind[] = ['ok', 'missing-key', 'refresh-failed']
const IMAGE_CAPABILITIES: readonly ImageCapability[] = ['supported', 'unsupported', 'unknown']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 卡片只认这份形状，避免把意外字段渲染出来。 */
export function isCursorStatusDto(value: unknown): value is CursorStatusDto {
  if (!isRecord(value)) return false
  if (value['schemaVersion'] !== 1) return false
  if (typeof value['configured'] !== 'boolean') return false
  if (value['status'] !== '未配置' && value['status'] !== '已配置') return false
  if (value['sdkVersion'] !== null && typeof value['sdkVersion'] !== 'string') return false
  if (value['source'] !== undefined && !KEY_SOURCES.includes(value['source'] as CursorKeySource)) return false
  if (value['mask'] !== undefined && typeof value['mask'] !== 'string') return false
  if (value['fingerprint'] !== undefined && typeof value['fingerprint'] !== 'string') return false
  if (value['browserLoginAvailable'] !== undefined && value['browserLoginAvailable'] !== true) return false
  return true
}

/** 探测结果只认分类和计数，文案由界面按分类自己生成。 */
export function isCursorProbeDto(value: unknown): value is CursorProbeDto {
  if (!isRecord(value)) return false
  if (value['schemaVersion'] !== 1) return false
  if (!PROBE_KINDS.includes(value['kind'] as CursorProbeKind)) return false
  if (value['sdkVersion'] !== null && typeof value['sdkVersion'] !== 'string') return false
  if (typeof value['message'] !== 'string') return false
  if (value['modelCount'] !== undefined && typeof value['modelCount'] !== 'number') return false
  return true
}

function isOptionList(value: unknown): value is readonly CursorModelOption[] {
  if (!Array.isArray(value) || value.length === 0) return false
  return value.every(item => isRecord(item)
    && typeof item['value'] === 'string'
    && item['value'] !== ''
    && typeof item['label'] === 'string'
    && (item['requiresMax'] === undefined || typeof item['requiresMax'] === 'boolean'))
}

function isChoice(value: unknown): value is CursorModelChoiceDto {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || value['id'] === '') return false
  if (typeof value['label'] !== 'string') return false
  if (!isOptionList(value['values'])) return false
  if (value['defaultValue'] !== undefined && typeof value['defaultValue'] !== 'string') return false
  if (value['savedValue'] !== undefined && typeof value['savedValue'] !== 'string') return false
  if (value['variantOnly'] !== undefined && typeof value['variantOnly'] !== 'boolean') return false
  return true
}

function isVariantList(value: unknown): value is readonly CursorModelVariantDto[] {
  if (!Array.isArray(value)) return false
  return value.every(item => isRecord(item)
    && !Array.isArray(item)
    && (item['isMaxMode'] === undefined || typeof item['isMaxMode'] === 'boolean')
    && Array.isArray(item['params'])
    && item['params'].every(param => isRecord(param)
      && typeof param['id'] === 'string'
      && typeof param['value'] === 'string'))
}

function isModelRow(value: unknown): value is CursorModelRowDto {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || value['id'] === '') return false
  if (typeof value['name'] !== 'string') return false
  if (typeof value['enabled'] !== 'boolean') return false
  if (value['context'] !== undefined && !isChoice(value['context'])) return false
  if (value['thinking'] !== undefined && !isChoice(value['thinking'])) return false
  if (!Array.isArray(value['params']) || !value['params'].every(item => isChoice(item))) return false
  if (value['selectionChoices'] !== undefined && (
    !Array.isArray(value['selectionChoices']) || !value['selectionChoices'].every(item => isChoice(item))
  )) return false
  if (value['variants'] !== undefined && !isVariantList(value['variants'])) return false
  if (typeof value['maxAvailable'] !== 'boolean' || typeof value['maxEnabled'] !== 'boolean') return false
  if (!IMAGE_CAPABILITIES.includes(value['image'] as ImageCapability)) return false
  if (typeof value['imageEnabled'] !== 'boolean') return false
  return true
}

/** 卡片只认这份目录形状。失败类别用来选文案，不渲染上游原文。 */
export function isCursorModelsDto(value: unknown): value is CursorModelsDto {
  if (!isRecord(value)) return false
  if (value['schemaVersion'] !== 1) return false
  if (!MODEL_KINDS.includes(value['kind'] as CursorModelsKind)) return false
  if (typeof value['selectionSaved'] !== 'boolean') return false
  if (typeof value['imageSelectionSaved'] !== 'boolean') return false
  if (!Array.isArray(value['models']) || !value['models'].every(item => isModelRow(item))) return false
  return true
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value) || Array.isArray(value)) return false
  return Object.values(value).every(item => typeof item === 'string')
}

function isNestedStringRecord(value: unknown): value is Record<string, Record<string, string>> {
  if (!isRecord(value) || Array.isArray(value)) return false
  return Object.values(value).every(item => isStringRecord(item))
}

/** 保存体缺字段或类型不对时整份拒绝，避免把半份草稿写成已保存。 */
export function parseCursorModelDraft(value: unknown): CursorModelDraft | undefined {
  if (!isRecord(value)) return undefined
  if (!Array.isArray(value['enabledModelIds']) || !value['enabledModelIds'].every(item => typeof item === 'string')) {
    return undefined
  }
  if (!Array.isArray(value['maxModeModelIds']) || !value['maxModeModelIds'].every(item => typeof item === 'string')) {
    return undefined
  }
  if (!Array.isArray(value['imageModelIds']) || !value['imageModelIds'].every(item => typeof item === 'string')) {
    return undefined
  }
  if (!isStringRecord(value['contextByModel'])) return undefined
  if (!isStringRecord(value['thinkingByModel'])) return undefined
  if (!isNestedStringRecord(value['paramsByModel'])) return undefined
  return {
    enabledModelIds: value['enabledModelIds'],
    contextByModel: value['contextByModel'],
    thinkingByModel: value['thinkingByModel'],
    paramsByModel: value['paramsByModel'],
    maxModeModelIds: value['maxModeModelIds'],
    imageModelIds: value['imageModelIds'],
  }
}
