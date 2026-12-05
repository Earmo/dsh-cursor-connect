/**
 * 把 SDK 模型目录派生成卡片行、运行时模型和要透传的参数。
 *
 * 上下文、思考和 fast 等参数只使用目录声明过的值，不补档位。
 * variant.isDefault 是这个变体自己的默认配置，不是账户上的默认模型；
 * 首次启用只勾选 id 为 default 的模型。路由模型 auto 不进入目录。
 * 上游声明不可全信：图片只认精确 id 核对表，拒绝关闭思考的表先留空。
 *
 * @module dsh-cursor-connect/model-derive
 */

import type {
  CursorListedModel,
  CursorModelParameter,
  CursorModelSelection,
  CursorModelVariant,
} from './chat-runtime.ts'
import type {
  CursorModelChoiceDto,
  CursorModelDraft,
  CursorModelRowDto,
  CursorModelsDto,
  CursorModelsKind,
  CursorModelVariantDto,
} from './status-paths.ts'

/** 模型没声明上下文档位时的预算。转写裁剪也用这个数。 */
export const DEFAULT_CONTEXT_TOKENS = 200_000

const CONTEXT_PARAM_ID = 'context'
const REASONING_PARAM_IDS = ['effort', 'reasoning_effort', 'reasoning', 'thinking'] as const
const DSH_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const OFF_VALUES = new Set(['off', 'disabled', 'none'])

/**
 * 拒绝提供「关闭思考」的模型。
 * 表先留空：有实测样本再加 id。过滤函数会减掉这张表。
 */
export const REFUSES_OFF_MODEL_IDS: ReadonlySet<string> = new Set<string>()

export type ImageVerdict = 'supported' | 'unsupported' | 'unknown'

/**
 * 按精确模型 id 记录的图片能力。
 * 没有实测样本时保持为空。表外是 unknown，不按前缀继承，也不预勾选。
 */
export const IMAGE_CAPABILITY_BY_MODEL_ID: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>> = {}

export type ThinkingLevelMap = Partial<Record<'off' | typeof DSH_THINKING_LEVELS[number], string | null>>

export interface RuntimeModel {
  id: string
  name: string
  contextTokens: number
  supportsImages?: boolean
  thinkingLevelMap?: ThinkingLevelMap
  /** 当前设置实际发送的档位；仅在能对应宿主可选档位且组合有效时提供。 */
  defaultThinkingLevel?: keyof ThinkingLevelMap
}

export interface CursorModelSettings {
  selectionSaved: boolean
  imageSelectionSaved: boolean
  enabledModelIds: readonly string[]
  contextByModel: Readonly<Record<string, string>>
  thinkingByModel: Readonly<Record<string, string>>
  paramsByModel: Readonly<Record<string, Readonly<Record<string, string>>>>
  maxModeModelIds: readonly string[]
  imageModelIds: readonly string[]
}

interface ParamValue {
  value: string
  label: string
  requiresMax?: boolean
}

export function emptyModelSettings(): CursorModelSettings {
  return {
    selectionSaved: false,
    imageSelectionSaved: false,
    enabledModelIds: [],
    contextByModel: {},
    thinkingByModel: {},
    paramsByModel: {},
    maxModeModelIds: [],
    imageModelIds: [],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && key.length > 0 && key.length <= 128
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || trimmed.length > 128 || result.includes(trimmed)) continue
    result.push(trimmed)
    if (result.length >= 200) break
  }
  return result
}

function stringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const result: Record<string, string> = {}
  const keys = Object.keys(value)
  for (const key of keys) {
    if (!isSafeKey(key)) continue
    const entry = value[key]
    if (typeof entry !== 'string' || entry === '' || entry.length > 128) continue
    result[key] = entry
  }
  return result
}

function nestedMap(value: unknown): Record<string, Record<string, string>> {
  if (!isRecord(value)) return {}
  const result: Record<string, Record<string, string>> = {}
  for (const key of Object.keys(value)) {
    if (!isSafeKey(key)) continue
    const inner = stringMap(value[key])
    if (Object.keys(inner).length > 0) result[key] = inner
  }
  return result
}

/** 设置里的映射是 JSON 字符串，避免把字典类型写进公开声明。也接受已经解析的对象。 */
function jsonMap(value: unknown): Record<string, string> {
  if (typeof value === 'string') {
    try {
      return stringMap(JSON.parse(value) as unknown)
    } catch {
      return {}
    }
  }
  return stringMap(value)
}

function jsonNestedMap(value: unknown): Record<string, Record<string, string>> {
  if (typeof value === 'string') {
    try {
      return nestedMap(JSON.parse(value) as unknown)
    } catch {
      return {}
    }
  }
  return nestedMap(value)
}

/** 宿主把 volatile 字段做成带 get() 的引用。读的时候解开，普通值原样通过。 */
function readLive(value: unknown): unknown {
  let current = value
  for (let hop = 0; hop < 4; hop += 1) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return current
    if (!('get' in current) || typeof current.get !== 'function') return current
    current = current.get()
  }
  return current
}

