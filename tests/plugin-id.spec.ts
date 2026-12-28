import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'
import { satisfies } from 'semver'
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
  engines: { node: string, dsh: string }
  dsh: { client: { inject: string[], platform: string } }
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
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

  it('DSH 0.3 的客户端依赖只引用仍然随包提供的模块', () => {
    expect(pkg.dsh.client.platform).toBe('web')
    expect(pkg.dsh.client.inject.toSorted()).toEqual([
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-session-status',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-slots',
    ])
    expect(pkg.peerDependencies).not.toHaveProperty('@deepseek-ai/dsh-client-ui-settings-plugins')
    expect(pkg.dependencies).not.toHaveProperty('@deepseek-ai/schemastery')
    expect(pkg.engines.node).toBe('^22.19.0 || >=24')
  })

  it('宿主版本检查与 npm 的 DSH peer 范围均接受三代已验证的预发布版', () => {
    const peers = Object.entries(pkg.peerDependencies).filter(([id]) => id.startsWith('@deepseek-ai/dsh-'))
    expect(peers.map(([id]) => id)).toEqual(expect.arrayContaining([
      '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai/dsh-settings', '@deepseek-ai/dsh-attachment',
    ]))
    for (const version of ['0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0', '0.4.0-rc.1', '0.4.0']) {
      expect(evaluatePluginCompatibility(pkg, {}, version)).toBeUndefined()
      for (const [id, range] of peers) {
        expect(range, id).toBe(pkg.engines.dsh)
        expect(satisfies(version, range), `${id} ${version}`).toBe(true)
      }
    }
    for (const version of ['0.3.0-alpha.1', '0.4.0-alpha.1', '0.5.0-rc.1', '0.5.0']) {
      expect(evaluatePluginCompatibility(pkg, {}, version)?.requirements).toEqual({ 'engines.dsh': pkg.engines.dsh })
    }
    for (const [id, version] of Object.entries(pkg.devDependencies)) {
      if (id.startsWith('@deepseek-ai/dsh-')) expect(version, id).toBe('0.4.0-rc.1')
    }
    for (const [id, versions] of Object.entries({
      '@deepseek-ai/cordis': ['4.1.0', '4.2.0', '4.3.0'], '@deepseek-ai/schemastery': ['3.19.0', '3.20.0', '3.21.0'],
      '@earendil-works/pi-ai': ['1.3.0', '1.9.0', '1.11.0'], react: ['18.3.1', '19.3.1'],
    })) {
      expect(pkg.devDependencies[id]).toBe(versions.at(-1))
      for (const version of versions) expect(satisfies(version, pkg.peerDependencies[id] ?? ''), id).toBe(true)
    }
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
