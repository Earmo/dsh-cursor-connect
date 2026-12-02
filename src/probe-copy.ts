/**
 * 探测结果的固定句子。命令行和设置卡片共用这一份，避免两边各写各的。
 *
 * @module dsh-cursor-connect/probe-copy
 */

import type { CursorProbeKind } from './status-paths.ts'

export type ProbeLanguage = 'zh' | 'en'

/** 版本号缺失时填进「SDK …」的那个词。 */
export function missingSdkVersion(language: ProbeLanguage): string {
  return language === 'zh' ? '未安装' : 'not installed'
}

const PROBE_SENTENCES: Record<ProbeLanguage, Record<Exclude<CursorProbeKind, 'ok'>, string> & {
  ok: (version: string, count: number) => string
}> = {
  zh: {
    ok: (version, count) => `连通正常。SDK ${version}，可用模型 ${count} 个。`,
    'invalid-key': 'Key 无效。请到 Cursor Dashboard 重新生成 API Key。',
    network: '网络不可达。请稍后再试。',
    permission: '当前 Cursor 账号或团队设置不允许使用 SDK。',
    'missing-key': '未配置',
    other: '探测失败。请检查本机 SDK 是否安装。',
  },
  en: {
    ok: (version, count) => `Connected. SDK ${version}, ${count} models available.`,
    'invalid-key': 'Key is invalid. Create a new API key in the Cursor Dashboard.',
    network: 'Network is unreachable. Try again later.',
    permission: 'The Cursor account or team settings do not allow SDK access.',
    'missing-key': 'Not configured',
    other: 'Check failed. Confirm the SDK is installed.',
  },
}

export function probeSentence(
  kind: CursorProbeKind,
  language: ProbeLanguage,
  detail?: { sdkVersion?: string | null, modelCount?: number },
): string {
  const version = detail?.sdkVersion && detail.sdkVersion !== ''
    ? detail.sdkVersion
    : missingSdkVersion(language)
  const count = detail?.modelCount ?? 0
  const sentences = PROBE_SENTENCES[language]
  if (kind === 'ok') return sentences.ok(version, count)
  return sentences[kind]
}