/** 从设置对象或草稿里读出目录选择。缺字段按「还没保存过」处理。 */
export function normalizeModelSettings(value: unknown): CursorModelSettings {
  const raw = readLive(value)
  const record = isRecord(raw) ? raw : {}
  const selectionSaved = readLive(record['selectionSaved']) === true || readLive(record['modelSelectionSaved']) === true
  const imageSelectionSaved = readLive(record['imageSelectionSaved']) === true
  return {
    selectionSaved,
    imageSelectionSaved,
    enabledModelIds: stringList(readLive(record['enabledModelIds'])),
    contextByModel: jsonMap(readLive(record['contextByModel'])),
    thinkingByModel: jsonMap(readLive(record['thinkingByModel'])),
    paramsByModel: jsonNestedMap(readLive(record['paramsByModel'])),
    maxModeModelIds: stringList(readLive(record['maxModeModelIds'])),
    imageModelIds: stringList(readLive(record['imageModelIds'])),
  }
}

export function settingsFromDraft(draft: CursorModelDraft): CursorModelSettings {
  return {
    selectionSaved: true,
    imageSelectionSaved: true,
    enabledModelIds: stringList(draft.enabledModelIds),
    contextByModel: stringMap(draft.contextByModel),
    thinkingByModel: stringMap(draft.thinkingByModel),
    paramsByModel: nestedMap(draft.paramsByModel),
    maxModeModelIds: stringList(draft.maxModeModelIds),
    imageModelIds: stringList(draft.imageModelIds),
  }
}

export function isRouterModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase() === 'auto'
}

/** 账户上的默认模型。变体的 isDefault 不算。 */
export function isSdkDefaultModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase() === 'default'
}

export function selectDefaultModel(models: readonly CursorListedModel[]): CursorListedModel | undefined {
  return models.find(model => isSdkDefaultModelId(model.id))
}

export function parseContextTokens(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(value.trim())
  if (match === null) return undefined
  const magnitude = Number(match[1])
  const unit = match[2]?.toLowerCase()
  const tokens = unit === 'm' ? magnitude * 1_000_000 : unit === 'k' ? magnitude * 1_000 : magnitude
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined
  return Math.floor(tokens)
}

/** 默认变体声明的 context。没有或认不出时用 200k。 */
export function contextTokensOf(model: CursorListedModel): number {
  const raw = variantValue(defaultVariant(model), CONTEXT_PARAM_ID)
  if (raw === undefined) return DEFAULT_CONTEXT_TOKENS
  return parseContextTokens(raw) ?? DEFAULT_CONTEXT_TOKENS
}

function defaultVariant(model: CursorListedModel): CursorModelVariant | undefined {
  return model.variants?.find(item => item.isDefault === true) ?? model.variants?.[0]
}

/** SDK 匹配变体时对参数名和值都先 trim。空白不同不能当成两个档。 */
function paramToken(value: string): string {
  return value.trim()
}

function sameParam(leftId: string, leftValue: string, rightId: string, rightValue: string): boolean {
  return paramToken(leftId) === paramToken(rightId) && paramToken(leftValue) === paramToken(rightValue)
}

function variantValue(variant: CursorModelVariant | undefined, paramId: string): string | undefined {
  return variant?.params.find(param => paramToken(param.id) === paramToken(paramId))?.value
}

function parameterDefinition(model: CursorListedModel, paramId: string): CursorModelParameter | undefined {
  const token = paramToken(paramId)
  return model.parameters?.find(parameter => paramToken(parameter.id) === token)
}

function recordValue(map: Readonly<Record<string, string>> | undefined, id: string): string | undefined {
  if (map === undefined) return undefined
  const direct = map[id]
  if (direct !== undefined) return direct
  const token = paramToken(id)
  for (const key of Object.keys(map)) {
    if (paramToken(key) === token) return map[key]
  }
  return undefined
}

function definedValues(model: CursorListedModel, paramId: string): ParamValue[] {
  return (parameterDefinition(model, paramId)?.values ?? []).flatMap(item => {
    if (paramToken(item.value) === '') return []
    const label = item.displayName !== undefined && item.displayName !== '' ? item.displayName : item.value
    return [{ value: item.value, label }]
  })
}

function declaredValues(model: CursorListedModel, paramId: string): ParamValue[] {
  const fromDefinition = definedValues(model, paramId)
  const source = fromDefinition.length > 0 ? fromDefinition : variantValues(model, paramId)
  const seen = new Set<string>()
  const values: ParamValue[] = []
  for (const item of source) {
    const token = paramToken(item.value)
    if (token === '' || seen.has(token)) continue
    seen.add(token)
    values.push({ ...item, value: token })
  }
  return values
}

function variantValues(model: CursorListedModel, paramId: string): ParamValue[] {
  const values: ParamValue[] = []
  const seen = new Set<string>()
  for (const variant of model.variants ?? []) {
    const raw = variantValue(variant, paramId)
    if (raw === undefined || raw === '' || seen.has(raw)) continue
    seen.add(raw)
    values.push({ value: raw, label: raw })
  }
  return values
}

function parameterIds(model: CursorListedModel): string[] {
  const ids: string[] = []
  const push = (id: string): void => {
    const token = paramToken(id)
    if (token === '' || ids.includes(token)) return
    ids.push(token)
  }
  for (const parameter of model.parameters ?? []) push(parameter.id)
  for (const variant of model.variants ?? []) {
    for (const param of variant.params) push(param.id)
  }
  return ids
}

export function allowsOffThinking(
  modelId: string,
  refuse: ReadonlySet<string> = REFUSES_OFF_MODEL_IDS,
): boolean {
  return !refuse.has(modelId)
}

