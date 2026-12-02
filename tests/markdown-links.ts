/** 测试随包 Markdown 中的行内相对链接。 */

export const MARKDOWN_CODE_FENCE = /^```[^\n]*\n[\s\S]*?^```$/gmu

/** 提取当前文档使用的简单行内链接目标，忽略代码、锚点和外部地址。 */
export function relativeMarkdownLinks(doc: string): string[] {
  const prose = doc.replaceAll('\r\n', '\n').replace(MARKDOWN_CODE_FENCE, '').replace(/`[^`\n]*`/gu, '')
  const paths: string[] = []
  for (const match of prose.matchAll(/\]\(([^)\s]+)\)/gu)) {
    const target = match[1]?.split('#', 1)[0]
    if (target === undefined || target === '' || /^[a-z]+:/iu.test(target)) continue
    paths.push(target)
  }
  return paths
}
