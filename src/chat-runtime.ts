/**
 * 对话运行时的替身边界。
 *
 * 生产实现在 sdk-runtime，测试从这里注入假 agent。
 * 本文件不引用 SDK 包，命令行入口可以继续不装宿主 peer。
 *
 * @module dsh-cursor-connect/chat-runtime
 */

import type { BridgeCallbackTool } from './mcp-bridge.ts'

/** 一次列模型得到的条目。变体上的 isDefault 是该模型自己的默认配置。 */
export interface CursorListedModel {
  id: string
  displayName?: string
  parameters?: readonly CursorModelParameter[]
  variants?: readonly CursorModelVariant[]
}

export interface CursorModelParameterValue {
  value: string
  displayName?: string
}

export interface CursorModelParameter {
  id: string
  displayName?: string
  values: readonly CursorModelParameterValue[]
}

export interface CursorModelVariant {
  isDefault?: boolean
  /** 这个变体只能在 Max 模式下运行。 */
  isMaxMode?: boolean
  params: readonly { id: string, value: string }[]
}

/** 创建本地 agent 时交给 SDK 的模型选择。没声明的字段不传。 */
export interface CursorModelSelection {
  id: string
  params?: readonly { id: string, value: string }[]
  maxMode?: boolean
  /** 用户点名要的参数因为会打开 Max 而没有按原样发出。对话应拒绝，不能静默改成另一套。 */
  omittedParamIds?: readonly string[]
  /** 显式思考档与其他仅由变体提供的参数没有匹配组合。 */
  unmatchedThinkingCombination?: true
}

/** SDK 用量。缓存读取是输入的子集，不另加进输入。 */
export interface CursorUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  /** 输出中的推理用量。SDK 未上报时缺省。 */
  reasoningTokens?: number
}


/** 已经从 SDK 事件收成 shim 能翻译的几种。 */
export type CursorStreamEvent =
  | { type: 'thinking', text: string }
  | { type: 'assistant', text: string }
  | { type: 'usage', usage: CursorUsage }
  | { type: 'status', status: string, message?: string }
  /** 正常摘要允许本次运行交回工具结果。降级裁剪可能丢失信息，必须从宿主历史重建。 */
  | { type: 'summary', fallback?: true }

export interface CursorRunResult {
  status: string
  errorName?: string
  errorStatus?: number
  errorCode?: string
  errorMessage?: string
  usage?: CursorUsage
}

/** 一轮发送。取消后流应当结束，wait 给出取消或错误。 */
export interface CursorRunHandle {
  /** 本次发送中已完成的模型调用累计值。等待工具时普通流可能仍然挂起。 */
  modelUsage?(): Readonly<CursorUsage> | undefined
  /** 每段结束时消费一次。仅在多次调用的明细与该段总量吻合时提供末次调用样本。 */
  takeLastCallUsage?(inputTokens: number, outputTokens: number): Readonly<CursorUsage> | undefined
  stream(): AsyncIterable<CursorStreamEvent>
  cancel(): Promise<void>
  wait(): Promise<CursorRunResult>
}

/** 最新一条用户消息里的一张图。data 是 base64 正文，不含 data URL 前缀。 */
export interface CursorPromptImage {
  url?: string
  data?: string
  mimeType?: string
}

/** 发给本地 agent 的一轮内容。没有图片时可以只传字符串。 */
export interface CursorPrompt {
  text: string
  images?: readonly CursorPromptImage[]
}

/**
 * 本地 agent 不接受 URL 图片，只有带 data 和 mimeType 的图能交给 SDK。
 * 云端 agent 才支持 URL，这里固定用本地 runtime。
 */
export function hasUnsupportedLocalImage(images: readonly CursorPromptImage[]): boolean {
  return images.some(image => image.data === undefined || image.mimeType === undefined)
}

/** 交给本地 agent 的一个回环 MCP 端点。 */
export interface CursorMcpEndpoint {
  url: string
}

/**
 * 一个本地 agent。一次工具回交会把它留到结果回来之后。
 * 成功答完后 shim 会把它留在会话池里复用，直到重建、空闲释放或卸载时调用 close。
 * close 必须释放工作目录。
 */
export interface CursorLocalAgent {
  send(prompt: string | CursorPrompt, localTools?: readonly BridgeCallbackTool[]): Promise<CursorRunHandle>
  close(): void
}

/** shim 依赖的运行时。测试替换整个对象。 */
export interface CursorChatRuntime {
  /** 运行时能够通过进程内回调等待 DSH 的长工具。其余运行时沿用 HTTP。 */
  readonly supportsLocalTools?: boolean
  listCatalog(apiKey: string): Promise<readonly CursorListedModel[]>
  createLocalAgent(input: {
    apiKey: string
    model: CursorModelSelection
    /** 有工具回交时带上回环 MCP。没有这条字段就不登记 MCP 服务。 */
    mcpServers?: Readonly<Record<string, CursorMcpEndpoint>>
  }): Promise<CursorLocalAgent>
}