/** 拒绝表里的模型去掉 off / disabled / none。表为空时原样返回。 */
export function visibleThinkingValues<T extends { value: string }>(
  modelId: string,
  values: readonly T[],
  refuse: ReadonlySet<string> = REFUSES_OFF_MODEL_IDS,
): T[] {
  if (allowsOffThinking(modelId, refuse)) return [...values]
  return values.filter(item => !OFF_VALUES.has(item.value.trim().toLowerCase()))
}

function valueRequiresMax(model: CursorListedModel, paramId: string, value: string): boolean {
  const matched = (model.variants ?? []).filter(variant =>
    variant.params.some(param => sameParam(param.id, param.value, paramId, value)))
  return matched.length > 0 && matched.every(variant => variant.isMaxMode === true)
}

function markMaxRequirement<T extends { value: string }>(
  model: CursorListedModel,
  paramId: string,
  values: readonly T[],
): T[] {
  return values.map(item => valueRequiresMax(model, paramId, item.value)
    ? { ...item, requiresMax: true }
    : { ...item })
}

function maxEnabled(settings: CursorModelSettings, modelId: string): boolean {
  return settings.maxModeModelIds.includes(modelId)
}

/** Max 关闭时拿掉只属于 Max 变体的选项。卡片和请求用同一条规则。 */
export function omitMaxOnlyChoices<T extends { requiresMax?: boolean }>(
  values: readonly T[],
  allowMax: boolean,
): T[] {
  if (allowMax) return [...values]
  return values.filter(item => item.requiresMax !== true)
}

function withoutMaxOnly<T extends { requiresMax?: boolean }>(values: readonly T[], allowMax: boolean): T[] {
  return omitMaxOnlyChoices(values, allowMax)
}

function contextTiers(model: CursorListedModel): Array<ParamValue & { tokens: number }> {
  const tiers: Array<ParamValue & { tokens: number }> = []
  for (const item of declaredValues(model, CONTEXT_PARAM_ID)) {
    const tokens = parseContextTokens(item.value)
    if (tokens === undefined) continue
    tiers.push({ ...item, tokens })
  }
  tiers.sort((left, right) => left.tokens - right.tokens || left.value.localeCompare(right.value))
  return markMaxRequirement(model, CONTEXT_PARAM_ID, tiers)
}

function matchValue(raw: string | undefined, values: readonly ParamValue[]): string | undefined {
  if (raw === undefined || paramToken(raw) === '') return undefined
  const exact = values.find(item => paramToken(item.value) === paramToken(raw))
  if (exact !== undefined) return exact.value
  const folded = values.find(item => paramToken(item.value).toLowerCase() === paramToken(raw).toLowerCase())
  return folded?.value
}

function savedOrDefault(
  saved: string | undefined,
  values: readonly ParamValue[],
  fallback: string | undefined,
): string | undefined {
  return matchValue(saved, values) ?? matchValue(fallback, values)
}

function choiceDto(
  model: CursorListedModel,
  id: string,
  label: string,
  values: readonly ParamValue[],
  saved: string | undefined,
  fallback: string | undefined,
): CursorModelChoiceDto | undefined {
  if (values.length === 0) return undefined
  const choice: CursorModelChoiceDto = {
    id,
    label,
    values: values.map(item => {
      const option: { value: string, label: string, requiresMax?: boolean } = {
        value: item.value,
        label: item.label,
      }
      if (item.requiresMax === true) option.requiresMax = true
      return option
    }),
  }
  if (definedValues(model, id).length === 0) choice.variantOnly = true
  const defaultValue = matchValue(fallback, values)
  const savedValue = matchValue(saved, values)
  if (defaultValue !== undefined) choice.defaultValue = defaultValue
  if (savedValue !== undefined) choice.savedValue = savedValue
  return choice
}

function thinkingParameter(model: CursorListedModel): { id: string, label: string, values: ParamValue[] } | undefined {
  for (const id of REASONING_PARAM_IDS) {
    const values = markMaxRequirement(model, id, visibleThinkingValues(model.id, declaredValues(model, id)))
    if (values.length === 0) continue
    const defined = parameterDefinition(model, id)
    const label = defined?.displayName !== undefined && defined.displayName !== '' ? defined.displayName : id
    return { id, label, values }
  }
  return undefined
}

function otherParameters(model: CursorListedModel, thinkingId: string | undefined): Array<{
  id: string
  label: string
  values: ParamValue[]
}> {
  const result: Array<{ id: string, label: string, values: ParamValue[] }> = []
  for (const id of parameterIds(model)) {
    if (id === CONTEXT_PARAM_ID || id === thinkingId) continue
    const values = markMaxRequirement(model, id, declaredValues(model, id))
    if (values.length === 0) continue
    const defined = parameterDefinition(model, id)
    const label = defined?.displayName !== undefined && defined.displayName !== '' ? defined.displayName : id
    result.push({ id, label, values })
  }
  return result
}

function thinkingLevelMap(values: readonly ParamValue[]): ThinkingLevelMap | undefined {
  const names = new Set(values.map(item => item.value))
  const supported = DSH_THINKING_LEVELS.filter(level => names.has(level))
  if (supported.length === 0 && !names.has('off')) return undefined
  const map: ThinkingLevelMap = {}
  for (const level of DSH_THINKING_LEVELS) map[level] = names.has(level) ? level : null
  map.off = names.has('off') ? 'off' : null
  return map
}

export function imageVerdictOf(
  modelId: string,
  table: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>> = IMAGE_CAPABILITY_BY_MODEL_ID,
): ImageVerdict {
  return table[modelId] ?? 'unknown'
}

