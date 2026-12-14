/**
 * 旧版 DSH 没有模块样式服务。仅替换本插件的同名样式，卸载不影响新实例。
 *
 * @module dsh-cursor-connect/client/style-injector
 */

import { CURSOR_PACKAGE_NAME } from '../version.ts'

export const PLUGIN_STYLE_OWNER: string = CURSOR_PACKAGE_NAME

export function installPluginStyle(cssId: string, css: string): () => void {
  if (typeof document === 'undefined') return () => {}
  const existing = document.querySelector(`style[data-plugin="${PLUGIN_STYLE_OWNER}"][data-plugin-css="${cssId}"]`)
  const styleTag = document.createElement('style')
  styleTag.dataset.plugin = PLUGIN_STYLE_OWNER
  styleTag.dataset.pluginCss = cssId
  styleTag.textContent = css
  if (existing === null) document.head.appendChild(styleTag)
  else existing.replaceWith(styleTag)
  return () => { styleTag.remove() }
}
