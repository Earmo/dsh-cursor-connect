/**
 * 把本插件的样式挂到 document 上，并在重建时刷新同一张表。
 *
 * `data-plugin` 用包名：宿主按包名清理样式。用入口 id 会留下旧表。
 *
 * @module dsh-cursor-connect/client/style-injector
 */

import { CURSOR_PACKAGE_NAME } from '../version.ts'

export const PLUGIN_STYLE_OWNER: string = CURSOR_PACKAGE_NAME

export function installPluginStyle(cssId: string, css: string): void {
  if (typeof document === 'undefined') return
  const existing = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${cssId}"]`)
  if (existing !== null) {
    existing.textContent = css
    existing.dataset.plugin = PLUGIN_STYLE_OWNER
    return
  }
  const styleTag = document.createElement('style')
  styleTag.dataset.plugin = PLUGIN_STYLE_OWNER
  styleTag.dataset.pluginCss = cssId
  styleTag.textContent = css
  document.head.appendChild(styleTag)
}