export function imageEnabledOf(
  modelId: string,
  settings: CursorModelSettings,
  table: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>> = IMAGE_CAPABILITY_BY_MODEL_ID,
): boolean {
  if (settings.imageSelectionSaved) return settings.imageModelIds.includes(modelId)
  return imageVerdictOf(modelId, table) === 'supported'
}

export function enabledModelIdSet(
  models: readonly CursorListedModel[],
  settings: CursorModelSettings,
): ReadonlySet<string> {
  const visible = models.filter(model => model.id.trim() !== '' && !isRouterModelId(model.id))
  if (!settings.selectionSaved) {
    return new Set(visible.filter(model => isSdkDefaultModelId(model.id)).map(model => model.id))
  }
  const known = new Set(visible.map(model => model.id))
  return new Set(settings.enabledModelIds.filter(id => known.has(id)))
}

function modelName(model: CursorListedModel): string {
  return model.displayName !== undefined && model.displayName !== '' ? model.displayName : model.id
}

function visibleModels(models: readonly CursorListedModel[]): CursorListedModel[] {
  return models.filter(model => model.id.trim() !== '' && !isRouterModelId(model.id))
}

export function resolvedContextTokens(model: CursorListedModel, settings: CursorModelSettings): number {
  const tiers = withoutMaxOnly(contextTiers(model), maxEnabled(settings, model.id))
  if (tiers.length === 0) return DEFAULT_CONTEXT_TOKENS
  const saved = settings.contextByModel[model.id]
  const fallback = variantValue(defaultVariant(model), CONTEXT_PARAM_ID)
  const chosen = savedOrDefault(saved, tiers, fallback) ?? tiers[0]?.value
  const tier = tiers.find(item => item.value === chosen)
  return tier?.tokens ?? DEFAULT_CONTEXT_TOKENS
}

function modelRow(
  model: CursorListedModel,
  settings: CursorModelSettings,
  enabled: boolean,
  imageTable: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>> = IMAGE_CAPABILITY_BY_MODEL_ID,
): CursorModelRowDto {
  const tiers = contextTiers(model)
  const thinking = thinkingParameter(model)
  const maxAvailable = (model.variants ?? []).some(variant => variant.isMaxMode === true)
  const selectionChoices = otherParameters(model, thinking?.id).flatMap(param => {
    const choice = choiceDto(
      model,
      param.id,
      param.label,
      param.values,
      recordValue(settings.paramsByModel[model.id], param.id),
      variantValue(defaultVariant(model), param.id),
    )
    return choice === undefined ? [] : [choice]
  })
  const params = selectionChoices.filter(choice => choice.values.length > 1)
  const row: CursorModelRowDto = {
    id: model.id,
    name: modelName(model),
    enabled,
    params,
    selectionChoices,
    variants: (model.variants ?? []).map(variant => ({
      params: variant.params.map(param => ({ id: param.id, value: param.value })),
      ...variant.isMaxMode === true ? { isMaxMode: true } : {},
    })),
    maxAvailable,
    maxEnabled: maxAvailable && settings.maxModeModelIds.includes(model.id),
    image: imageVerdictOf(model.id, imageTable),
    imageEnabled: imageEnabledOf(model.id, settings, imageTable),
  }
  const context = choiceDto(
    model,
    CONTEXT_PARAM_ID,
    'context',
    tiers,
    settings.contextByModel[model.id],
    variantValue(defaultVariant(model), CONTEXT_PARAM_ID),
  )
  if (context !== undefined) row.context = context
  if (thinking !== undefined) {
    const choice = choiceDto(
      model,
      thinking.id,
      thinking.label,
      thinking.values,
      settings.thinkingByModel[model.id],
      variantValue(defaultVariant(model), thinking.id),
    )
    if (choice !== undefined) row.thinking = choice
  }
  return row
}

export function modelRows(
  models: readonly CursorListedModel[],
  settings: CursorModelSettings,
  imageTable?: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>>,
): CursorModelRowDto[] {
  const enabled = enabledModelIdSet(models, settings)
  return visibleModels(models).map(model => modelRow(model, settings, enabled.has(model.id), imageTable))
}

export function modelsDto(
  models: readonly CursorListedModel[],
  settings: CursorModelSettings,
  kind: CursorModelsKind,
  imageTable?: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>>,
): CursorModelsDto {
  return {
    schemaVersion: 1,
    kind,
    selectionSaved: settings.selectionSaved,
    imageSelectionSaved: settings.imageSelectionSaved,
    models: modelRows(models, settings, imageTable),
  }
}

export function runtimeModels(
  models: readonly CursorListedModel[],
  settings: CursorModelSettings,
  imageTable?: Readonly<Record<string, Exclude<ImageVerdict, 'unknown'>>>,
): RuntimeModel[] {
  const enabled = enabledModelIdSet(models, settings)
  return visibleModels(models).flatMap(model => {
    if (!enabled.has(model.id)) return []
    const row = modelRow(model, settings, true, imageTable)
    const runtime: RuntimeModel = {
      id: row.id,
      name: row.name,
      contextTokens: resolvedContextTokens(model, settings),
      supportsImages: row.imageEnabled,
    }
    const map = thinkingLevelMap(draftThinkingChoices(row, settings))
    if (map !== undefined) {
      runtime.thinkingLevelMap = map
      // 复用请求的组合解析，避免把不兼容的保存值或另一档回退值显示成默认。
      const selection = buildSelectionForRow(row, settings)
      if (selection.unmatchedThinkingCombination !== true && (selection.omittedParamIds?.length ?? 0) === 0) {
        const value = selection.params?.find(param => param.id === row.thinking?.id)?.value
        const level = (['off', ...DSH_THINKING_LEVELS] as const).find(level => map[level] === value && value !== undefined)
        if (level !== undefined) runtime.defaultThinkingLevel = level
      }
    }
    return [runtime]
  })
}

