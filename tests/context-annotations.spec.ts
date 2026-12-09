import { describe, expect, it } from 'vitest'
import { assistantEchoMatches, assistantReferenceNote } from '../src/context-annotations.ts'
import { fingerprintMessages } from '../src/session-pool.ts'

const annotate = (text: string, ref = 'm00001', tokens = '12', time = ''): string =>
  `<${'acp'} tokens="${tokens}" type="text"${time === '' ? '' : ` time="${time}"`}>${ref}</${'acp'}>\n${text}`

const assistant = (content: unknown) => ({ role: 'assistant', content })

describe('ACP 消息标注', () => {
  it.each(['0', '12', '1K', '2.1K'])('识别已确认的 %s token 格式，并保留正文空白', tokens => {
    const text = '  read notes\n'
    expect(assistantEchoMatches([assistant(annotate(text, 'm00001', tokens))], text)).toBe(true)
    expect(assistantEchoMatches([assistant(annotate(text, 'm00001', tokens, '2026-01-01 12:00:00'))], text)).toBe(true)
    expect(assistantEchoMatches([assistant(annotate(text, 'm00001', tokens))], text.trim())).toBe(false)
  })

  it('支持多个文字块与独立助手消息，不改变正文的拼接方式', () => {
    const messages = [
      assistant([{ type: 'text', text: annotate('read ', 'm00001') }, { type: 'text', text: annotate('the ', 'm00002') }]),
      assistant(annotate('notes', 'm00003')),
    ]
    expect(assistantEchoMatches(messages, 'read the notes')).toBe(true)
    expect(assistantReferenceNote(messages, 'read the notes')).toContain('Preceding assistant text block 3: m00003')
  })

  it('混合标注与普通文字块时，编号说明保留原文字块位置', () => {
    const messages = [assistant([
      { type: 'text', text: 'read ' },
      { type: 'text', text: annotate('the ', 'm00002') },
      { type: 'text', text: 'two ' },
      { type: 'text', text: annotate('notes', 'm00004') },
    ])]
    expect(assistantEchoMatches(messages, 'read the two notes')).toBe(true)
    const note = assistantReferenceNote(messages, 'read the two notes')
    expect(note).toContain('Preceding assistant text block 2: m00002')
    expect(note).toContain('Preceding assistant text block 4: m00004')
    expect(note).not.toContain('text block 1:')
    expect(note).not.toContain('text block 3:')
  })

  it('图片块的同名 text 字段不参与助手回显或编号说明', () => {
    const messages = [assistant([
      { type: 'text', text: annotate('read notes', 'm00001') },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' }, text: annotate('image metadata', 'm00099') },
    ])]
    expect(assistantEchoMatches(messages, 'read notes')).toBe(true)
    const note = assistantReferenceNote(messages, 'read notes')
    expect(note).toContain('m00001')
    expect(note).not.toContain('m00099')
  })

  it.each([
    annotate('read').replace('type="text"', 'type="tool:read"'),
    annotate('read').replace('m00001', 'm1'),
    annotate('read').replace('tokens="12"', 'tokens="many"'),
    annotate('read').replace('tokens="12" type="text"', 'type="text" tokens="12"'),
    annotate('read').replace('\n', ''),
    `\n${annotate('read')}`,
    `intro\n${annotate('read')}`,
    '<note>m00001</note>\nread',
  ])('不清除未知格式或正文中的标签：%s', content => {
    expect(assistantEchoMatches([assistant(content)], 'read')).toBe(false)
    expect(assistantReferenceNote([assistant(content)], 'read')).toBe('')
  })

  it('原本含相同标签的助手正文按原文匹配，外层标注最多去一层', () => {
    const literal = annotate('example', 'm00042')
    expect(assistantEchoMatches([assistant(literal)], literal)).toBe(true)
    expect(assistantEchoMatches([assistant(annotate(literal))], literal)).toBe(true)
    expect(assistantEchoMatches([assistant(annotate(literal))], 'example')).toBe(false)
    expect(assistantReferenceNote([assistant(literal)], literal)).toBe('')
    const note = assistantReferenceNote([assistant(annotate(literal))], literal)
    expect(note).toContain('m00001')
    expect(note).not.toContain('m00042')
  })

  it('标注后的空白只在工具续接允许的模式下与空正文等价', () => {
    expect(assistantEchoMatches([assistant(annotate(' \n'))], '', true)).toBe(true)
    expect(assistantEchoMatches([assistant(annotate(' \n'))], '')).toBe(false)
  })

  it('历史指纹完整保留标注属性、编号与正文，避免忽略字面标签的改动', () => {
    const original = fingerprintMessages([assistant(annotate('text'))])
    expect(fingerprintMessages([assistant(annotate('text'))])).toEqual(original)
    expect(fingerprintMessages([assistant(annotate('text', 'm00001', '2.1K', '2026-01-01 12:00:00'))])).not.toEqual(original)
    expect(fingerprintMessages([assistant(annotate('text', 'm00002'))])).not.toEqual(original)
    expect(fingerprintMessages([assistant(annotate('text '))])).not.toEqual(original)
    expect(fingerprintMessages([assistant('text')])).not.toEqual(original)
  })

  it('数组中的文字与图片数据均完整参与历史指纹', () => {
    const message = (tokens: string, data: string) => ({
      role: 'user',
      content: [
        { type: 'text', text: annotate('look', 'm00001', tokens) },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
      ],
    })
    expect(fingerprintMessages([message('12', 'aaaa')])).not.toEqual(fingerprintMessages([message('13', 'aaaa')]))
    expect(fingerprintMessages([message('12', 'aaaa')])).not.toEqual(fingerprintMessages([message('12', 'bbbb')]))
  })

  it.each(['system', 'developer', 'tool'])('%s 的正文不会忽略同形标签差异', role => {
    expect(fingerprintMessages([{ role, content: annotate('text') }]))
      .not.toEqual(fingerprintMessages([{ role, content: annotate('text', 'm00001', '13') }]))
  })

  it('编号说明只包含助手编号，不重发正文或伪造工具标签', () => {
    const note = assistantReferenceNote([
      { role: 'user', content: annotate('private user', 'm00001') },
      assistant(annotate('private assistant', 'm00002')),
      { role: 'tool', content: annotate('private tool', 'm00003') },
    ], 'private assistant')
    expect(note).toContain('m00002')
    expect(note).toContain('acp_status')
    expect(note).not.toContain('m00001')
    expect(note).not.toContain('m00003')
    expect(note).not.toContain('private')
    expect(note).not.toContain(`<${'acp'}`)
  })
})
