/** 发布包必须接受实际验证过的 DSH 预发布版本，并共享宿主的官方包。 */
import { readFileSync } from 'node:fs'
import { satisfies } from 'semver'
import { describe, expect, it } from 'vitest'

interface PackageManifest {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
}

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as PackageManifest
const hostPeers = Object.entries(manifest.peerDependencies)
  .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))

describe('发布包的宿主依赖', () => {
  it.each(hostPeers)('%s 接受开发环境锁定的预发布版本', (name, range) => {
    const version = manifest.devDependencies[name]
    expect(version, `${name} 缺少开发版本`).toBeDefined()
    expect(satisfies(version ?? '', range), `${name}@${version} 不满足 ${range}`).toBe(true)
  })

  it.each(hostPeers)('%s 接受已验证的 0.2.2-rc.5、0.3.0-rc.1 和 0.4.0-rc.1', (name, range) => {
    expect(satisfies('0.2.2-rc.5', range), name).toBe(true)
    expect(satisfies('0.3.0-rc.1', range), name).toBe(true)
    expect(satisfies('0.3.0', range), name).toBe(true)
    expect(satisfies('0.4.0-rc.1', range), name).toBe(true)
    expect(satisfies('0.4.0', range), name).toBe(true)
  })

  it.each(hostPeers)('%s 不接受未验证的 0.4.0 alpha 和下一条 0.5.0 发布线', (name, range) => {
    expect(satisfies('0.4.0-alpha.1', range), name).toBe(false)
    expect(satisfies('0.5.0-rc.1', range), name).toBe(false)
    expect(satisfies('0.5.0', range), name).toBe(false)
  })

  it('官方宿主包不作为插件私有运行依赖安装', () => {
    expect(Object.keys(manifest.dependencies)
      .filter(name => name.startsWith('@deepseek-ai/'))).toEqual([])
  })
})