type ModelParam = NonNullable<CursorModelSelection['params']>[number]

function variantMatches(variant: CursorModelVariantDto, params: readonly ModelParam[]): boolean {
  return params.every(selected => variant.params.some(param => sameParam(param.id, param.value, selected.id, selected.value)))
}

function selectionForcesMax(
  variants: readonly { isMaxMode?: boolean, params: readonly { id: string, value: string }[] }[],
  params: readonly { id: string, value: string }[],
): boolean {
  const matched = variants.filter(variant => variantMatches(variant, params))
  return matched.length > 0 && matched.every(variant => variant.isMaxMode === true)
}

/**
 * 用户没点名的参数如果会把已选组合推进 Max，就先拿掉。
 * 已点名的参数留在列表里，交给后面的冲突裁剪。
 */
function withoutImplicitMaxForcing(
  params: readonly { id: string, value: string }[],
  variants: readonly { isMaxMode?: boolean, params: readonly { id: string, value: string }[] }[],
  explicit: ReadonlySet<string>,
): { id: string, value: string }[] {
  const current = params.map(param => ({ id: param.id, value: param.value }))
  while (current.length > 0 && selectionForcesMax(variants, current)) {
    let implicit = -1
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const id = current[index]?.id
      if (id !== undefined && !explicit.has(id.trim())) {
        implicit = index
        break
      }
    }
    if (implicit < 0) break
    current.splice(implicit, 1)
  }
  return current
}

/**
 * 同一条裁剪：Max 关闭时从末尾拿掉会迫使 SDK 打开 Max 的参数。
 * kept 是可以发出的参数，dropped 是因此不能按原样保存的参数 id。
 */
export function splitMaxConflict(
  selected: readonly { id: string, value: string }[],
  variants: readonly { isMaxMode?: boolean, params: readonly { id: string, value: string }[] }[],
): { kept: { id: string, value: string }[], dropped: string[] } {
  let current = [...selected]
  const dropped: string[] = []
  while (current.length > 0 && selectionForcesMax(variants, current)) {
    const removed = current[current.length - 1]
    if (removed !== undefined) dropped.push(removed.id)
    current = current.slice(0, -1)
  }
  return { kept: current, dropped }
}

/** Max 关闭时，整组参数里不能按原样发出的参数 id。没有冲突时返回空数组。 */
export function maxCombinationConflict(
  variants: readonly { isMaxMode?: boolean, params: readonly { id: string, value: string }[] }[],
  selected: readonly { id: string, value: string }[],
): string[] {
  return splitMaxConflict(selected, variants).dropped
}

function chosenChoice(
  choice: CursorModelChoiceDto | undefined,
  explicit: string | undefined,
  maxOn: boolean,
  useFirstWhenMissing: boolean,
): string | undefined {
  if (choice === undefined) return undefined
  const values = omitMaxOnlyChoices(choice.values, maxOn)
  const saved = matchValue(explicit, values)
  if (saved !== undefined) return saved
  const fallback = matchValue(choice.defaultValue, values)
  if (fallback !== undefined) return fallback
  if (useFirstWhenMissing) return values[0]?.value
  return undefined
}

/** 卡片与运行时用同一顺序补齐上下文和其他参数，再检查选中的思考档。 */
function selectionParams(
  row: CursorModelRowDto,
  draft: CursorModelDraft,
  thinking: string | undefined,
): ModelParam[] {
  const maxOn = draft.maxModeModelIds.includes(row.id)
  const params: ModelParam[] = []
  const context = chosenChoice(row.context, draft.contextByModel[row.id], maxOn, true)
  if (row.context !== undefined && context !== undefined) params.push({ id: row.context.id, value: context })
  if (row.thinking !== undefined && thinking !== undefined) params.push({ id: row.thinking.id, value: thinking })
  for (const param of row.selectionChoices ?? row.params) {
    const value = chosenChoice(param, recordValue(draft.paramsByModel[row.id], param.id), maxOn, false)
    if (value !== undefined) params.push({ id: param.id, value })
  }
  return params
}

function optionRequiresMax(choice: CursorModelChoiceDto, explicit: string | undefined): boolean {
  const value = matchValue(explicit, choice.values)
  return choice.values.some(option => option.value === value && option.requiresMax === true)
}

/** Max 关闭时，显式选中的上下文及其他参数需要按原样保留。 */
function lockedNonThinkingParamIds(row: CursorModelRowDto, draft: CursorModelDraft): string[] {
  const ids: string[] = []
  const consider = (choice: CursorModelChoiceDto | undefined, explicit: string | undefined): void => {
    if (choice === undefined || explicit === undefined) return
    if (optionRequiresMax(choice, explicit)) ids.push(choice.id)
  }
  consider(row.context, draft.contextByModel[row.id])
  for (const param of row.selectionChoices ?? row.params) consider(param, recordValue(draft.paramsByModel[row.id], param.id))
  return ids
}

