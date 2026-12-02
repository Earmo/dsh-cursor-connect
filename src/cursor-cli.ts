/**
 * 定位本机 Cursor CLI 的 Node 入口，不启动进程。
 *
 * 委派会把 Key 交给入口，只从默认安装中识别支持内存凭据存储的版本。
 * 诊断只报告有或没有，不输出安装路径。
 *
 * @module dsh-cursor-connect/cursor-cli
 */

import type { Stats } from 'node:fs'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const VERSION_DIR = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2}-\d{2}-\d{2}))?-[a-f0-9]+$/
const CURSOR_RUNTIME_PACKAGE = '@anysphere/agent-cli-runtime'
// 已核对的安装包在该变量的选择分支中显式返回 memory；仅有环境变量名不能证明支持。
const MEMORY_STORE_SELECTOR = /\bAGENT_CLI_CREDENTIAL_STORE\s*;\s*return\b[^;{}]{0,140}["']memory["']\s*===\s*[$\w]+\s*\?\s*["']memory["']/u
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_ENTRY_BYTES = 32 * 1024 * 1024

function versionSortKey(name: string): string | undefined {
  const match = VERSION_DIR.exec(name)
  if (match === null) return undefined
  const [, year, month, day, clock = '00-00-00'] = match
  if (year === undefined || month === undefined || day === undefined) return undefined
  const timestamp = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${clock.replaceAll('-', ':')}.000Z`
  const date = new Date(timestamp)
  // Date 会将 2 月 30 日或 24:00 等输入进位；往返时必须保持原值。
  if (Number.isNaN(date.getTime()) || date.toISOString() !== timestamp) return undefined
  return `${timestamp}-${name}`
}

async function metadataOf(path: string, signal?: AbortSignal): Promise<Stats | undefined> {
  signal?.throwIfAborted()
  try {
    const metadata = await lstat(path)
    signal?.throwIfAborted()
    return metadata
  } catch {
    signal?.throwIfAborted()
    // 路径不存在或不可读时不视为候选，不转发系统路径。
    return undefined
  }
}

async function readRegularFile(path: string, limit: number, signal?: AbortSignal): Promise<string | undefined> {
  const metadata = await metadataOf(path, signal)
  if (metadata?.isFile() !== true || metadata.size > limit) return undefined
  return readFile(path, { encoding: 'utf8', signal })
}

async function supportedEntry(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  if ((await metadataOf(dir, signal))?.isDirectory() !== true) return undefined
  try {
    const raw = await readRegularFile(join(dir, 'package.json'), MAX_MANIFEST_BYTES, signal)
    if (raw === undefined) return undefined
    const manifest: unknown = JSON.parse(raw)
    if (typeof manifest !== 'object' || manifest === null || !('name' in manifest)
      || manifest.name !== CURSOR_RUNTIME_PACKAGE) return undefined
    const entry = join(dir, 'index.js')
    const source = await readRegularFile(entry, MAX_ENTRY_BYTES, signal)
    signal?.throwIfAborted()
    return source !== undefined && MEMORY_STORE_SELECTOR.test(source) ? entry : undefined
  } catch {
    signal?.throwIfAborted()
    // 不完整的安装包无法确认凭据隔离能力。
    return undefined
  }
}

/** 仅扫描默认安装目录，不因 PATH 或链接指向任意脚本而交出 Key。 */
export async function locateCursorCliEntry(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted()
  const windows = process.platform === 'win32'
  const base = (windows ? env.LOCALAPPDATA : env.HOME)?.trim()
  if (base === undefined || !isAbsolute(base)) return undefined
  let install: string
  try {
    install = await realpath(base)
    for (const part of windows ? ['cursor-agent'] : ['.local', 'share', 'cursor-agent']) {
      install = join(install, part)
      // 默认目录内也不能经符号链接或 Windows 目录联接跳到别处。
      if ((await metadataOf(install, signal))?.isDirectory() !== true) return undefined
    }
  } catch {
    signal?.throwIfAborted()
    return undefined
  }

  const direct = await supportedEntry(install, signal)
  if (direct !== undefined) return direct
  const versions = join(install, 'versions')
  if ((await metadataOf(versions, signal))?.isDirectory() !== true) return undefined
  try {
    const names = await readdir(versions)
    signal?.throwIfAborted()
    const candidates = names.flatMap(name => {
      const sortKey = versionSortKey(name)
      return sortKey === undefined ? [] : [{ name, sortKey }]
    }).sort((left, right) => right.sortKey.localeCompare(left.sortKey))
    for (const { name } of candidates) {
      const entry = await supportedEntry(join(versions, name), signal)
      if (entry !== undefined) return entry
    }
  } catch {
    signal?.throwIfAborted()
    // 版本列表已变更或不可读取时不启动。
  }
  return undefined
}

/** 诊断与委派采用同一入口要求，不启动进程或测试权限档。 */
export async function cursorCliAvailable(env: Readonly<NodeJS.ProcessEnv> = process.env): Promise<boolean> {
  return (await locateCursorCliEntry(env)) !== undefined
}
