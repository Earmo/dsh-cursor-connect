/**
 * 发布清单只含运行所需的产物和随包文档（含配图）。
 *
 * 清单取自 `pnpm pack --dry-run`，即 `files` 白名单的实际效果。`@cursor/sdk`
 * 是专有许可证，只能作为依赖由安装器拉取，不能被打进 `lib/`。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { relativeMarkdownLinks } from './markdown-links.ts'

const ROOT = join(import.meta.dirname, '..')

const SHIPPED_DOCS = [
  'CHANGELOG.md',
  'LICENSE',
  'README.en.md',
  'README.md',
  'THIRD_PARTY_NOTICES.md',
  'docs/DESIGN.md',
  'docs/PRIVACY.md',
  'docs/adr/0001-official-sdk-not-private-protocol.md',
  'docs/adr/0002-no-global-timeout-patch.md',
  'docs/adr/0003-cursor-cli-launch-trust.md',
  'docs/adr/0004-cursor-browser-login.md',
  'docs/image/chat.png',
  'docs/image/setting.png',
]

const packedFiles = (() => {
  // Windows 上 pnpm 是 .cmd 启动器，只能经 shell 启动；参数是固定字面量。
  const out = execFileSync('pnpm', ['pack', '--dry-run', '--json', '--config.ignore-scripts=true'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
  const manifest = JSON.parse(out) as { files: Array<{ path: string }> }
  return manifest.files.map(file => file.path.replaceAll('\\', '/')).sort()
})()

/** 与 privacy.spec.ts 扫描的范围相同：已跟踪文件加上未被忽略的新文件。 */
function privacyScannedFiles(): Set<string> {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  return new Set(out.split('\0').filter(path => path !== ''))
}

describe('发布清单', () => {
  it('只有 lib 产物、装配文件和随包文档（含配图）', () => {
    const allowed = new Set(['package.json', 'cordis.patch.yml', ...SHIPPED_DOCS])
    const extra = packedFiles.filter(path => !allowed.has(path) && !/^lib\/[^/]+\.(?:js|d\.ts)$/u.test(path))
    expect(extra).toEqual([])
    expect(SHIPPED_DOCS.filter(doc => !packedFiles.includes(doc))).toEqual([])
  })

  it('lib 以外的随包文件都在隐私扫描范围内', () => {
    const scanned = privacyScannedFiles()
    const unscanned = packedFiles.filter(path => !path.startsWith('lib/') && !scanned.has(path))
    expect(unscanned).toEqual([])
  })

  it('随包文档里的相对链接都指向包内文件', () => {
    const packed = new Set(packedFiles)
    const broken: string[] = []
    for (const doc of packedFiles.filter(path => path.endsWith('.md'))) {
      const text = readFileSync(join(ROOT, doc), 'utf8')
      for (const target of relativeMarkdownLinks(text)) {
        const resolved = posix.normalize(posix.join(posix.dirname(doc), target))
        if (!packed.has(resolved)) {
          broken.push(`${doc} -> ${target}`)
        }
      }
    }
    expect(broken).toEqual([])
  })

  const built = existsSync(join(ROOT, 'lib', 'index.js'))

  it.skipIf(!built)('lib 不含 SDK 代码，SDK 作为依赖在运行时按包名加载', () => {
    const sources = packedFiles
      .filter(path => path.startsWith('lib/') && path.endsWith('.js'))
      .map(path => readFileSync(join(ROOT, path), 'utf8'))
    // 插件也要校验 SDK 的默认域名，改用 SDK 实现独有的字面量检测误打包。
    expect(sources.some(source => source.includes('redirectTarget=sdk') || source.includes('Login was cancelled.'))).toBe(false)
    expect(sources.some(source => source.includes('("@cursor/sdk")'))).toBe(true)
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(pkg.dependencies).toHaveProperty('@cursor/sdk')
  })
})
