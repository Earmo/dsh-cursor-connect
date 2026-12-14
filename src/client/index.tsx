/**
 * 浏览器端：在设置页注册一张 Cursor 卡片。
 *
 * @module dsh-cursor-connect/client
 */

import type { ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { CursorApprovalStop, type ApprovalStopAction } from './CursorApprovalStop.tsx'
import { CursorSettingsCard } from './CursorSettingsCard.tsx'
import {
  CURSOR_MODEL_LABEL_PRIORITY,
  CURSOR_MODEL_LABEL_SLOT,
  createCursorModelLabel,
} from './CursorModelLabel.tsx'
import type { CursorModelLabelSlots } from './CursorModelLabel.tsx'
import { cursorLocales } from './locales.ts'
import { declaredSlotKind, modelLabelSeats, registerModelLabelSeats } from './model-label-seat.ts'
import type { CursorSettingsKey, Translate } from './locales.ts'
import type { CursorSettingsScope } from './settings-write.ts'
import { installPluginStyle } from './style-injector.ts'
import { CURSOR_CARD_CSS } from './styles.ts'
import { CURSOR_SETTINGS_NAMESPACES, CURSOR_SETTINGS_NS } from '../status-paths.ts'

export const name = 'dsh-cursor-connect-client'

export const inject = ['slots', 'locale']

/** DSH 0.3 的渲染器按模块管理样式安装、隔离和卸载。 */
export const stylesheets = { 'card.css': { text: () => CURSOR_CARD_CSS } }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'settings.cursor': CursorSettingsKey
  }
}

interface CursorSectionProps {
  t: Translate
  settingsScope?: CursorSettingsScope
}

interface SettingsSectionOptions {
  name: 'settings.section'
  id: string
  order: number
  label: () => string
  locale: string
  inject: () => CursorSectionProps
}

const APPROVAL_STOP_SLOT = 'conversation.session.header.utilities'

interface ApprovalStopSlotOptions {
  name: typeof APPROVAL_STOP_SLOT
  id: string
  locale: string
  inject: (sessionId: string) => ApprovalStopAction
}

