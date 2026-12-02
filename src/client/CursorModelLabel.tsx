/**
 * 模型选择器里的一行标签。
 *
 * single 槽只有一个赢家。本插件占到这一格时，cursor 的行自己画名字和胶囊；
 * 其他 provider 的行交给槽位账本里的下一个注册者。交不出去时画名字和该模型自带的胶囊。
 *
 * @module dsh-cursor-connect/client/CursorModelLabel
 */

import { createContext, useContext, type ReactElement, type ReactNode } from 'react'
import { ForeignModelLabel } from './host-badge.tsx'
import type { Translate } from './locales.ts'

/** 和宿主登记的 provider id 相同。不能从 adapter 引进来，那个文件依赖宿主包。 */
const CURSOR_LABEL_PROVIDER = 'cursor'

export const CURSOR_MODEL_LABEL_SLOT = 'conversation.input.model.label'

/**
 * single 槽按升序取第一条，同优先级的第二次注册会抛错。
 * 保留 -103，与 Qoder 的 -101、Trae 的 -102 分开。
 * 其他组件可能先渲染；目录同时提供 model.badge，Cursor 胶囊不依赖本组件取得槽位。
 */
export const CURSOR_MODEL_LABEL_PRIORITY = -103

/** 委托被交还时用来停住互相调用。大于 0 就改画名字和原胶囊。 */
const DELEGATION_DEPTH = createContext(0)

export interface CursorModelLabelProps {
  provider: { id: string }
  model: { id: string, name: string, badge?: unknown }
  placement: string
  selected?: boolean
  t?: Translate
}

export interface ModelLabelEntry {
  component?: unknown
  locale?: string
}

export interface CursorModelLabelSlots {
  entries(key: string): readonly ModelLabelEntry[]
  bindLocale?: (namespace: string) => Translate
}

export function createCursorModelLabel(
  slots: CursorModelLabelSlots,
): (props: CursorModelLabelProps) => ReactElement {
  const CursorModelLabel = (props: CursorModelLabelProps): ReactElement => {
    const { provider, model, placement, selected, t } = props
    const depth = useContext(DELEGATION_DEPTH)
    if (provider.id !== CURSOR_LABEL_PROVIDER) {
      const entries = slots.entries(CURSOR_MODEL_LABEL_SLOT)
        .filter(entry => entry.component !== CursorModelLabel && typeof entry.component === 'function')
      const owned = entries.find(entry => entry.locale === provider.id || entry.locale?.endsWith(`.${provider.id}`) === true)
      const other = owned ?? entries[0]
      if (depth > 0 || other === undefined || slots.bindLocale === undefined) {
        return <ForeignModelLabel model={model} placement={placement} t={t} />
      }
      const Other = other.component as (next: CursorModelLabelProps) => ReactNode
      let otherT: Translate | undefined
      if (other.locale !== undefined && other.locale !== '') {
        try {
          otherT = slots.bindLocale(other.locale)
        } catch {
          return <ForeignModelLabel model={model} placement={placement} t={t} />
        }
      }
      return (
        <DELEGATION_DEPTH.Provider value={depth + 1}>
          <Other
            provider={provider}
            model={model}
            placement={placement}
            {...selected === undefined ? {} : { selected }}
            {...otherT === undefined ? {} : { t: otherT }}
          />
        </DELEGATION_DEPTH.Provider>
      )
    }
    return (
      <span className="dsm-cursor-model-label">
        <span>{model.name}</span>
        <span className="dsm-cursor-model-capsule">{t?.('model.capsule') ?? 'Cursor'}</span>
      </span>
    )
  }
  return CursorModelLabel
}
