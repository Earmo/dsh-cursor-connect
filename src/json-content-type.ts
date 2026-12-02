/** 对话端点和 MCP 桥共用的 Content-Type 校验。 */

const HTTP_TOKEN = /[!#$%&'*+.^_`|~0-9a-z-]+/.source
const QUOTED_STRING = /"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"/.source
const PARAMETER = `${HTTP_TOKEN}=(?:${HTTP_TOKEN}|${QUOTED_STRING})`
// 按 RFC 9110 的媒体类型参数语法匹配完整值，不能忽略畸形参数或额外媒体类型。
const JSON_CONTENT_TYPE = new RegExp(
  String.raw`^[ \t]*application/json(?:[ \t]*;(?:[ \t]*${PARAMETER})?)*[ \t]*$`,
  'i',
)

/** 传入未合并的 Content-Type 字段值，以便拒绝重复的请求头。 */
export function hasJsonContentType(values: readonly string[] | undefined): boolean {
  return values?.length === 1 && JSON_CONTENT_TYPE.test(values[0] ?? '')
}
