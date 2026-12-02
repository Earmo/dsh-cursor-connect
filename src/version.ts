/**
 * 版本和包名在构建时注入。发布包只有 lib/，运行时不再读 package.json。
 *
 * @module dsh-cursor-connect/version
 */

declare const __DSH_CURSOR_VERSION__: string
declare const __DSH_CURSOR_PACKAGE_NAME__: string

export const CURSOR_CONNECT_VERSION: string =
  typeof __DSH_CURSOR_VERSION__ === 'string' && __DSH_CURSOR_VERSION__ !== ''
    ? __DSH_CURSOR_VERSION__
    : '0.0.0-dev'

export const CURSOR_PACKAGE_NAME: string =
  typeof __DSH_CURSOR_PACKAGE_NAME__ === 'string' && __DSH_CURSOR_PACKAGE_NAME__ !== ''
    ? __DSH_CURSOR_PACKAGE_NAME__
    : 'dsh-cursor-connect'
