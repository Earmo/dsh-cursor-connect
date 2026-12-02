/**
 * 交不出去的外来模型行：名字加上该模型自带的胶囊。
 *
 * 触发器里胶囊在名字前，菜单里在名字后，和宿主没人占槽时的 fallback 一致。
 * 读不懂的 badge 只画名字，不抛错。
 *
 * @module dsh-cursor-connect/client/host-badge
 */

import type { ReactElement } from 'react'
import type { Translate } from './locales.ts'

export type HostBadgeTone = 'neutral' | 'info' | 'success' | 'warning'

export interface HostModelBadge {
  text: string | Record<string, string>
  tone: HostBadgeTone
}

const HOST_BADGE_TONES: Record<HostBadgeTone, { color: string, background: string }> = {
  neutral: {
    color: 'var(--dsw-alias-label-secondary)',
    background: 'var(--dsw-alias-bg-module-platform)',
  },
  info: {
    color: 'var(--dsw-alias-state-business-primary)',
    background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent)',
  },
  success: {
    color: 'var(--dsw-alias-state-success-primary)',
    background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)',
  },
  warning: {
    color: 'var(--dsw-alias-state-warn-primary)',
    background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
  },
}

export function hostLanguage(t: Translate | undefined): string {
  const marker = t?.('locale.id')
  if (marker === 'zh' || marker === 'en') return marker
  return 'en'
}

export function resolveHostBadgeText(text: unknown, language: string): string | undefined {
  if (typeof text === 'string') return text.trim() === '' ? undefined : text
  if (text === null || typeof text !== 'object' || Array.isArray(text)) return undefined
  const table = text as Record<string, unknown>
  const read = (key: string): string | undefined => {
    const value = table[key]
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  }
  const lower = language.toLowerCase()
  const base = lower.split('-')[0] ?? ''
  return read(lower) ?? (base === '' ? undefined : read(base)) ?? read('en')
}

export function drawableHostBadge(
  badge: unknown,
  language: string,
): { badge: HostModelBadge, label: string } | undefined {
  if (badge === null || typeof badge !== 'object' || Array.isArray(badge)) return undefined
  const candidate = badge as Partial<HostModelBadge>
  const label = resolveHostBadgeText(candidate.text, language)
  if (label === undefined) return undefined
  const tone = candidate.tone === 'info' || candidate.tone === 'success' || candidate.tone === 'warning' || candidate.tone === 'neutral'
    ? candidate.tone
    : 'neutral'
  return { badge: { text: candidate.text as HostModelBadge['text'], tone }, label }
}

export function HostBadgeChip(props: { badge: HostModelBadge, label: string }): ReactElement {
  const paint = HOST_BADGE_TONES[props.badge.tone]
  return (
    <span className="dsm-cursor-model-host-badge" style={{ color: paint.color, background: paint.background }}>
      {props.label}
    </span>
  )
}

export function ForeignModelLabel(props: {
  model: { name: string, badge?: unknown }
  placement: string
  t?: Translate | undefined
}): ReactElement {
  const name = props.model.name
  const drawable = drawableHostBadge(props.model.badge, hostLanguage(props.t))
  if (drawable === undefined) return <span>{name}</span>
  const chip = <HostBadgeChip badge={drawable.badge} label={drawable.label} />
  return props.placement === 'trigger'
    ? <span>{chip} {name}</span>
    : <span>{name} {chip}</span>
}
