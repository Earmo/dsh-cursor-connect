import { Server } from 'node:net'
import { expect, it, vi } from 'vitest'
import { run } from '../src/bin.ts'

const KEY = 'crsr_example_doctor_key_0123456789abcdef'

async function runDoctor(args: readonly string[], apiKey?: string, onOutput?: () => void) {
  const listModels = vi.fn(async () => [{ id: 'default' }])
  let output = ''
  const code = await run(['doctor', ...args], (text) => {
    onOutput?.()
    output += text
  }, {
    env: { DSH_HOME: process.env.DSH_HOME, CURSOR_API_KEY: apiKey },
    runtime: { version: () => '1.4.1', listModels },
    cliAvailable: () => true,
  })
  return { code, output, listModels }
}

it('doctor 把成功的回环随机端口检查写入 JSON，并在输出前释放监听', async () => {
  let address: ReturnType<Server['address']> = null
  let closed = false
  const listenOn = Server.prototype.listen
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server, ...args) {
    this.once('listening', () => { address = this.address() })
    this.once('close', () => { closed = true })
    return Reflect.apply(listenOn, this, args)
  })
  try {
    const { code, output } = await runDoctor(['--json'], KEY, () => { expect(closed).toBe(true) })

    expect(code).toBe(0)
    const report: unknown = JSON.parse(output)
    expect(report).toMatchObject({
      command: 'doctor',
      exitCode: 0,
      sdkVersion: '1.4.1',
      source: 'env',
      cliAvailable: true,
      mcpPortAvailable: true,
      probe: { kind: 'ok', modelCount: 1 },
    })
    expect(output).not.toContain(KEY)
    expect(listen).toHaveBeenCalledExactlyOnceWith(0, '127.0.0.1')
    expect(address).toMatchObject({ address: '127.0.0.1', port: expect.any(Number) })
  } finally {
    const server = listen.mock.contexts[0]
    listen.mockRestore()
    if (server instanceof Server && server.listening) {
      await new Promise<void>(resolve => { server.close(() => resolve()) })
    }
  }
})

it('doctor 未配置 Key 时仍在文本中报告端口可用，且不探测 Cursor', async () => {
  const { code, output, listModels } = await runDoctor([])

  expect(code).toBe(0)
  expect(output).toContain('doctor: 未配置')
  expect(output).toContain('MCP 回环端口 (127.0.0.1): 可用')
  expect(listModels).not.toHaveBeenCalled()
})

it.each([
  { format: 'JSON', args: ['--json'] },
  { format: '文本', args: [] },
])('doctor 在$format中报告绑定失败并返回非零，即使 Key 和 CLI 可用', async ({ format, args }) => {
  const detail = '系统绑定错误原文'
  const error = Object.assign(new Error(`${detail} ${KEY}`), { code: 'EACCES' })
  let closed = false
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
    this.once('close', () => { closed = true })
    queueMicrotask(() => { this.emit('error', error) })
    return this
  })
  try {
    const { code, output } = await runDoctor(args, KEY, () => { expect(closed).toBe(true) })

    expect(code).toBe(1)
    if (format === 'JSON') {
      const report: unknown = JSON.parse(output)
      expect(report).toMatchObject({
        status: '已配置',
        exitCode: 1,
        mcpPortAvailable: false,
        cliAvailable: true,
        probe: { kind: 'ok' },
      })
    } else {
      expect(output).toContain('doctor: 诊断失败')
      expect(output).toContain('Key: 已配置')
      expect(output).toContain('MCP 回环端口 (127.0.0.1): 不可用')
      expect(output).toContain('Cursor CLI: 可用')
      expect(output).toContain('连通正常')
    }
    expect(output).not.toContain(detail)
    expect(output).not.toContain(KEY)
  } finally {
    listen.mockRestore()
  }
})