function draftExplicitIds(row: CursorModelRowDto, draft: CursorModelDraft): Set<string> {
  const ids = new Set<string>()
  if (row.context !== undefined && matchValue(draft.contextByModel[row.id], row.context.values) !== undefined) {
    ids.add(row.context.id.trim())
  }
  for (const choice of row.selectionChoices ?? row.params) {
    const saved = recordValue(draft.paramsByModel[row.id], choice.id)
    if (matchValue(saved, choice.values) !== undefined) ids.add(choice.id.trim())
  }
  return ids
}

export type ModelDraftConflict = 'requires-max' | 'unmatched-thinking'

/** 匹配仅由变体声明的思考组合，默认参数只在匹配的变体支持时发送。 */
function resolveThinkingVariants(
  row: CursorModelRowDto,
  params: readonly ModelParam[],
  requiredIds: ReadonlySet<string>,
  maxOn: boolean,
): { params: readonly ModelParam[], conflict?: ModelDraftConflict } {
  const thinking = row.thinking
  const variants = row.variants ?? []
  if (thinking?.variantOnly !== true || variants.length === 0 || !params.some(param => param.id === thinking.id)) {
    return { params }
  }

  // 独立声明的取值可以不出现在变体中。上下文和显式选中的变体取值必须保留。
  const choices = [row.context, thinking, ...(row.selectionChoices ?? row.params)]
  const variantIds = new Set(choices.flatMap(choice => choice?.variantOnly === true ? [choice.id] : []))
  const required = params.filter(param => variantIds.has(param.id) && requiredIds.has(param.id.trim()))
  const matching = variants.filter(variant => variantMatches(variant, required))
  if (matching.length === 0) return { params, conflict: 'unmatched-thinking' }
  let compatible = maxOn ? matching : matching.filter(variant => variant.isMaxMode !== true)
  if (compatible.length === 0) return { params, conflict: 'requires-max' }

  const kept = params.filter(param => {
    if (!variantIds.has(param.id) || requiredIds.has(param.id.trim())) return true
    const next = compatible.filter(variant => variantMatches(variant, [param]))
    if (next.length === 0) return false
    compatible = next
    return true
  })
  return { params: kept }
}

interface ModelParamResolution {
  kept: readonly ModelParam[]
  maxOmitted: readonly string[]
  unmatchedThinking: boolean
}

function resolveDraftParams(
  row: CursorModelRowDto,
  draft: CursorModelDraft,
  thinking: string | undefined,
): ModelParamResolution {
  const maxOn = draft.maxModeModelIds.includes(row.id)
  const explicit = draftExplicitIds(row, draft)
  if (thinking !== undefined && row.thinking !== undefined) {
    // 检查某个思考档时，跟随默认的上下文也属于当前组合。
    if (row.context !== undefined) explicit.add(row.context.id.trim())
    explicit.add(row.thinking.id.trim())
  }
  const { params, conflict } = resolveThinkingVariants(row, selectionParams(row, draft, thinking), explicit, maxOn)
  const unmatchedThinking = conflict === 'unmatched-thinking'
  if (maxOn) return { kept: params, maxOmitted: [], unmatchedThinking }

  const variants = row.variants ?? []
  const selected = withoutImplicitMaxForcing(params, variants, explicit)
  const { kept, dropped } = splitMaxConflict(selected, variants)
  const droppedExplicit = dropped.filter(id => explicit.has(id.trim()))
  if (conflict === 'requires-max' && droppedExplicit.length === 0 && row.thinking !== undefined) {
    droppedExplicit.push(row.thinking.id)
  }
  const maxOmitted = [...new Set([...lockedNonThinkingParamIds(row, draft), ...droppedExplicit])]
  return { kept, maxOmitted, unmatchedThinking }
}

function canUseParams(params: ModelParamResolution): boolean {
  return !params.unmatchedThinking && params.maxOmitted.length === 0
}

/** 当前有效参数下可以选择的已声明思考档位。 */
export function draftThinkingChoices(row: CursorModelRowDto, draft: CursorModelDraft): CursorModelChoiceDto['values'] {
  const values = omitMaxOnlyChoices(row.thinking?.values ?? [], draft.maxModeModelIds.includes(row.id))
  return values.filter(option => canUseParams(resolveDraftParams(row, draft, option.value)))
}

/** 跟随默认时优先用默认变体的档位，其次用当前组合可用的首个档位。 */
export function defaultThinkingValue(row: CursorModelRowDto, choices: CursorModelChoiceDto['values']): string | undefined {
  return matchValue(row.thinking?.defaultValue, choices) ?? choices[0]?.value
}

function draftParamConflicts(row: CursorModelRowDto, draft: CursorModelDraft): ModelParamResolution {
  const maxOn = draft.maxModeModelIds.includes(row.id)
  const raw = draft.thinkingByModel[row.id]
  const values = omitMaxOnlyChoices(row.thinking?.values ?? [], maxOn)
  const wanted = matchValue(raw, values)
  const thinking = wanted ?? defaultThinkingValue(row, draftThinkingChoices(row, draft))
  const resolved = resolveDraftParams(row, draft, thinking)
  if (maxOn || row.thinking === undefined || !optionRequiresMax(row.thinking, raw)) return resolved
  return { ...resolved, maxOmitted: [row.thinking.id, ...resolved.maxOmitted] }
}

/** 草稿里需要先打开 Max 才能按所选项发出的参数。 */
export function draftMaxConflict(row: CursorModelRowDto, draft: CursorModelDraft): readonly string[] {
  return draftParamConflicts(row, draft).maxOmitted
}

