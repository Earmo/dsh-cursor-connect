import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendLoopback } from './loopback-request.ts'
import {
  CURSOR_DELEGATION_PREFS_PATH,
  CURSOR_DELEGATION_PROGRESS_PATH,
  CURSOR_MODELS_PATH,
  CURSOR_MODELS_REFRESH_PATH,
  CURSOR_MODELS_SAVE_PATH,
  CURSOR_PROBE_PATH,
  CURSOR_SAVE_PATH,
  CURSOR_SAVED_KEY_PATH,
  CURSOR_STATUS_PATH,
} from '../src/status-paths.ts'
import type { CursorProbeDto, CursorStatusDto } from '../src/status-paths.ts'
import { handleCursorWeb, isLoopbackRequest } from '../src/web-status.ts'
import type { CursorWebDeps } from '../src/web-status.ts'

const KEY = 'crsr_example_key_0123456789abcdef'

const configured: CursorStatusDto = {
  schemaVersion: 1,
  configured: true,
  status: '已配置',
  source: 'settings',
  mask: 'crsr…cdef',
  fingerprint: 'key-a9f1c29f5c1c7604',
  sdkVersion: '1.4.1',
}

const unconfigured: CursorStatusDto = {
  schemaVersion: 1,
  configured: false,
  status: '未配置',
  sdkVersion: null,
}

const invalidProbe: CursorProbeDto = {
  schemaVersion: 1,
  kind: 'invalid-key',
  sdkVersion: '1.4.1',
  message: 'Key 无效。请到 Cursor Dashboard 重新生成 API Key。',
}

let server: Server | undefined
let saved = ''
let saveCalls = 0

function deps(overrides: Partial<CursorWebDeps> = {}): CursorWebDeps {
  return {
    status: async () => unconfigured,
    probe: async () => invalidProbe,
    save: async (apiKey) => {
      saveCalls += 1
      saved = apiKey
      return configured
    },
    models: async () => ({
      schemaVersion: 1,
      kind: 'missing-key',
      selectionSaved: false,
      imageSelectionSaved: false,
      models: [],
    }),
    refreshModels: async () => ({
      schemaVersion: 1,
      kind: 'ok',
      selectionSaved: false,
      imageSelectionSaved: false,
      models: [],
    }),
    saveModels: async () => ({
      schemaVersion: 1,
      kind: 'ok',
      selectionSaved: true,
      imageSelectionSaved: true,
      models: [],
    }),
    ...overrides,
  }
}