interface ConfigFormsLike {
  whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void
  get(ns: string): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isCallable(value: unknown): value is (...args: readonly unknown[]) => unknown {
  return typeof value === 'function'
}

function readScope(value: unknown): CursorSettingsScope | undefined {
  if (!isRecord(value)) return undefined
  const set = value.set
  const unset = value.unset
  if (!isCallable(set) || !isCallable(unset)) return undefined
  return {
    async set(field, next) {
      const accepted = await set.call(value, field, next)
      return accepted === false ? false : undefined
    },
    async unset(field) {
      const accepted = await unset.call(value, field)
      return accepted === false ? false : undefined
    },
  }
}

interface CursorSlots {
  inject(name: string, factory: () => (() => void) | void): (() => void) | void
  register(options: SettingsSectionOptions, component: (props: CursorSectionProps) => ReactElement): () => void
  register(options: ApprovalStopSlotOptions, component: typeof CursorApprovalStop): () => void
}

export type CursorClientContext = Context & {
  slots: CursorSlots
}

const SETTINGS_NAMESPACE = 'settings.cursor'

function readConfigForms(ctx: CursorClientContext): ConfigFormsLike | undefined {
  const forms: unknown = ctx.get('configForms')
  if (!isRecord(forms)) return undefined
  const whileServed = forms.whileServed
  const get = forms.get
  if (!isCallable(whileServed) || !isCallable(get)) return undefined
  return {
    whileServed(namespaces, register) {
      const unsubscribe = whileServed.call(forms, namespaces, register)
      if (!isCallable(unsubscribe)) return () => {}
      return () => { unsubscribe() }
    },
    get(ns) {
      return get.call(forms, ns)
    },
  }
}

async function cancelConversation(ctx: CursorClientContext, sessionId: string): Promise<boolean> {
  const sessions: unknown = ctx.get('sessions')
  if (!isRecord(sessions) || !isCallable(sessions.scope)) return false
  const scope = sessions.scope(sessionId)
  if (!isRecord(scope) || !isCallable(scope.get)) return false
  const conversation = scope.get('conversation')
  if (!isRecord(conversation) || !isCallable(conversation.cancel)) return false
  const result = await conversation.cancel()
  // 0.3 的 conversation.cancel 成功时无返回值，失败时抛错。旧版返回操作结果。
  return result === undefined || (isRecord(result) && result.ok === true)
}

export function apply(ctx: CursorClientContext): void {
  try {
    const modules: unknown = ctx.get('modules')
    if (!isRecord(modules) || !isCallable(modules.subscribeModules) || !isCallable(modules.activeRecords)) {
      ctx.effect(() => installPluginStyle('card', CURSOR_CARD_CSS), 'dsh-cursor-connect: legacy styles')
    }
    ctx.effect(
      () => ctx.locale.register(SETTINGS_NAMESPACE, cursorLocales),
      'dsh-cursor-connect: settings copy',
    )
    const t = ctx.locale.bind(SETTINGS_NAMESPACE)
    let settingsScope: CursorSettingsScope | undefined
    let disposeSection: (() => void) | undefined
    let sectionActive = true

    const registerSection = (): void => {
      disposeSection?.()
      disposeSection = undefined
      if (!sectionActive) return
      const registered = ctx.slots.inject('settings.section', () => {
        return ctx.slots.register({
          name: 'settings.section',
          id: CURSOR_SETTINGS_NS,
          order: 30,
          label: () => t('section.label'),
          locale: SETTINGS_NAMESPACE,
          inject: () => settingsScope === undefined ? { t } : { t, settingsScope },
        }, CursorSettingsCard)
      })
      disposeSection = typeof registered === 'function' ? registered : undefined
    }

    const forms = readConfigForms(ctx)
    if (forms !== undefined) {
      const scopes = new Map<string, CursorSettingsScope>()
      const refreshScope = (): void => {
        const ns = CURSOR_SETTINGS_NAMESPACES.find(candidate => scopes.has(candidate))
        const next = ns === undefined ? undefined : scopes.get(ns)
        if (settingsScope === next) return
        settingsScope = next
        registerSection()
      }
      // whileServed 只在是否匹配发生变化时回调；分别订阅才能识别直接切换别名。
      for (const namespace of CURSOR_SETTINGS_NAMESPACES) {
        ctx.effect(() => forms.whileServed([namespace], () => {
          const scope = readScope(forms.get(namespace))
          if (scope === undefined) return () => {}
          scopes.set(namespace, scope)
          refreshScope()
          return () => {
            scopes.delete(namespace)
            refreshScope()
          }
        }), 'dsh-cursor-connect: settings scope')
      }
    }
    ctx.effect(() => {
      registerSection()
      return () => {
        sectionActive = false
        disposeSection?.()
        disposeSection = undefined
      }
    }, 'dsh-cursor-connect: settings section')
    ctx.effect(() => {
      const dispose = ctx.slots.inject(APPROVAL_STOP_SLOT, () => ctx.slots.register({
        name: APPROVAL_STOP_SLOT,
        id: 'dsh-cursor-connect-approval-stop',
        locale: SETTINGS_NAMESPACE,
        inject: sessionId => ({ t, cancel: () => cancelConversation(ctx, sessionId) }),
      }, CursorApprovalStop))
      return typeof dispose === 'function' ? dispose : () => {}
    }, 'dsh-cursor-connect: approval stop')
    ctx.effect(() => {
      try {
        const labelSlots = ctx.slots as unknown as CursorModelLabelSlots
        const label = createCursorModelLabel({
          entries: key => labelSlots.entries(key),
          // 委托时绑定对方注册的语言，不能用本插件的 t，也不能从 slots 上猜。
          bindLocale: namespace => ctx.locale.bind(namespace),
        })
        const registered = ctx.slots.inject(CURSOR_MODEL_LABEL_SLOT, () => {
          const registry = ctx.slots as unknown as {
            register(options: { name: string, priority: number, locale: string, key?: string }, component: unknown): () => void
          }
          const seats = modelLabelSeats({
            name: CURSOR_MODEL_LABEL_SLOT,
            kind: declaredSlotKind(ctx.slots, CURSOR_MODEL_LABEL_SLOT),
            providerIds: ['cursor'],
            priority: CURSOR_MODEL_LABEL_PRIORITY,
          })
          return registerModelLabelSeats(seats, seat => registry.register({
            name: seat.name,
            priority: seat.priority,
            locale: SETTINGS_NAMESPACE,
            ...seat.key === undefined ? {} : { key: seat.key },
          }, label))
        })
        return typeof registered === 'function' ? registered : () => {}
      } catch (error: unknown) {
        console.error('[dsh-cursor-connect] model label slot failed to register', error)
        return () => {}
      }
    }, 'dsh-cursor-connect: model label')
  } catch (error: unknown) {
    console.error('[dsh-cursor-connect] settings section failed to register', error)
  }
}