/** 校验目录中选中的思考组合。未启用的模型可以保留需要 Max 的选择。 */
export function draftModelConflicts(
  rows: readonly CursorModelRowDto[],
  draft: CursorModelDraft,
): ReadonlySet<ModelDraftConflict> {
  const conflicts = new Set<ModelDraftConflict>()
  for (const row of rows) {
    const enabled = draft.enabledModelIds.includes(row.id)
    if (!enabled && draft.thinkingByModel[row.id] === undefined) continue
    const resolved = draftParamConflicts(row, draft)
    if (enabled && resolved.maxOmitted.length > 0) conflicts.add('requires-max')
    if (resolved.unmatchedThinking) conflicts.add('unmatched-thinking')
  }
  return conflicts
}

/** 组装交给 SDK 的参数，并标出无法按原样发送的显式思考组合。 */
export function buildSelection(
  model: CursorListedModel,
  settings: CursorModelSettings,
  requestEffort?: string,
): CursorModelSelection {
  return buildSelectionForRow(modelRow(model, settings, true), settings, requestEffort)
}

function buildSelectionForRow(
  row: CursorModelRowDto,
  settings: CursorModelSettings,
  requestEffort?: string,
): CursorModelSelection {
  const values = omitMaxOnlyChoices(row.thinking?.values ?? [], row.maxEnabled)
  const wanted = matchValue(requestEffort, values) ?? matchValue(settings.thinkingByModel[row.id], values)
  const requested = wanted === undefined ? undefined : resolveDraftParams(row, settings, wanted)
  const resolved = requested !== undefined && canUseParams(requested)
    ? requested
    : resolveDraftParams(row, settings, defaultThinkingValue(row, draftThinkingChoices(row, settings)))
  const selection: CursorModelSelection = { id: row.id }
  if (resolved.kept.length > 0) selection.params = resolved.kept
  if (row.maxEnabled) selection.maxMode = true
  const omitted = [...new Set([...(requested?.maxOmitted ?? []), ...resolved.maxOmitted])]
  if (omitted.length > 0) selection.omittedParamIds = omitted
  if (requested?.unmatchedThinking === true) selection.unmatchedThinkingCombination = true
  return selection
}

/** 刷新后第一次见到的模型，沿用已保存的勾选和档位。已经见过的模型保持草稿。 */
export function mergeReturningModelSettings(
  draft: CursorModelDraft,
  incoming: CursorModelDraft,
  seenIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): CursorModelDraft {
  const imageModelIds = addUnseenIds(draft.imageModelIds, incoming.imageModelIds, seenIds, visibleIds)
  const enabledModelIds = addUnseenIds(draft.enabledModelIds, incoming.enabledModelIds, seenIds, visibleIds)
  const maxModeModelIds = addUnseenIds(draft.maxModeModelIds, incoming.maxModeModelIds, seenIds, visibleIds)
  const contextByModel = copyUnseenRecord(draft.contextByModel, incoming.contextByModel, seenIds, visibleIds)
  const thinkingByModel = copyUnseenRecord(draft.thinkingByModel, incoming.thinkingByModel, seenIds, visibleIds)
  const paramsByModel = copyUnseenParams(draft.paramsByModel, incoming.paramsByModel, seenIds, visibleIds)
  const unchanged = sameIds(imageModelIds, draft.imageModelIds)
    && sameIds(enabledModelIds, draft.enabledModelIds)
    && sameIds(maxModeModelIds, draft.maxModeModelIds)
    && sameRecord(contextByModel, draft.contextByModel)
    && sameRecord(thinkingByModel, draft.thinkingByModel)
    && sameParams(paramsByModel, draft.paramsByModel)
  return unchanged
    ? draft
    : { ...draft, imageModelIds, enabledModelIds, maxModeModelIds, contextByModel, thinkingByModel, paramsByModel }
}

function addUnseenIds(
  current: readonly string[],
  incoming: readonly string[],
  seenIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): string[] {
  const ids = [...current]
  for (const id of visibleIds) {
    if (seenIds.has(id)) continue
    if (incoming.includes(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => right[index] === id)
}

function sameRecord(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => right[key] === left[key])
}

function sameParams(
  left: Readonly<Record<string, Readonly<Record<string, string>>>>,
  right: Readonly<Record<string, Readonly<Record<string, string>>>>,
): boolean {
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => {
    const current = left[key]
    const previous = right[key]
    return current !== undefined && previous !== undefined && sameRecord(current, previous)
  })
}

function copyUnseenRecord(
  current: Readonly<Record<string, string>>,
  incoming: Readonly<Record<string, string>>,
  seenIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): Record<string, string> {
  const next: Record<string, string> = { ...current }
  for (const id of visibleIds) {
    if (seenIds.has(id) || next[id] !== undefined) continue
    const value = incoming[id]
    if (value !== undefined) next[id] = value
  }
  return next
}

function copyUnseenParams(
  current: Readonly<Record<string, Readonly<Record<string, string>>>>,
  incoming: Readonly<Record<string, Readonly<Record<string, string>>>>,
  seenIds: ReadonlySet<string>,
  visibleIds: readonly string[],
): Record<string, Record<string, string>> {
  const next: Record<string, Record<string, string>> = {}
  for (const id of Object.keys(current)) {
    const value = current[id]
    if (value !== undefined) next[id] = { ...value }
  }
  for (const id of visibleIds) {
    if (seenIds.has(id) || next[id] !== undefined) continue
    const value = incoming[id]
    if (value !== undefined) next[id] = { ...value }
  }
  return next
}

