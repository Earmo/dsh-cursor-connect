/**
 * 校验委派的启动目录。限制 cwd 的选择，不能代替 Cursor CLI 自身的文件和命令权限。
 */
import { mkdtemp, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { resolveDshHome } from './credentials.ts'

const SENSITIVE_NAMES = new Set(['.ssh', '.gnupg', '.aws', '.cursor', '.dsh'])

interface DirectoryRequest {
  explicit: string | undefined
  session: string | undefined
  configured: string
  allowed: readonly string[]
  allowTemporary: boolean
}

/** 已校验的启动目录；仅本次新建的临时目录由调用者清理。 */
export interface DelegationDirectory {
  path: string
  temporary: boolean
}

function contains(root: string, path: string): boolean {
  const rest = relative(root, path)
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

function hasSensitiveName(path: string): boolean {
  return path.split(/[/\\]+/u).some(part => SENSITIVE_NAMES.has(part.toLowerCase()))
}

async function canonicalDirectory(
  path: string,
  home: string,
  protectedDirs: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!isAbsolute(path) || path.includes('\0') || hasSensitiveName(path)) return undefined
  try {
    const real = await realpath(path)
    signal.throwIfAborted()
    if (hasSensitiveName(real) || real === parse(real).root || relative(home, real) === '') return undefined
    if (protectedDirs.some(root => contains(root, real)) || !(await stat(real)).isDirectory()) return undefined
    return real
  } catch {
    signal.throwIfAborted()
    // 不存在、不可访问或链接无法解析时，拒绝用它启动。
    return undefined
  }
}

/** 显式参数优先；已有临时目录时只复核，不再创建目录。 */
export async function resolveDelegationDirectory(
  input: DirectoryRequest,
  signal: AbortSignal,
  existingTemporary?: string,
): Promise<DelegationDirectory | undefined> {
  signal.throwIfAborted()
  const configured = input.configured || undefined
  const selected = input.explicit ?? input.session ?? configured
  if (selected === undefined && !input.allowTemporary) return undefined
  // 用户数据目录可以通过链接配置，需与候选目录使用同一种规范路径比较。
  const home = await realpath(homedir()).catch(() => homedir())
  signal.throwIfAborted()
  const protectedDirs = await Promise.all(
    [resolveDshHome(), ...[...SENSITIVE_NAMES].map(name => join(home, name))]
      .map(path => realpath(path).catch(() => path)),
  )
  signal.throwIfAborted()
  if (selected === undefined) {
    // mkdtemp 只会在该规范路径下创建新目录；先拒绝指向受保护位置的临时根。
    const root = await canonicalDirectory(tmpdir(), home, protectedDirs, signal)
    if (root === undefined) return undefined
    signal.throwIfAborted()
    if (existingTemporary !== undefined) {
      if (relative(root, dirname(existingTemporary)) !== '') return undefined
      const checked = await canonicalDirectory(existingTemporary, home, protectedDirs, signal)
      return checked !== undefined && relative(checked, existingTemporary) === ''
        ? { path: checked, temporary: true }
        : undefined
    }
    return { path: await mkdtemp(join(root, 'cursor-delegation-')), temporary: true }
  }
  const path = await canonicalDirectory(selected, home, protectedDirs, signal)
  if (path === undefined) return undefined
  if (input.explicit !== undefined && selected !== input.session && selected !== configured) {
    const allowed = [input.session, configured, ...input.allowed]
    for (const root of allowed) {
      if (root === undefined) continue
      signal.throwIfAborted()
      const canonical = await canonicalDirectory(root, home, protectedDirs, signal)
      if (canonical !== undefined && contains(canonical, path)) return { path, temporary: false }
    }
    return undefined
  }
  return { path, temporary: false }
}
