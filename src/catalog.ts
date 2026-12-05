/**
 * 内存里的 Cursor 模型目录。
 *
 * 卡片看到全部可见模型。运行时目录只含已勾选的模型。
 * 还没保存过勾选时，只启用 id 为 default 的模型。刷新失败保留上一次的列表。
 *
 * @module dsh-cursor-connect/catalog
 */

import type { CursorChatRuntime, CursorListedModel, CursorModelSelection } from './chat-runtime.ts'
import {
  buildSelection,
  DEFAULT_CONTEXT_TOKENS,
  emptyModelSettings,
  isRouterModelId,
  modelsDto,
  resolvedContextTokens,
  runtimeModels,
} from './model-derive.ts'
import type { CursorModelSettings, RuntimeModel } from './model-derive.ts'
import type { CursorModelsDto, CursorModelsKind } from './status-paths.ts'

export {
  contextTokensOf,
  DEFAULT_CONTEXT_TOKENS,
  selectDefaultModel,
} from './model-derive.ts'
export type { CursorModelSettings } from './model-derive.ts'

export type CatalogModel = RuntimeModel

/** 输出能力的广告上限。SDK 没有单独的输出参数。 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 128_000

/** 给适配器广告的输出上限，不超过该模型的上下文。 */
export function maxOutputTokens(contextTokens: number): number {
  return Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.max(1, contextTokens))
}

/**
 * 当前目录和用户保存的选择。
 * 刷新失败时保留上一次成功的列表。
 */
export class CursorCatalog {
  private listed: CursorListedModel[] = []
  private selection: CursorModelSettings = emptyModelSettings()
  private readSettings: (() => CursorModelSettings) | undefined
  private generation = 0

  /**
   * 没安装实时读取时的设置快照。
   * 生产环境装了 useLiveSettings 之后，选择器读的是 config，不读这份快照。
   */
  setSettings(settings: CursorModelSettings): void {
    this.selection = settings
  }

  /**
   * 每次读目录都重新取设置。
   * 宿主可以原位更新 volatile 引用，选择器不能停在启动时的那一份。
   */
  useLiveSettings(read: () => CursorModelSettings): void {
    this.readSettings = read
  }

  currentSettings(): CursorModelSettings {
    return this.readSettings?.() ?? this.selection
  }

  /** 运行时目录：只含已勾选模型。 */
  current(): readonly CatalogModel[] {
    return runtimeModels(this.listed, this.currentSettings())
  }

  toDto(kind: CursorModelsKind): CursorModelsDto {
    return modelsDto(this.listed, this.currentSettings(), kind)
  }

  listedCount(): number {
    return this.listed.length
  }

  supportsImages(modelId: string): boolean {
    return this.current().some(model => model.id === modelId && model.supportsImages === true)
  }

  contextTokens(modelId: string): number {
    const model = this.listed.find(item => item.id === modelId)
    if (model === undefined) return DEFAULT_CONTEXT_TOKENS
    return resolvedContextTokens(model, this.currentSettings())
  }

  selectionFor(modelId: string, reasoningEffort?: string): CursorModelSelection {
    return this.prepareSelection(modelId)(reasoningEffort)
  }

  /** 捕获本次调用的目录与设置，延后收到会话档位时仍在同一组合中解析。 */
  prepareSelection(modelId: string): (reasoningEffort?: string) => CursorModelSelection {
    const model = this.listed.find(item => item.id === modelId)
    const settings = this.currentSettings()
    return reasoningEffort => model === undefined || isRouterModelId(model.id)
      ? { id: modelId }
      : buildSelection(model, settings, reasoningEffort)
  }

  /** Key 被清除后目录不再对外提供模型。进行中的刷新也不会再写回。 */
  clear(): void {
    this.generation += 1
    this.listed = []
  }

  /**
   * 用当前 Key 拉一次完整目录。
   * 失败时不改已有条目，把错误交给调用方归类。
   */
  async refresh(apiKey: string, runtime: CursorChatRuntime, isCurrent?: () => Promise<boolean>): Promise<void> {
    const generation = this.generation + 1
    this.generation = generation
    const listed = await runtime.listCatalog(apiKey)
    if (isCurrent !== undefined && !await isCurrent()) return
    if (generation !== this.generation) return
    this.listed = listed.filter(model => model.id.trim() !== '' && !isRouterModelId(model.id))
  }
}