function keepHiddenIds(current: readonly string[], previous: readonly string[], visibleIds: ReadonlySet<string>): string[] {
  const ids = [...current]
  for (const id of previous) {
    if (visibleIds.has(id) || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

function keepHiddenRecord(
  current: Readonly<Record<string, string>>,
  previous: Readonly<Record<string, string>>,
  visibleIds: ReadonlySet<string>,
): Record<string, string> {
  const next: Record<string, string> = { ...current }
  for (const id of Object.keys(previous)) {
    if (visibleIds.has(id) || next[id] !== undefined) continue
    const value = previous[id]
    if (value !== undefined) next[id] = value
  }
  return next
}

function keepHiddenParams(
  current: Readonly<Record<string, Readonly<Record<string, string>>>>,
  previous: Readonly<Record<string, Readonly<Record<string, string>>>>,
  visibleIds: ReadonlySet<string>,
): Record<string, Record<string, string>> {
  const next: Record<string, Record<string, string>> = {}
  for (const id of Object.keys(current)) {
    const value = current[id]
    if (value !== undefined) next[id] = { ...value }
  }
  for (const id of Object.keys(previous)) {
    if (visibleIds.has(id) || next[id] !== undefined) continue
    const value = previous[id]
    if (value !== undefined) next[id] = { ...value }
  }
  return next
}

interface StoredModelChoices {
  enabledModelIds: readonly string[]
  imageModelIds: readonly string[]
  contextByModel: Readonly<Record<string, string>>
  thinkingByModel: Readonly<Record<string, string>>
  paramsByModel: Readonly<Record<string, Readonly<Record<string, string>>>>
  maxModeModelIds: readonly string[]
}

/**
 * 当前目录里看不到的模型，保留它们已经保存的勾选、档位、其他参数和 Max。
 * 看得见的模型以这次草稿为准，取消勾选不会被旧值加回来。
 */
export function keepUnseenModelSettings(
  draft: CursorModelDraft,
  previous: StoredModelChoices,
  visibleIds: ReadonlySet<string>,
): CursorModelDraft {
  const imageModelIds = keepHiddenIds(draft.imageModelIds, previous.imageModelIds, visibleIds)
  const enabledModelIds = keepHiddenIds(draft.enabledModelIds, previous.enabledModelIds, visibleIds)
  const maxModeModelIds = keepHiddenIds(draft.maxModeModelIds, previous.maxModeModelIds, visibleIds)
  const contextByModel = keepHiddenRecord(draft.contextByModel, previous.contextByModel, visibleIds)
  const thinkingByModel = keepHiddenRecord(draft.thinkingByModel, previous.thinkingByModel, visibleIds)
  const paramsByModel = keepHiddenParams(draft.paramsByModel, previous.paramsByModel, visibleIds)
  const unchanged = sameIds(imageModelIds, draft.imageModelIds)
    && sameIds(enabledModelIds, draft.enabledModelIds)
    && sameIds(maxModeModelIds, draft.maxModeModelIds)
    && sameRecord(contextByModel, draft.contextByModel)
    && sameRecord(thinkingByModel, draft.thinkingByModel)
    && sameParams(paramsByModel, draft.paramsByModel)
  return unchanged
    ? draft
    : { ...draft, imageModelIds, enabledModelIds, maxModeModelIds, contextByModel, thinkingByModel, paramsByModel }
}

export function draftFromRows(rows: readonly CursorModelRowDto[]): CursorModelDraft {
  const contextByModel: Record<string, string> = {}
  const thinkingByModel: Record<string, string> = {}
  const paramsByModel: Record<string, Record<string, string>> = {}
  for (const row of rows) {
    if (row.context?.savedValue !== undefined) contextByModel[row.id] = row.context.savedValue
    if (row.thinking?.savedValue !== undefined) thinkingByModel[row.id] = row.thinking.savedValue
    const params: Record<string, string> = {}
    for (const param of row.selectionChoices ?? row.params) {
      if (param.savedValue !== undefined) params[param.id] = param.savedValue
    }
    if (Object.keys(params).length > 0) paramsByModel[row.id] = params
  }
  return {
    enabledModelIds: rows.filter(row => row.enabled).map(row => row.id),
    contextByModel,
    thinkingByModel,
    paramsByModel,
    maxModeModelIds: rows.filter(row => row.maxEnabled).map(row => row.id),
    imageModelIds: rows.filter(row => row.imageEnabled).map(row => row.id),
  }
}

function sortedRecord(value: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of Object.keys(value).sort()) {
    const entry = value[key]
    if (entry !== undefined) result[key] = entry
  }
  return result
}

/** 草稿比较不看键的顺序。 */
export function sameDraft(left: CursorModelDraft, right: CursorModelDraft): boolean {
  const canonical = (draft: CursorModelDraft): string => JSON.stringify({
    enabledModelIds: [...draft.enabledModelIds].sort(),
    contextByModel: sortedRecord(draft.contextByModel),
    thinkingByModel: sortedRecord(draft.thinkingByModel),
    paramsByModel: Object.fromEntries(Object.keys(draft.paramsByModel).sort().flatMap(key => {
      const value = draft.paramsByModel[key]
      return value === undefined ? [] : [[key, sortedRecord(value)]]
    })),
    maxModeModelIds: [...draft.maxModeModelIds].sort(),
    imageModelIds: [...draft.imageModelIds].sort(),
  })
  return canonical(left) === canonical(right)
}
