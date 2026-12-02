import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { cursorCliAvailable, locateCursorCliEntry } from '../src/cursor-cli.ts'

function makeTestRoot(): string {
  // 与定位器的原生 realpath 一致，统一 Windows 临时目录的短名称和大小写。
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cursor-cli-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function installRoot(base: string): string {
  return process.platform === 'win32'
    ? join(base, 'cursor-agent')
    : join(base, '.local', 'share', 'cursor-agent')
}

function installEnv(base: string): NodeJS.ProcessEnv {
  return { LOCALAPPDATA: base, HOME: base, PATH: '' }
}

function writeRuntime(dir: string, output = 'export {}\n'): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@anysphere/agent-cli-runtime' }))
  // 夹具只模拟发行包的内存模式选择，执行时不调用任何凭据存储。
  writeFileSync(join(dir, 'index.js'), 'function fixtureStore() { const choice = process.env.AGENT_CLI_CREDENTIAL_STORE;'
    + 'return "file" === choice ? "file" : "memory" === choice ? "memory" : "default" }\n'
    + output)
}

function writeVersionEntry(versions: string, name: string): void {
  writeRuntime(join(versions, name))
}

describe('Cursor CLI 是否可找到', () => {
  it('默认安装缺失时，不把 PATH 上的同名启动器和普通 index.js 当成 Cursor', async () => {
    const dir = makeTestRoot()
    const launcher = join(dir, 'cursor-agent.cmd')
    writeFileSync(launcher, '@echo off\n')
    writeFileSync(join(dir, 'index.js'), 'export {}\n')
    const env = installEnv(join(dir, 'missing'))
    expect(await locateCursorCliEntry({ ...env, PATH: dir })).toBeUndefined()
    expect(await locateCursorCliEntry({ ...env, PATH: launcher })).toBeUndefined()
  })

  it('默认安装只接受包名和内存模式都可识别的入口', async () => {
    const root = makeTestRoot()
    const install = installRoot(root)
    mkdirSync(install, { recursive: true })
    writeFileSync(join(install, 'index.js'), 'export {}\n')
    expect(await cursorCliAvailable(installEnv(root))).toBe(false)
    writeRuntime(install)
    expect(await cursorCliAvailable(installEnv(root))).toBe(true)
    writeFileSync(join(install, 'index.js'), 'export const marker = "AGENT_CLI_CREDENTIAL_STORE memory"\n')
    expect(await cursorCliAvailable(installEnv(root))).toBe(false)
    writeRuntime(install)
    writeFileSync(join(install, 'package.json'), JSON.stringify({ name: 'example-package' }))
    expect(await cursorCliAvailable(installEnv(root))).toBe(false)
  })

  it('受识别的入口可以从另一工作目录启动，相对安装环境值不受信任', async () => {
    const root = makeTestRoot()
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const install = installRoot(root)
    writeRuntime(install, 'process.stdout.write("fixture ok")\n')
    const located = await locateCursorCliEntry(installEnv(root))
    if (located === undefined) throw new Error('expected fixture entry')
    expect(isAbsolute(located)).toBe(true)
    expect(await locateCursorCliEntry(installEnv('.'))).toBeUndefined()
    const output = execFileSync(process.execPath, [located], { cwd: workspace, env: {}, encoding: 'utf8', timeout: 10_000 })
    expect(output).toBe('fixture ok')
  })

  it('PATH 上只有别的包的 index.js 时，不当成 Cursor CLI', async () => {
    const pkg = makeTestRoot()
    writeFileSync(join(pkg, 'index.js'), 'export {}\n')
    expect(await cursorCliAvailable({ ...installEnv(join(pkg, 'missing')), PATH: pkg })).toBe(false)

    const parent = makeTestRoot()
    writeFileSync(join(parent, 'index.js'), 'export {}\n')
    const named = join(parent, 'agent')
    mkdirSync(named)
    expect(await cursorCliAvailable({ ...installEnv(join(parent, 'missing')), PATH: named })).toBe(false)
  })

  it('安装根和版本目录下的 index.js 都必须是文件', async () => {
    const root = makeTestRoot()
    const install = installRoot(root)
    for (const dir of [install, join(install, 'versions', '2026.11.13-eacade1')]) {
      mkdirSync(join(dir, 'index.js'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@anysphere/agent-cli-runtime' }))
    }
    expect(await cursorCliAvailable(installEnv(root))).toBe(false)
  })

  it('默认安装目录没有启动器时，仍按日期、时钟、目录名选择可识别的入口', async () => {
    const root = makeTestRoot()
    const install = installRoot(root)
    const versions = join(install, 'versions')
    const newest = '2026.11.13-09-05-01-fff0000'
    for (const name of [
      '2026.9.30-fff0000',
      '2026.11.9-23-59-59-fff0000',
      '2026.11.13-fff0000',
      '2026.11.13-08-01-10-fff0000',
      '2026.11.13-09-05-01-aaa0000',
      newest,
      '2026.11.15-fff0000.pending',
    ]) {
      writeVersionEntry(versions, name)
    }
    mkdirSync(join(versions, '2026.11.14-fff0000'))
    expect(await locateCursorCliEntry(installEnv(root))).toBe(join(versions, newest, 'index.js'))
  })

  it.each([
    '2026.99.99-abcdef0',
    '2026.12.0-abcdef0',
    '2026.11.31-abcdef0',
    '2026.2.29-abcdef0',
    '2026.11.13-99-99-99-abcdef0',
    '2026.11.13-24-00-00-abcdef0',
    '2026.11.13-23-60-00-abcdef0',
    '2026.11.13-23-59-60-abcdef0',
  ])('忽略日期或时钟无效的版本 %s', async (invalid) => {
    const root = makeTestRoot()
    const versions = join(installRoot(root), 'versions')
    const valid = '2024.2.29-23-59-59-abcdef0'
    writeVersionEntry(versions, valid)
    writeVersionEntry(versions, invalid)

    expect(await locateCursorCliEntry(installEnv(root))).toBe(join(versions, valid, 'index.js'))
  })

  it('安装根已有 Node 入口时优先使用它', async () => {
    const root = makeTestRoot()
    const install = installRoot(root)
    const version = join(install, 'versions', '2026.11.13-abcdef0')
    writeRuntime(version)
    writeRuntime(install)
    expect(await locateCursorCliEntry(installEnv(root))).toBe(join(install, 'index.js'))
  })

  it('即使 PATH 目录附带包名和内存模式，默认安装不完整时也拒绝它', async () => {
    const root = makeTestRoot()
    const install = installRoot(root)
    mkdirSync(install, { recursive: true })
    writeFileSync(join(install, 'versions'), '')
    const fallback = makeTestRoot()
    writeRuntime(fallback)
    writeFileSync(join(fallback, 'agent.cmd'), '@echo off\n')
    expect(await locateCursorCliEntry({ ...installEnv(root), PATH: fallback })).toBeUndefined()
  })

  it.each(['install', 'versions', 'version'] as const)('默认安装不跟随 %s 下指向其他位置的目录联接', async (level) => {
    const root = makeTestRoot()
    const install = installRoot(root)
    const versions = join(install, 'versions')
    const name = '2026.11.13-eacade1'
    const outside = makeTestRoot()
    const target = level === 'versions' ? join(outside, name) : outside
    writeRuntime(target)
    const link = level === 'install' ? install : level === 'versions' ? versions : join(versions, name)
    mkdirSync(join(link, '..'), { recursive: true })
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await locateCursorCliEntry(installEnv(root))).toBeUndefined()
  })
})
