/**
 * 模型标签槽要注册几条。
 *
 * single 槽全插件抢一格，赢家要替所有行画标签。keyed 槽按 provider id 分格，
 * 本插件只画 cursor 那一格。list / chain 要的选项这里没有，所以不注册。
 *
 * @module dsh-cursor-connect/client/model-label-seat
 */

export type ModelLabelSeatKind = 'single' | 'list' | 'keyed' | 'chain'

export interface ModelLabelSeat {
  name: string
  priority: number
  key?: string
}

export function declaredSlotKind(slots: unknown, key: string): ModelLabelSeatKind | undefined {
  const face = slots as { spec?: (slotKey: string) => { kind?: unknown } | undefined } | undefined
  if (face === undefined || typeof face.spec !== 'function') return undefined
  try {
    const kind = face.spec(key)?.kind
    if (kind === 'single' || kind === 'list' || kind === 'keyed' || kind === 'chain') return kind
  } catch {
    // 槽位服务还没就绪时，按 single 的历史形状注册。
  }
  return undefined
}

export function modelLabelSeats(params: {
  name: string
  kind: ModelLabelSeatKind | undefined
  providerIds: readonly string[]
  priority: number
}): ModelLabelSeat[] {
  const { name, kind, providerIds, priority } = params
  if (kind === 'list' || kind === 'chain') return []
  if (kind === 'keyed' && providerIds.length > 0) {
    return providerIds.map(id => ({ name, key: id, priority }))
  }
  return [{ name, priority }]
}

/** 任一格注册失败就按相反顺序放开已经占上的格。 */
export function registerModelLabelSeats(
  seats: readonly ModelLabelSeat[],
  register: (seat: ModelLabelSeat) => () => void,
): () => void {
  const claimed: Array<() => void> = []
  try {
    for (const seat of seats) claimed.push(register(seat))
  } catch (error: unknown) {
    for (const dispose of [...claimed].reverse()) {
      try { dispose() } catch {
        // 回滚时这一格可能已经放开。
      }
    }
    throw error
  }
  return () => {
    for (const dispose of [...claimed].reverse()) {
      try { dispose() } catch {
        // 卸载时重复放开不算失败。
      }
    }
  }
}
