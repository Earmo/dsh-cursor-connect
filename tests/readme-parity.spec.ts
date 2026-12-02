/**
 * 中英文 README 是两份手写文档，没有构建步骤会因为其中一份漏改而失败。
 *
 * 结构、命令与配置键、链接按「两份必须相同」比对；成本、合规与已知限制这类
 * 写在正文里的事实逐条点名，缺任何一份都会让那种语言的读者得出不同结论。
 *
 * 参考：dsh-connect-qoder 的 `tests/readme-parity.spec.ts`（MIT）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MARKDOWN_CODE_FENCE, relativeMarkdownLinks } from './markdown-links.ts'

const ROOT = join(import.meta.dirname, '..')

// Windows 检出时 git 可能转成 CRLF，围栏行的 `$` 匹配不到 `\r`。
const read = (name: string): string => readFileSync(join(ROOT, name), 'utf8').replaceAll('\r\n', '\n')

const zh = read('README.md')
const en = read('README.en.md')

function headingLevels(doc: string): number[] {
  return [...doc.replace(MARKDOWN_CODE_FENCE, '').matchAll(/^(#{1,6}) /gmu)].map(match => (match[1] as string).length)
}

function codeSpans(doc: string): string[] {
  const blocks = [...doc.matchAll(MARKDOWN_CODE_FENCE)].map(match => match[0])
  const inline = [...doc.replace(MARKDOWN_CODE_FENCE, '').matchAll(/`([^`\n]+)`/gu)].map(match => match[1] as string)
  return [...blocks, ...inline].sort()
}

/** 不含两份 README 之间互相指向的语言切换链接。 */
function localLinks(doc: string): string[] {
  return [...new Set(relativeMarkdownLinks(doc)
    .filter(target => target !== 'README.md' && target !== 'README.en.md'))]
    .sort()
}

describe('中英文 README 同步', () => {
  it('章节层级一一对应', () => {
    expect(headingLevels(zh).length).toBeGreaterThan(5)
    expect(headingLevels(en)).toEqual(headingLevels(zh))
  })

  it('命令、配置键和取值两份完全相同', () => {
    expect(codeSpans(zh).length).toBeGreaterThan(20)
    expect(codeSpans(en)).toEqual(codeSpans(zh))
  })

  it('链接到同一组本地文件，且这些文件都存在', () => {
    expect(zh).toContain('](README.en.md)')
    expect(en).toContain('](README.md)')
    expect(localLinks(en)).toEqual(localLinks(zh))
    for (const target of localLinks(zh)) {
      expect(existsSync(join(ROOT, target)), target).toBe(true)
    }
  })

  it('两份都写了 Cursor 内置提示词的实测开销与首字延迟', () => {
    for (const value of ['5045', '2842', '5048', '2173']) {
      expect(zh, `中文 README 缺 ${value}`).toContain(value)
      expect(en, `英文 README 缺 ${value}`).toContain(value)
    }
  })

  it('两份都写明计入用户自己的 Cursor 订阅额度，且不逆向私有协议', () => {
    expect(zh).toMatch(/Cursor 订阅/u)
    expect(en).toMatch(/Cursor subscription/iu)
    expect(zh).toContain('不逆向')
    expect(en).toMatch(/not reverse[- ]engineer/iu)
  })

  it('两份都说明委派停用、旧配置不生效，保留默认上下文窗口说明', () => {
    expect(zh).toContain('委派已停用')
    expect(en).toContain('Delegation is disabled')
    expect(zh).toContain('修改这些值也不会启用委派')
    expect(en).toContain('changing them cannot enable delegation')
    for (const doc of [zh, en]) {
      expect(doc).toContain('200k')
      expect(doc).not.toContain('/cursor --edit')
    }
  })

  it('两份都区分 CI 配置和本地检查，并说明 macOS 未验证', () => {
    expect(zh).toContain('CI 配置覆盖 Ubuntu 和 Windows')
    expect(zh).toContain('本地检查通过不代表两端 CI 已通过')
    expect(zh).toContain('macOS 未验证')
    expect(en).toContain('The CI configuration covers Ubuntu and Windows')
    expect(en).toContain('A passing local check does not establish that both CI jobs passed')
    expect(en).toContain('macOS remains untested')
  })
})
