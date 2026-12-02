/**
 * 阻止真实 Cursor Key 和本机用户路径进入仓库。
 *
 * 扫描已跟踪文件，也扫描还没 git add 的新文件，以及构建产物 lib/。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')

function scannedFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: ROOT, encoding: 'utf8' },
  )
  const tracked = out.split('\0').filter(path => path !== '')
  const libDir = join(ROOT, 'lib')
  const lib = existsSync(libDir)
    ? readdirSync(libDir)
      .filter(name => name.endsWith('.js') || name.endsWith('.d.ts'))
      .map(name => `lib/${name}`)
    : []
  return [...tracked, ...lib]
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|icns|pdf|zip|gz|tgz|tar|7z|woff2?|ttf|otf|mp[34]|wasm|node)$/i

interface Rule {
  pattern: RegExp
  why: string
  allow?: (match: string) => boolean
}

const PATH_SEGMENT = '[\\p{L}\\p{N}._ -]+'

const RULES: Rule[] = [
  {
    pattern: /\b(?:crsr|cursor)_[A-Za-z0-9_-]{20,}\b/,
    why: 'Cursor API Key 本体',
    allow: match => {
      const body = match.slice(match.indexOf('_') + 1).toLowerCase()
      return body.includes('example') || new Set(body).size <= 2
    },
  },
  {
    pattern: new RegExp(`/(?:Users|home)/${PATH_SEGMENT}`, 'u'),
    why: '本机用户目录',
    allow: match => /\/(?:Users|home)\/(?:someone|username|example|your|xxx|user)(?=$|[\\/])/i.test(match),
  },
  {
    pattern: new RegExp(`[A-Za-z]:[\\\\/]{1,2}(?:Users|Documents and Settings)[\\\\/]{1,2}${PATH_SEGMENT}`, 'u'),
    why: 'Windows 用户目录',
    allow: match => /[\\/]{1,2}(?:someone|username|example|your|xxx|user)(?=$|[\\/])/i.test(match),
  },
  {
    pattern: new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/]{1,2}${PATH_SEGMENT}(?:[\\\\/]{1,2}${PATH_SEGMENT}){2,}`, 'u'),
    why: '三层以上的盘符路径',
    allow: match => {
      if (/^[A-Za-z]:[\\/]{1,2}(?:someone|username|example|your|xxx|user|temp|tmp|path)(?=$|[\\/])/i.test(match)) return true
      return /[\\/]{1,2}(?:Users|Documents and Settings)[\\/]{1,2}(?:someone|username|example|your|xxx|user)(?=$|[\\/])/i.test(match)
    },
  },
]

describe('仓库里没有真实 Cursor Key 和本机路径', () => {
  const files = scannedFiles()

  it('扫到了插件入口和这份测试', () => {
    expect(files).toContain('src/index.ts')
    expect(files).toContain('tests/privacy.spec.ts')
  })

  it('中文和带空格的用户目录会被拦住，占位名仍然放过', () => {
    const blocked = (sample: string): boolean => RULES.some(rule => {
      const match = sample.match(rule.pattern)
      return match !== null && rule.allow?.(match[0]) !== true
    })
    const home = ['', 'home', `${'张'}${'三'}`, 'project'].join('/')
    const users = ['', 'Users', `${'李'}${'雷'}`, 'work'].join('/')
    const windows = ['C:', 'Users', `${'张'}${'三'}`, 'project'].join('\\')
    const spaced = ['', 'home', `${'张'} ${'三'}`, 'work'].join('/')
    expect(blocked(home)).toBe(true)
    expect(blocked(users)).toBe(true)
    expect(blocked(windows)).toBe(true)
    expect(blocked(spaced)).toBe(true)
    expect(blocked('C:\\Users\\someone\\work')).toBe(false)
    const glued = ['', 'home', `${'user'}${'张'}${'三'}`, 'project'].join('/')
    const spacedPlaceholder = ['', 'home', `${'user'} ${'name'}`, 'project'].join('/')
    const windowsGlued = ['C:', 'Users', `${'someone'}${'张'}${'三'}`, 'project'].join('\\')
    expect(blocked(glued)).toBe(true)
    expect(blocked(spacedPlaceholder)).toBe(true)
    expect(blocked(windowsGlued)).toBe(true)
  })

  it('盘符路径规则放过占位用户目录，拦住真实目录', () => {
    const rule = RULES.find(item => item.why === '三层以上的盘符路径')
    const placeholder = 'C:\\Users\\someone\\work'
    const realName = 'Ear' + 'mo'
    const real = `C:\\Users\\${realName}\\work`
    expect(rule).toBeDefined()
    expect(rule?.pattern.test(placeholder)).toBe(true)
    expect(rule?.allow?.(placeholder)).toBe(true)
    expect(rule?.pattern.test(real)).toBe(true)
    expect(rule?.allow?.(real)).not.toBe(true)
  })

  it('Key 规则能认出一把拼出来的钥匙', () => {
    const sample = `${'crsr'}_${'a1b2c3d4'}${'e5f60718aabbccdd'}`
    const rule = RULES.find(item => item.why === 'Cursor API Key 本体')
    expect(rule).toBeDefined()
    expect(rule?.pattern.test(sample)).toBe(true)
    expect(rule?.allow?.(sample)).not.toBe(true)
  })

  for (const rule of RULES) {
    it(`没有${rule.why}`, () => {
      const offenders: string[] = []
      for (const path of files) {
        if (BINARY_EXT.test(path) || path.includes('node_modules/')) continue
        const full = join(ROOT, path)
        if (!existsSync(full)) continue
        const lines = readFileSync(full, 'utf8').split('\n')
        for (const [index, line] of lines.entries()) {
          const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`
          for (const match of line.matchAll(new RegExp(rule.pattern.source, flags))) {
            const text = match[0]
            if (rule.allow?.(text) === true) continue
            offenders.push(`${path}:${index + 1}: ${line.trim()}`)
            break
          }
        }
      }
      expect(offenders, offenders.join('\n')).toEqual([])
    })
  }
})
