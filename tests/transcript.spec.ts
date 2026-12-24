import { describe, expect, it } from 'vitest'
import { continuationToolImages, latestUserImages, rebuildTranscript } from '../src/transcript.ts'

describe('重建 prompt', () => {
  it('把系统和 developer 提示词内联进第一条用户消息', () => {
    const prompt = rebuildTranscript([
      { role: 'system', content: 'RULES' },
      { role: 'developer', content: 'MORE' },
      { role: 'user', content: 'hello' },
    ])
    expect(prompt.prompt).toBe('[User]\n<system>\nRULES\n\nMORE\n</system>\n\nhello')
  })

  it('没有用户消息时补一条只含系统提示词的用户消息', () => {
    const prompt = rebuildTranscript([{ role: 'system', content: 'RULES' }])
    expect(prompt.prompt).toBe('[User]\n<system>\nRULES\n</system>')
  })

  it('工具消息带上名字和调用编号，助手工具调用只留名字和编号', () => {
    const prompt = rebuildTranscript([
      { role: 'user', content: 'run' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', function: { name: 'lookup' } }] },
      { role: 'tool', name: 'lookup', tool_call_id: 'call-1', content: 'done' },
    ])
    expect(prompt.prompt).toContain('[Assistant]\nlookup call-1')
    expect(prompt.prompt).toContain('[Tool]\nlookup call-1\ndone')
  })

  it('历史工具调用带上参数，工具结果保留正文', () => {
    const prompt = rebuildTranscript([
      { role: 'user', content: 'read' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call-9', function: { name: 'read', arguments: '{"path":"a.txt"}' } }],
      },
      { role: 'tool', name: 'read', tool_call_id: 'call-9', content: 'alpha' },
    ])
    expect(prompt.prompt).toContain('[Assistant]\nread call-9\n{"path":"a.txt"}')
    expect(prompt.prompt).toContain('[Tool]\nread call-9\nalpha')
  })

  it('只附带这一批仍留在文本里的工具图', () => {
    const oldImage = { type: 'image_url', image_url: { url: 'data:image/png;base64,bbbb' } }
    const currentImage = { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } }
    const messages = [
      { role: 'user', content: 'old' },
      { role: 'tool', tool_call_id: 'call-old', content: ['stale', oldImage] },
      { role: 'user', content: 'now' },
      { role: 'tool', tool_call_id: 'call-now', content: 'APPROVED_BODY' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          currentImage,
        ],
      },
    ]
    const kept = new Set(rebuildTranscript(messages, 200_000).keptToolResults)
    expect(continuationToolImages(messages, kept)).toEqual([{ data: 'aaaa', mimeType: 'image/png' }])
    const older = [
      { role: 'user', content: 'hello' },
      { role: 'tool', tool_call_id: 'call-old', content: ['stale', oldImage] },
      { role: 'user', content: 'next' },
    ]
    expect(continuationToolImages(older, new Set(rebuildTranscript(older, 200_000).keptToolResults))).toEqual([])
    const partial = [
      { role: 'user', content: 'x'.repeat(400) },
      { role: 'tool', tool_call_id: 'call-old', content: 'OLD'.repeat(200) },
      { role: 'tool', tool_call_id: 'call-now', content: 'NEW' },
      {
        role: 'user',
        dsh_tool_image_carrier: true,
        content: [
          { type: 'text', text: 'tool image call-old' },
          oldImage,
          { type: 'text', text: 'tool image call-now' },
          currentImage,
        ],
      },
    ]
    const trimmed = rebuildTranscript(partial, 80)
    expect(trimmed.prompt).not.toContain('call-old\nOLD')
    expect(continuationToolImages(partial, new Set(trimmed.keptToolResults))).toEqual([
      { data: 'aaaa', mimeType: 'image/png' },
    ])
    const separated = [
      { role: 'user', content: 'old' },
      { role: 'tool', tool_call_id: 'call-old', content: 'stale' },
      { role: 'user', content: 'now' },
      { role: 'tool', tool_call_id: 'call-now', content: 'fresh' },
      {
        role: 'user',
        dsh_tool_image_carrier: true,
        content: [
          { type: 'text', text: 'tool image call-old' },
          oldImage,
          { type: 'text', text: 'tool image call-now' },
          currentImage,
        ],
      },
    ]
    const untrimmed = rebuildTranscript(separated, 200_000)
    expect(untrimmed.prompt).toContain('call-old\nstale')
    expect(untrimmed.prompt).toContain('call-now\nfresh')
    expect(continuationToolImages(separated, new Set(untrimmed.keptToolResults))).toEqual([
      { data: 'aaaa', mimeType: 'image/png' },
    ])
  })

  it.each([
    { format: '无编号', tagged: false },
    { format: '带调用编号', tagged: true },
  ])('裁剪后只发送归属明确的工具图（$format）', ({ tagged }) => {
    const keptImage = { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } }
    const discardedImage = { type: 'image_url', image_url: { url: 'data:image/png;base64,Ag==' } }
    const otherImage = { type: 'image_url', image_url: { url: 'data:image/png;base64,Aw==' } }
    const messages = [
      { role: 'user', content: 'read the previews' },
      { role: 'tool', tool_call_id: 'call-preview', content: `OLD_PREVIEW ${'x'.repeat(1000)}` },
      { role: 'tool', tool_call_id: 'call-preview', content: 'NEW_PREVIEW' },
      { role: 'tool', tool_call_id: 'call-other', content: 'OTHER_PREVIEW' },
      {
        role: 'user',
        dsh_tool_image_carrier: tagged,
        content: tagged ? [
          { type: 'text', text: 'tool image call-preview' },
          keptImage,
          { type: 'text', text: 'tool image call-preview' },
          discardedImage,
          { type: 'text', text: 'tool image call-other' },
          otherImage,
        ] : [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          keptImage,
          discardedImage,
          otherImage,
        ],
      },
    ]

    const rebuilt = rebuildTranscript(messages, 120)
    expect(rebuilt.prompt).toContain('NEW_PREVIEW')
    expect(rebuilt.prompt).toContain('OTHER_PREVIEW')
    expect(rebuilt.prompt).not.toContain('OLD_PREVIEW')
    expect(continuationToolImages(messages, new Set(rebuilt.keptToolResults))).toEqual(
      tagged ? [{ data: 'Aw==', mimeType: 'image/png' }] : [],
    )
  })

  it('重建时把尾部通知与当前工具结果一起裁剪，保留编号、状态和结果末尾', () => {
    const tool = { role: 'tool', tool_call_id: 'call-last', is_error: true, content: `${'x'.repeat(800)}末尾` }
    const rebuilt = rebuildTranscript([{ role: 'user', content: '核对' }, tool], 48, ['时间提醒', '后台任务结束'])
    expect(rebuilt.keptToolResults).toEqual([tool])
    expect(rebuilt.prompt).toContain('call-last failed')
    expect(rebuilt.prompt).toContain('末尾')
    expect(rebuilt.prompt).toContain('时间提醒')
    expect(rebuilt.prompt).toContain('后台任务结束')
    expect(rebuilt.prompt.length).toBeLessThanOrEqual(48 * 4)
  })

  it('图片承载消息不会挤掉前面的工具结果，长结果只裁正文', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } }
    const rebuilt = rebuildTranscript([
      { role: 'user', content: 'ask' },
      { role: 'tool', name: 'read', tool_call_id: 'call-now', is_error: true, content: 'B'.repeat(800) },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          image,
        ],
      },
    ], 30)
    expect(rebuilt.prompt).toContain('read call-now failed')
    expect(rebuilt.prompt).not.toContain('B'.repeat(100))
  })

  it('只有工具图片说明的用户消息仍保留原文和图片', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,aaaa' } }
    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        image,
      ],
    }]
    expect(rebuildTranscript(messages).prompt).toContain('Attached image(s) from tool result:')
    expect(latestUserImages(messages).images).toEqual([{ data: 'aaaa', mimeType: 'image/png' }])
    expect(continuationToolImages(messages, new Set())).toEqual([])
  })

  it('失败的工具结果在重建文本里标出失败', () => {
    const prompt = rebuildTranscript([
      { role: 'user', content: 'read' },
      { role: 'assistant', tool_calls: [{ id: 'call-9', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', name: 'read', tool_call_id: 'call-9', is_error: true, content: 'nope' },
    ])
    expect(prompt.prompt).toContain('[Tool]\nread call-9 failed\nnope')
  })

  it('空的工具结果仍保留调用编号', () => {
    const prompt = rebuildTranscript([
      { role: 'user', content: 'read' },
      { role: 'assistant', tool_calls: [{ id: 'call-9', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', name: 'read', tool_call_id: 'call-9', content: '' },
    ])
    expect(prompt.prompt).toContain('[Tool]\nread call-9\n(empty)')
  })

  it('恢复长任务时只缩短过大的历史工具正文，保留任务、失败标记和本批并行结果', () => {
    const past = Array.from({ length: 12 }, (_, index) => [
      { role: 'assistant', tool_calls: [{ id: `old-${index}`, function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `old-${index}`, is_error: index === 0, content: `开始${index}\n${'x'.repeat(38_000)}\n结束${index}` },
    ]).flat()
    const current = ['left', 'right'].map(id => ({ role: 'tool', tool_call_id: id, content: `${id}${'y'.repeat(30_000)}` }))
    const rebuilt = rebuildTranscript([
      { role: 'system', content: '系统规则' }, { role: 'user', content: '原任务' }, ...past,
      { role: 'assistant', tool_calls: current.map(r => ({ id: r.tool_call_id, function: { name: 'read', arguments: '{}' } })) },
      ...current,
    ], 500_000)
    expect(rebuilt.prompt.length).toBeLessThan(330_000)
    expect(rebuilt.prompt).toContain('系统规则')
    expect(rebuilt.prompt).toContain('原任务')
    expect(rebuilt.prompt).toContain('old-0 failed\n开始0')
    expect(rebuilt.prompt).toContain('结束0')
    expect(rebuilt.prompt).toContain('[earlier tool output shortened]')
    for (const tool of current) expect(rebuilt.prompt).toContain(tool.content)
    expect(rebuilt.keptToolResults.slice(-2)).toEqual(current)
    expect(past[1]?.content).toContain('x'.repeat(38_000))
  })

  it('预算不够时丢掉最旧的一轮，留下最新文本', () => {
    const prompt = rebuildTranscript([
      { role: 'user', content: `OLD_MARKER_${'x'.repeat(200)}` },
      { role: 'user', content: 'NEW_MARKER_TEXT' },
    ], 20)
    expect(prompt.prompt).not.toContain('OLD_MARKER_')
    expect(prompt.prompt).toContain('NEW_MARKER_TEXT')
    expect(prompt.prompt.startsWith('[earlier context trimmed]')).toBe(true)
  })
})
