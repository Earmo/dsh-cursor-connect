/** Cordis 4.2 用符号保存根上下文，旧版通过同名属性提供。 */
import { Context } from '@deepseek-ai/cordis'

/** 让跨激活的凭据队列和进程配额始终由同一宿主管理。 */
export function hostRoot(ctx: Context): Context | undefined {
  const root = typeof Context.root === 'symbol' ? ctx[Context.root] : undefined
  return root ?? (ctx as Context & { root?: Context }).root
}
