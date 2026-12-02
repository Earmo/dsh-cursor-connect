import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as Cursor from '../src/index.ts'
import { CURSOR_PLUGIN_ID } from '../src/status-paths.ts'
import { CURSOR_CONNECT_VERSION, CURSOR_PACKAGE_NAME } from '../src/version.ts'

const root = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  displayName: string
  bin: Record<string, string>
  version: string
  packageManager: string
  engines: { node: string }
  peerDependencies: Record<string, string>
  scripts: { check: string }
}

describe('插件身份', () => {
  it('包名、入口 id 和设置页 id 都是 dsh-cursor-connect', () => {
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    expect(pkg.name).toBe('dsh-cursor-connect')
    expect(pkg.displayName).toBe('DSH Cursor Connect')
    expect(pkg.bin).toEqual({ 'dsh-cursor-connect': 'lib/bin.js' })
    expect(Cursor.name).toBe('dsh-cursor-connect')
    expect(CURSOR_PLUGIN_ID).toBe('dsh-cursor-connect')
    expect(CURSOR_PACKAGE_NAME).toBe('dsh-cursor-connect')
    expect(patch).toContain('id: dsh-cursor-connect')
    expect(patch).toContain('name: dsh-cursor-connect')
  })

  it('注入 llm 与 settings，空配置可以加载', () => {
    expect([...Cursor.inject]).toEqual(['llm', 'settings'])
    const loaded = Cursor.Config({})
    expect(loaded.apiKey.get()).toBeUndefined()
  })

  it('构建注入的版本等于 package.json', () => {
    expect(CURSOR_CONNECT_VERSION).toBe(pkg.version)
  })

  it('DSH peer 停在 0.3 之前，Node 要求 22.19 或 24', () => {
    expect(pkg.peerDependencies['@deepseek-ai/dsh-llm']).toBe('>=0.1.7-rc.1 <0.3.0-0')
    expect(pkg.peerDependencies['@deepseek-ai/dsh-settings']).toBe('>=0.1.7-rc.1 <0.3.0-0')
    expect(pkg.engines.node).toBe('^22.19.0 || >=24')
  })

  it('一条 check 命令先构建再测试，这样产物断言看得到 lib/', () => {
    expect(pkg.scripts.check).toBe('pnpm run typecheck && pnpm run build && pnpm run test')
  })

  it('CI 的 pnpm 版本与 packageManager 一致，否则安装阶段就会退出', () => {
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
    const version = pkg.packageManager.slice('pnpm@'.length)
    const pnpmStep = ci.split('pnpm/action-setup')[1]?.split('actions/setup-node')[0] ?? ''
    const pinned = pnpmStep.match(/^\s*version:\s*['"]?([^\s'"]+)/m)
    expect(pkg.packageManager).toBe('pnpm@10.33.2')
    expect(version).toBe('10.33.2')
    if (pinned) expect(pinned[1]).toBe('10.33.2')
    expect(ci).toContain('ubuntu-latest')
    expect(ci).toContain('windows-latest')
    expect(ci).toContain('pnpm run check')
  })
})