async function listen(handlers: CursorWebDeps): Promise<number> {
  server = createServer((req, res) => {
    void handleCursorWeb(req, res, handlers)
  })
  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

const send = sendLoopback

describe('浏览器路由只接受回环来源', () => {
  afterEach(async () => {
    saved = ''
    saveCalls = 0
    if (server === undefined) return
    const closing = server
    server = undefined
    await new Promise<void>((resolve, reject) => {
      closing.close(error => error ? reject(error) : resolve())
    })
  })

  it('保存的 Key 仅在主动读取时返回，环境变量来源和无权限请求不返回明文', async () => {
    const readKey = vi.fn(async () => KEY)
    const port = await listen(deps({
      savedKey: readKey,
      auth: {
        admit: () => undefined,
        auth: { read: async () => ({ status: { mode: 'api-key' } }) } as never,
      },
    }))
    const response = await send(port, { path: CURSOR_SAVED_KEY_PATH, method: 'GET', origin: 'http://localhost:8080' })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ schemaVersion: 1, apiKey: KEY })
    expect(readKey).toHaveBeenCalledOnce()
    expect((await send(port, { path: CURSOR_SAVED_KEY_PATH, method: 'POST' })).status).toBe(405)
    expect(readKey).toHaveBeenCalledOnce()
  })

  it('读取 Key 接口在浏览器会话校验失败时不读取凭据', async () => {
    const readKey = vi.fn(async () => KEY)
    const port = await listen(deps({
      savedKey: readKey,
      auth: {
        admit: () => 403,
        auth: { read: async () => ({ status: { mode: 'api-key' } }) } as never,
      },
    }))
    const response = await send(port, { path: CURSOR_SAVED_KEY_PATH, method: 'GET', origin: 'http://localhost:8080' })
    expect(response.status).toBe(403)
    expect(response.body).not.toContain(KEY)
    expect(readKey).not.toHaveBeenCalled()
  })

  it('委派路由只读、按会话查询，设置与进度不暴露目录或帧内容', async () => {
    const port = await listen(deps({
      delegation: {
        settings: () => ({
          enabled: true, permissionMode: 'edit', sessionContinuity: 'auto',
          workingDir: 'hidden-workspace', allowedDirs: [],
        }),
        progress: (sessionId) => sessionId === 'dsh-active'
          ? { toolCalls: 2, chars: 7, toolName: 'hidden-tool', text: KEY }
          : null,
      },
    }))
    const request = (path: string, method = 'GET', origin = 'http://localhost:8080') => send(port, { path, method, origin })
    const prefs = await request(CURSOR_DELEGATION_PREFS_PATH)
    expect(prefs.status).toBe(200)
    expect(JSON.parse(prefs.body)).toEqual({ enabled: true, permissionMode: 'edit', sessionContinuity: 'auto' })
    const path = `${CURSOR_DELEGATION_PROGRESS_PATH}?sessionId=dsh-active`
    const progress = await request(path)
    expect(progress.status).toBe(200)
    expect(JSON.parse(progress.body)).toEqual({ toolCalls: 2, chars: 7 })
    expect(JSON.parse((await request(`${CURSOR_DELEGATION_PROGRESS_PATH}?sessionId=dsh-other`)).body)).toBeNull()
    expect((await request(CURSOR_DELEGATION_PROGRESS_PATH)).status).toBe(400)
    expect((await request(path, 'POST')).status).toBe(405)
    expect((await request(CURSOR_DELEGATION_PREFS_PATH, 'POST')).status).toBe(405)
    expect((await request(path, 'GET', 'https://outside.example')).status).toBe(403)
  })

  it('外站来源被拒绝，而且保存不会发生', async () => {
    const port = await listen(deps())
    for (const path of [
      CURSOR_STATUS_PATH,
      CURSOR_PROBE_PATH,
      CURSOR_SAVE_PATH,
      CURSOR_MODELS_PATH,
      CURSOR_MODELS_REFRESH_PATH,
      CURSOR_MODELS_SAVE_PATH,
    ]) {
      const method = path === CURSOR_STATUS_PATH || path === CURSOR_MODELS_PATH ? 'GET' : 'POST'
      const answer = await send(port, {
        path,
        method,
        origin: 'https://evil.example',
        ...(method === 'POST'
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ apiKey: KEY }),
            }
          : {}),
      })
      expect(answer.status).toBe(403)
      expect(answer.body).not.toContain(KEY)
    }
    const dotted = await send(port, {
      path: CURSOR_SAVE_PATH,
      method: 'POST',
      origin: 'http://127.0.0.1.evil.example',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: KEY }),
    })
    expect(dotted.status).toBe(403)
    expect(saveCalls).toBe(0)
  })

  it('缺省 Origin 时，Host 不是回环地址就拒绝保存', async () => {
    const port = await listen(deps())
    const answer = await send(port, {
      path: CURSOR_SAVE_PATH,
      method: 'POST',
      headers: {
        host: 'foreign.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ apiKey: KEY }),
    })
    expect(answer.status).toBe(403)
    expect(saveCalls).toBe(0)
    expect(answer.body).not.toContain(KEY)
  })

  it('缺省 Origin 但连的是本机时，仍可以读状态', async () => {
    const port = await listen(deps())
    const answer = await send(port, {
      path: CURSOR_STATUS_PATH,
      method: 'GET',
    })
    expect(answer.status).toBe(200)
    expect(answer.body).toContain('未配置')
  })

  it('回环来源可以读状态、探测和保存，响应里没有明文 Key', async () => {
    const port = await listen(deps())
    const status = await send(port, {
      path: CURSOR_STATUS_PATH,
      method: 'GET',
      origin: 'http://127.0.0.1:8080',
    })
    expect(status.status).toBe(200)
    expect(status.headers['cache-control']).toBe('no-store')
    expect(status.body).toContain('未配置')

    const probe = await send(port, {
      path: CURSOR_PROBE_PATH,
      method: 'POST',
      origin: 'http://localhost:8080',
    })
    expect(probe.status).toBe(200)
    expect(probe.body).toContain('"kind":"invalid-key"')
    expect(probe.body).not.toContain(KEY)

    const save = await send(port, {
      path: CURSOR_SAVE_PATH,
      method: 'POST',
      origin: 'http://[::1]:8080',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: KEY }),
    })
    expect(save.status).toBe(200)
    expect(save.body).toContain('crsr…cdef')
    expect(save.body).toContain('"source":"settings"')
    expect(save.body).not.toContain(KEY)
    expect(saved).toBe(KEY)

    const form = await send(port, {
      path: CURSOR_SAVE_PATH,
      method: 'POST',
      origin: 'http://127.0.0.1:9',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `apiKey=${encodeURIComponent(KEY)}`,
    })
    expect(form.status).toBe(200)
    expect(form.body).not.toContain(KEY)
  })

  it('参数字典是数组时不保存模型设置', async () => {
    let modelSaves = 0
    const port = await listen(deps({
      saveModels: async () => {
        modelSaves += 1
        return {
          schemaVersion: 1,
          kind: 'ok',
          selectionSaved: true,
          imageSelectionSaved: true,
          models: [],
        }
      },
    }))
    const answer = await send(port, {
      path: CURSOR_MODELS_SAVE_PATH,
      method: 'POST',
      origin: 'http://127.0.0.1:8080',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabledModelIds: ['default'],
        contextByModel: {},
        thinkingByModel: [],
        paramsByModel: {},
        maxModeModelIds: [],
        imageModelIds: [],
      }),
    })
    expect(answer.status).toBe(400)
    expect(modelSaves).toBe(0)
  })

  it('保存失败时不把异常原文返回去', async () => {
    const port = await listen(deps({
      save: async () => {
        throw new Error(`disk full ${KEY}`)
      },
    }))
    const answer = await send(port, {
      path: CURSOR_SAVE_PATH,
      method: 'POST',
      origin: 'http://127.0.0.1:8080',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: KEY }),
    })
    expect(answer.status).toBe(500)
    expect(answer.body).not.toContain(KEY)
    expect(answer.body).toContain('request failed')
  })

  it('Host 是回环但连接来自其他地址时拒绝', () => {
    expect(isLoopbackRequest({
      headers: { host: '127.0.0.1:8080' },
      socket: { remoteAddress: '10.1.2.3' },
    })).toBe(false)
    expect(isLoopbackRequest({
      headers: { host: '[::1]:8080' },
      socket: { remoteAddress: '::1' },
    })).toBe(true)
    expect(isLoopbackRequest({
      headers: { host: '127.0.0.1:9', origin: 'http://[::1]:8080' },
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    })).toBe(true)
  })
})
