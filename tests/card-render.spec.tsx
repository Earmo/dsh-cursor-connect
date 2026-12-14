// @vitest-environment jsdom
import * as React from 'react'
import { act as actFromReact } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CursorCard } from '../src/client/CursorCard.tsx'
import { CursorSettingsCard } from '../src/client/CursorSettingsCard.tsx'
import type { CursorSettingsScope } from '../src/client/settings-write.ts'
import {
  CURSOR_AUTH_PATHS,
  CURSOR_LOGIN_HEADER,
  CURSOR_MODELS_PATH,
  CURSOR_MODELS_REFRESH_PATH,
  CURSOR_MODELS_SAVE_PATH,
  CURSOR_PROBE_PATH,
  CURSOR_SAVE_PATH,
  CURSOR_SAVED_KEY_PATH,
  CURSOR_STATUS_PATH,
} from '../src/status-paths.ts'
import type { CursorModelDraft, CursorModelsDto, CursorProbeDto, CursorStatusDto } from '../src/status-paths.ts'
import { cursorLocales, zh } from '../src/client/locales.ts'
import type { CursorSettingsKey } from '../src/client/locales.ts'
import { installPluginStyle } from '../src/client/style-injector.ts'
import { CURSOR_CARD_CSS } from '../src/client/styles.ts'
import { draftFromRows } from '../src/model-derive.ts'

const act: typeof actFromReact = ((React as unknown as { act?: typeof actFromReact }).act
  ?? actFromReact) as typeof actFromReact

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t = (key: CursorSettingsKey): string => zh[key]

describe('设置卡片', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  it('从账号登录按钮进入授权，链接只在等待期间显示，取消后仅显示所选认证方式', async () => {
    const flowId = 'x'.repeat(43)
    const url = 'https://cursor.com/loginDeepControl?challenge=example'
    let waiting = false
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === CURSOR_STATUS_PATH) return Response.json({
        schemaVersion: 1, configured: false, status: '未配置', sdkVersion: '1.4.1', browserLoginAvailable: true,
      })
      if (path === CURSOR_AUTH_PATHS.status) return Response.json({
        schemaVersion: 1, mode: 'browser-login', state: 'signed-out', connection: 'unchecked', busy: waiting, generation: 0,
      })
      if (path === CURSOR_AUTH_PATHS.mode) return Response.json({
        schemaVersion: 1, mode: 'api-key', state: 'signed-out', connection: 'unchecked', busy: false, generation: 1,
      })
      if (path === CURSOR_AUTH_PATHS.login) {
        waiting = true
        return Response.json({ schemaVersion: 1, flowId, phase: 'starting' }, { status: 202 })
      }
      if (path === CURSOR_AUTH_PATHS.flow || path === CURSOR_AUTH_PATHS.cancel) {
        expect(new Headers(init?.headers).get(CURSOR_LOGIN_HEADER)).toBe(flowId)
        if (path === CURSOR_AUTH_PATHS.cancel) {
          waiting = false
          return Response.json({ schemaVersion: 1, flowId, phase: 'cancelled' })
        }
        return Response.json({ schemaVersion: 1, flowId, phase: 'waiting', authorizationUrl: url })
      }
      return Response.json({}, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const button = (label: string) => Array.from(container.querySelectorAll('button')).find(node => node.textContent === label)
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => { root.render(<CursorSettingsCard t={t} />) })
      await act(async () => { container.querySelector<HTMLInputElement>('input[value="browser-login"]')?.click() })
      expect(container.querySelector('input[type=password]')).toBeNull()
      expect(button('登录 Cursor 账号')?.disabled).toBe(false)
      await act(async () => { button('登录 Cursor 账号')?.click() })
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      const link = container.querySelector<HTMLAnchorElement>('.dsm-cursor-auth a')
      expect(link?.href).toBe(url)
      expect(link?.rel).toBe('noopener noreferrer')
      await act(async () => { button('取消登录')?.click() })
      expect(container.querySelector('.dsm-cursor-auth a')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(container.querySelector('input[type=password]')).toBeNull()
      await act(async () => { container.querySelector<HTMLInputElement>('input[value="api-key"]')?.click() })
      expect(fetchMock.mock.calls.filter(([path]) => path === CURSOR_AUTH_PATHS.mode)).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(container.querySelector('input[type=password]')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('退出账号后认证单选和 API Key 输入仍可操作', async () => {
    let signedIn = true
    const authStatus = () => Response.json(signedIn ? {
      schemaVersion: 1, mode: 'browser-login', state: 'signed-in', connection: 'ready', busy: false,
      account: 'someone@example.com', expiresAtMs: Date.now() + 60_000, generation: 0,
    } : {
      schemaVersion: 1, mode: 'browser-login', state: 'signed-out', connection: 'unchecked', busy: false, generation: 1,
    })
    const confirmMock = vi.fn(() => false)
    vi.stubGlobal('confirm', confirmMock)
    const fetchMock = vi.fn(async (path: string) => {
      if (path === CURSOR_STATUS_PATH) return Response.json({
        schemaVersion: 1, configured: false, status: '未配置', sdkVersion: '1.4.1', browserLoginAvailable: true,
      })
      if (path === CURSOR_AUTH_PATHS.status) return authStatus()
      if (path === CURSOR_AUTH_PATHS.logout) {
        signedIn = false
        return authStatus()
      }
      if (path === CURSOR_AUTH_PATHS.mode) return Response.json({
        schemaVersion: 1, mode: 'api-key', state: 'signed-out', connection: 'unchecked', busy: false, generation: 2,
      })
      return Response.json({}, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    const accountActions = Array.from(container.querySelectorAll<HTMLButtonElement>('.dsm-cursor-auth-actions button')).map(button => button.textContent)
    expect(accountActions).toEqual(['探测连通性', '重新登录', '退出账号'])
    const logout = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '退出账号')
    await act(async () => { logout?.click() })
    expect(fetchMock.mock.calls.some(([path]) => path === CURSOR_AUTH_PATHS.logout)).toBe(false)
    confirmMock.mockReturnValue(true)
    await act(async () => { logout?.click() })
    expect(globalThis.confirm).toHaveBeenCalledWith('确定退出当前 Cursor 账号吗？本插件保存的账号凭据将被移除。')
    const modes = Array.from(container.querySelectorAll<HTMLInputElement>('input[name="cursor-auth-mode"]'))
    expect(modes.every(input => !input.disabled)).toBe(true)
    await act(async () => { container.querySelector<HTMLInputElement>('input[value="api-key"]')?.click() })
    await vi.waitFor(() => { expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.disabled).toBe(false) })
    expect(Array.from(container.querySelectorAll<HTMLButtonElement>('.dsm-cursor-key-actions button')).map(button => button.textContent))
      .toEqual(['探测连通性', '保存 Key'])
  })

  it('未登录时选择账号只展开登录面板，不请求旧模式切换', async () => {
    const fetchMock = vi.fn(async (path: string) => {
      if (path === CURSOR_STATUS_PATH) return Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1',
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604', browserLoginAvailable: true,
      })
      if (path === CURSOR_AUTH_PATHS.status) return Response.json({
        schemaVersion: 1, mode: 'api-key', state: 'signed-out', connection: 'unchecked', busy: false, generation: 0,
      })
      return Response.json({}, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await act(async () => { container.querySelector<HTMLInputElement>('input[value="browser-login"]')?.click() })
    expect(container.querySelector('input[type=password]')).toBeNull()
    expect(Array.from(container.querySelectorAll('button')).some(button => button.textContent === '登录 Cursor 账号' && !button.disabled)).toBe(true)
    expect(fetchMock.mock.calls.some(([path]) => path === CURSOR_AUTH_PATHS.mode)).toBe(false)
  })

  it('已有登录记录时切回 Key 失败会恢复账号面板并保留模型草稿', async () => {
    const fetchMock = vi.fn(async (path: string) => {
      if (path === CURSOR_STATUS_PATH) return Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1',
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604', browserLoginAvailable: true,
      })
      if (path === CURSOR_AUTH_PATHS.status) return Response.json({
        schemaVersion: 1, mode: 'browser-login', state: 'signed-in', connection: 'ready', busy: false,
        account: 'someone@example.com', expiresAtMs: Date.now() + 60_000,
        generation: fetchMock.mock.calls.filter(([requestPath]) => requestPath === CURSOR_AUTH_PATHS.mode).length,
      })
      if (path === CURSOR_MODELS_PATH) return Response.json({
        schemaVersion: 1, kind: 'ok', selectionSaved: true, imageSelectionSaved: true,
        models: [{ id: 'default', name: 'Default', enabled: false, params: [], maxAvailable: false, maxEnabled: false, image: 'unknown', imageEnabled: false }],
      })
      if (path === CURSOR_AUTH_PATHS.mode) return Response.json({ kind: 'login-failed' }, { status: 409 })
      return Response.json({}, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await vi.waitFor(() => { expect(container.querySelector('input[name="enabled:default"]')).not.toBeNull() })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => { container.querySelector<HTMLInputElement>('input[name="enabled:default"]')?.click() })
      expect(container.querySelector<HTMLInputElement>('input[name="enabled:default"]')?.checked).toBe(true)
      expect(container.querySelector('[data-field="browser-auth"]')?.textContent).toBe('已连接 Cursor 账号')

      await act(async () => { container.querySelector<HTMLInputElement>('input[value="api-key"]')?.click() })
      await vi.waitFor(() => { expect(container.querySelector('.dsm-cursor-auth')?.textContent).toContain('Cursor 登录失败，请重试。') })
      expect(container.querySelector<HTMLInputElement>('input[value="browser-login"]')?.checked).toBe(true)
      expect(container.querySelector('input[type=password]')).toBeNull()
      expect(container.querySelector<HTMLInputElement>('input[name="enabled:default"]')?.checked).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('清除按钮确认后清空已保存 Key，取消时不发请求', async () => {
    let configured = true
    const confirmMock = vi.fn(() => false)
    vi.stubGlobal('confirm', confirmMock)
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === CURSOR_SAVE_PATH) {
        configured = false
        expect(JSON.parse(String(init?.body))).toEqual({ apiKey: '' })
      }
      return Response.json({
        schemaVersion: 1, configured, status: configured ? '已配置' : '未配置', sdkVersion: '1.4.1',
        ...configured ? { source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604' } : {},
      })
    }))
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    const clear = () => Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
    expect(clear()?.disabled).toBe(false)
    await act(async () => { clear()?.click() })
    expect(confirmMock).toHaveBeenCalledWith('确定清除本插件保存的 API Key 吗？')
    expect(container.querySelector('[data-field="mask"]')).not.toBeNull()

    confirmMock.mockReturnValue(true)
    await act(async () => { clear()?.click() })
    await vi.waitFor(() => { expect(container.querySelector('[data-field="key-clear-status"]')?.textContent).toBe('已清除保存的 Key。') })
    expect(container.querySelector('[data-field="mask"]')).toBeNull()
    expect(clear()?.disabled).toBe(true)
  })

  it('清除后环境变量 Key 仍生效时说明来源，且不提供重复清除', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true))
    let source: 'settings' | 'env' = 'settings'
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === CURSOR_SAVE_PATH) source = 'env'
      return Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1',
        source, mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
      })
    }))
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
    await act(async () => { clear?.click() })
    await vi.waitFor(() => { expect(container.querySelector('[data-field="source"]')?.textContent).toBe('环境变量') })
    expect(container.querySelector('[data-field="key-clear-status"]')?.textContent).toBe('已清除保存的 Key。 环境变量中的 Key 仍然生效。')
    expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.value).toBe('')
    expect(container.querySelector<HTMLButtonElement>('.dsm-cursor-icon-danger')?.disabled).toBe(true)
  })

  it.each(['settings', 'vault'])('重新打开设置时显示 %s 来源的已保存 Key 掩码', async (source) => {
    const fetchMock = vi.fn(async (path: string) => {
      if (path === CURSOR_STATUS_PATH) return Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1',
        source, mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
      })
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    await act(async () => { root.render(<CursorSettingsCard t={t} />) })

    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
    expect(container.querySelector('input[name="apiKey"]')).toBeNull()
    expect(fetchMock.mock.calls.some(([path]) => path === CURSOR_SAVED_KEY_PATH)).toBe(false)
  })

  it('已保存 Key 默认掩码，可查看、复制和隐藏，状态变化后收起明文', async () => {
    let storedKey: string | undefined = 'crsr_example_key_0123456789abcdef'
    const copy = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
    const fetchMock = vi.fn(async (path: string) => {
      if (path === CURSOR_SAVED_KEY_PATH) return storedKey === undefined
        ? Response.json({ error: 'saved key not found' }, { status: 404 })
        : Response.json({ schemaVersion: 1, apiKey: storedKey })
      return Response.json({
        schemaVersion: 1, configured: storedKey !== undefined, status: storedKey === undefined ? '未配置' : '已配置',
        sdkVersion: '1.4.1', ...storedKey === undefined ? {} : {
          source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
    const button = (label: string) => Array.from(container.querySelectorAll('button')).find(node => node.getAttribute('aria-label') === label)
    await act(async () => { button('查看 Key')?.click() })
    await vi.waitFor(() => { expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe(storedKey) })
    await act(async () => { button('复制已保存 Key')?.click() })
    await vi.waitFor(() => { expect(container.querySelector('[data-field="saved-key-notice"]')?.textContent).toBe('已复制保存的 Key。') })
    expect(copy).toHaveBeenCalledWith(storedKey)
    await act(async () => { button('隐藏 Key')?.click() })
    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
    await act(async () => { button('编辑已保存 Key')?.click() })
    expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.value).toBe(storedKey)
    expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.type).toBe('password')
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false)
    storedKey = undefined
    vi.stubGlobal('confirm', vi.fn(() => true))
    await act(async () => { button('清除已保存 Key')?.click() })
    await vi.waitFor(() => { expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.value).toBe('') })
  })

  it('编辑已保存 Key 时，读取失败保留掩码，重试成功后回填保存值', async () => {
    let reads = 0
    let failRead = true
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === CURSOR_SAVED_KEY_PATH) {
        reads += 1
        return failRead
          ? Response.json({ error: 'saved key not found' }, { status: 404 })
          : Response.json({ schemaVersion: 1, apiKey: 'crsr_example_key_0123456789abcdef' })
      }
      return Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1',
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
      })
    }))
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
    expect(container.querySelector('input[name="apiKey"]')).toBeNull()
    expect(container.querySelector('[data-field="saved-key-notice"]')?.textContent).toContain('无法读取')
    failRead = false
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    await vi.waitFor(() => { expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.value).toBe('crsr_example_key_0123456789abcdef') })
    expect(reads).toBe(2)
  })

  it('用家族卡片外观显示未配置', () => {
    act(() => { root.render(<CursorCard t={t} />) })
    const card = container.querySelector('.dsm-plugin-card')
    expect(card).not.toBeNull()
    expect(card?.classList.contains('dsm-plugin-card-open')).toBe(true)
    expect(container.querySelector('.dsm-plugin-card-title')?.textContent).toBe('Cursor')
    expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe('未配置')
    expect(container.querySelector('[data-field="sdk"]')?.textContent).toBe('状态未知')
  })

  it.each([
    { language: 'zh', sdkVersion: '1.4.1', sdkText: '1.4.1', keyText: '未配置' },
    { language: 'zh', sdkVersion: null, sdkText: '未检测到版本', keyText: '未配置' },
    { language: 'zh', sdkVersion: '', sdkText: '状态未知', keyText: '未配置' },
    { language: 'en', sdkVersion: '1.4.1', sdkText: '1.4.1', keyText: 'Not configured' },
    { language: 'en', sdkVersion: null, sdkText: 'Version not detected', keyText: 'Not configured' },
    { language: 'en', sdkVersion: '', sdkText: 'Status unknown', keyText: 'Not configured' },
  ] as const)('未配置 Key 时 SDK 显示 $sdkText（$language）', ({ language, sdkVersion, sdkText, keyText }) => {
    const status = { schemaVersion: 1, configured: false, status: '未配置', sdkVersion } satisfies CursorStatusDto
    act(() => { root.render(<CursorCard t={key => cursorLocales[language][key]} status={status} />) })

    expect(container.querySelector('[data-field="sdk"]')?.textContent).toBe(sdkText)
    expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe(keyText)
    expect(container.querySelector('[data-field="mask"], [data-field="source"], [data-field="fingerprint"]')).toBeNull()
    expect(container.querySelector('[data-field="probe"]')?.textContent).toBe('')
  })

  it.each([
    ['invalid-key', 'Key 无效。请到 Cursor Dashboard 重新生成 API Key。'],
    ['network', '网络不可达。请稍后再试。'],
    ['other', '探测失败。请检查本机 SDK 是否安装。'],
    ['missing-key', '未配置'],
  ] satisfies [CursorProbeDto['kind'], string][])('按状态文档显示掩码和来源，探测结果 %s 使用受控文案', (kind, text) => {
    const key = 'crsr_example_key_0123456789abcdef'
    const sdkPath = '/example/cursor-sdk'
    act(() => {
      root.render(
        <CursorCard
          t={t}
          status={{
            schemaVersion: 1,
            configured: true,
            status: '已配置',
            source: 'settings',
            mask: 'crsr…cdef',
            fingerprint: 'key-a9f1c29f5c1c7604',
            sdkVersion: '1.4.1',
          }}
          probe={{
            schemaVersion: 1,
            kind,
            sdkVersion: '1.4.1',
            message: `泄漏 ${key} ${sdkPath}`,
          }}
        />,
      )
    })
    expect(container.querySelector('[data-field="mask"]')?.textContent).toBe('crsr…cdef')
    expect(container.querySelector('[data-field="source"]')?.textContent).toBe('设置')
    expect(container.querySelector('[data-field="fingerprint"]')?.textContent).toBe('key-a9f1c29f5c1c7604')
    expect(container.querySelector('[data-field="sdk"]')?.textContent).toBe('1.4.1')
    expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe('已配置')
    const probeText = container.querySelector('[data-field="probe"]')?.textContent ?? ''
    expect(probeText).toBe(text)
    expect(container.textContent).not.toContain(key)
    expect(container.textContent).not.toContain(sdkPath)
  })

  it('探测进行中、成功和失败都在状态区给出可见反馈', () => {
    const status = { schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1' } satisfies CursorStatusDto
    const render = (props: Partial<React.ComponentProps<typeof CursorCard>>): void => {
      act(() => { root.render(<CursorCard t={t} status={status} {...props} />) })
    }
    const probeText = (): string => container.querySelector('[data-field="probe"]')?.textContent ?? ''
    const probeClass = (): string => container.querySelector('[data-field="probe"]')?.className ?? ''

    render({})
    expect(probeText()).toBe('')
    expect(probeClass()).not.toContain('dsm-cursor-notice-working')

    render({ probing: true })
    expect(probeText()).toBe('正在探测连通性…')
    expect(probeClass()).toContain('dsm-cursor-notice-working')

    render({
      probing: false,
      probe: { schemaVersion: 1, kind: 'ok', sdkVersion: '1.4.1', modelCount: 2, message: '' },
    })
    expect(probeText()).toContain('连通正常')
    expect(probeClass()).toContain('dsm-cursor-notice-ok')

    render({ probe: 'unknown' })
    expect(probeText()).toBe('无法确认连通状态，请重试。')
    expect(probeClass()).toContain('dsm-cursor-notice-error')
  })

  it('刷新目录进行中、成功和失败都显示对应反馈', () => {
    const row = {
      id: 'a', name: 'A', enabled: true, params: [], maxAvailable: false, maxEnabled: false,
      image: 'unknown' as const, imageEnabled: false,
    }
    const render = (kind: 'ok' | 'refresh-failed', modelsBusy: boolean): void => {
      act(() => {
        root.render(
          <CursorCard
            t={t}
            showModels
            modelsBusy={modelsBusy}
            models={{
              schemaVersion: 1,
              kind,
              selectionSaved: true,
              imageSelectionSaved: true,
              models: kind === 'ok' ? [row] : [],
            }}
            modelDraft={{
              enabledModelIds: [], contextByModel: {}, thinkingByModel: {}, paramsByModel: {}, maxModeModelIds: [], imageModelIds: [],
            }}
          />,
        )
      })
    }
    const notice = (): DOMTokenList | undefined => container.querySelector('[data-field="models-status"]')?.classList

    render('ok', true)
    expect(container.querySelector('[data-field="models-status"]')?.textContent).toBe('正在刷新模型目录…')
    expect(notice()?.contains('dsm-cursor-notice-working')).toBe(true)

    render('ok', false)
    expect(container.querySelector('[data-field="models-status"]')?.textContent).toBe('目录已刷新，可用模型 1 个。')
    expect(notice()?.contains('dsm-cursor-notice-ok')).toBe(true)

    render('refresh-failed', false)
    expect(container.querySelector('[data-field="models-status"]')?.textContent).toContain('目录刷新失败')
    expect(notice()?.contains('dsm-cursor-notice-error')).toBe(true)
  })

  it('探测成功时显示 SDK 版本和可用模型数', () => {
    act(() => {
      root.render(
        <CursorCard
          t={t}
          status={{
            schemaVersion: 1,
            configured: true,
            status: '已配置',
            source: 'env',
            mask: 'crsr…cdef',
            fingerprint: 'key-a9f1c29f5c1c7604',
            sdkVersion: '1.4.1',
          }}
          probe={{
            schemaVersion: 1,
            kind: 'ok',
            sdkVersion: '1.4.1',
            modelCount: 4,
            message: 'ignored',
          }}
        />,
      )
    })
    expect(container.querySelector('[data-field="source"]')?.textContent).toBe('环境变量')
    const probe = container.querySelector('[data-field="probe"]')?.textContent ?? ''
    expect(probe).toContain('连通正常')
    expect(probe).toContain('1.4.1')
    expect(probe).toContain('4')
  })

  it.each([
    { failure: 'HTTP 500', reply: (body: CursorProbeDto) => Response.json(body, { status: 500 }) },
    { failure: '非法 DTO', reply: (body: CursorProbeDto) => Response.json({ ...body, modelCount: body.message }) },
    { failure: '非法 JSON', reply: (body: CursorProbeDto) => new Response(body.message) },
    { failure: '网络失败', reply: (body: CursorProbeDto) => { throw new TypeError(body.message) } },
  ])('探测成功后遇到 $failure 显示未确认，再次成功时恢复', async ({ reply }) => {
    const sensitiveText = 'crsr_example_probe_secret'
    const result = {
      schemaVersion: 1,
      kind: 'ok',
      sdkVersion: '1.4.1',
      modelCount: 2,
      message: `probe response with ${sensitiveText}`,
    } satisfies CursorProbeDto
    const probeResponse = vi.fn<() => Promise<Response>>()
      .mockImplementationOnce(async () => Response.json(result))
      .mockImplementationOnce(async () => reply(result))
      .mockImplementationOnce(async () => Response.json({ ...result, modelCount: 3 }))
    const status = {
      schemaVersion: 1,
      configured: true,
      status: '已配置',
      source: 'settings',
      mask: 'crsr…cdef',
      sdkVersion: '1.4.1',
    } satisfies CursorStatusDto
    const models = {
      schemaVersion: 1,
      kind: 'ok',
      selectionSaved: true,
      imageSelectionSaved: false,
      models: [{
        id: 'example',
        name: 'Example Model',
        enabled: false,
        params: [],
        maxAvailable: false,
        maxEnabled: false,
        image: 'unknown',
        imageEnabled: false,
      }],
    } satisfies CursorModelsDto
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === CURSOR_PROBE_PATH) return probeResponse()
      if (url === CURSOR_STATUS_PATH) return Response.json(status)
      if (url === CURSOR_MODELS_PATH) return Response.json(models)
      if (url === CURSOR_SAVED_KEY_PATH) return Response.json({ schemaVersion: 1, apiKey: 'crsr_example_key_0123456789abcdef' })
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    const keyInput = () => container.querySelector<HTMLInputElement>('input[name="apiKey"]')
    const modelInput = () => container.querySelector<HTMLInputElement>('input[name="enabled:example"]')
    const probeText = () => container.querySelector('[data-field="probe"]')?.textContent
    const probeButton = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '探测连通性')
    const input = keyInput()
    const checkbox = modelInput()
    if (input === null || checkbox === null || probeButton === undefined) throw new Error('missing settings controls')
    const draft = 'crsr_example_unsaved_key'
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, draft)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      checkbox.click()
    })

    await act(async () => { probeButton.click() })
    expect(probeText()).toBe('连通正常。SDK 1.4.1，可用模型 2 个。')

    await act(async () => { probeButton.click() })
    expect(probeText()).toBe('无法确认连通状态，请重试。')
    expect(container.textContent).not.toContain(sensitiveText)
    expect(keyInput()?.value).toBe(draft)
    expect(container.querySelector('[data-field="mask"]')?.textContent).toBe('crsr…cdef')
    expect(modelInput()?.checked).toBe(true)
    expect(container.querySelector('.dsm-cursor-models-dirty')?.textContent).toBe('有未保存的修改')

    await act(async () => { probeButton.click() })
    expect(probeText()).toBe('连通正常。SDK 1.4.1，可用模型 3 个。')
    expect(container.textContent).not.toContain(sensitiveText)
    const requestedPaths = fetchMock.mock.calls.map(([input]) => String(input))
    expect(requestedPaths).not.toContain(CURSOR_SAVE_PATH)
    expect(requestedPaths).not.toContain(CURSOR_MODELS_SAVE_PATH)
    expect(requestedPaths).not.toContain(CURSOR_MODELS_REFRESH_PATH)
  })

  it('从状态路由渲染掩码，保存成功后清空输入框', async () => {
    const key = 'crsr_example_key_0123456789abcdef'
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === CURSOR_SAVED_KEY_PATH) return Response.json({ schemaVersion: 1, apiKey: 'crsr_example_old_key' })
      if (url.endsWith('/probe')) {
        return Response.json({
          schemaVersion: 1,
          kind: 'ok',
          sdkVersion: '1.4.1',
          modelCount: 2,
          message: `leak ${key}`,
        })
      }
      if (init?.method === 'POST') {
        return Response.json({
          schemaVersion: 1,
          configured: true,
          status: '已配置',
          source: 'vault',
          mask: 'crsr…cdef',
          fingerprint: 'key-a9f1c29f5c1c7604',
          sdkVersion: '1.4.1',
        })
      }
      return Response.json({
        schemaVersion: 1,
        configured: true,
        status: '已配置',
        source: 'vault',
        mask: 'crsr…cdef',
        fingerprint: 'key-a9f1c29f5c1c7604',
        sdkVersion: '1.4.1',
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => {
      root.render(<CursorSettingsCard t={t} />)
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-field="mask"]')?.textContent).toBe('crsr…cdef')
    })
    expect(container.querySelector('[data-field="source"]')?.textContent).toBe('本地保管库')
    expect(container.textContent).not.toContain(key)
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    const input = container.querySelector<HTMLInputElement>('input[name="apiKey"]')
    const form = container.querySelector('form')
    if (input === null || form === null) throw new Error('missing form')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, key)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
    expect(container.querySelector('input[name="apiKey"]')).toBeNull()
    const posted = fetchMock.mock.calls.some((call) => JSON.stringify(call[1] ?? {}).includes(key))
    expect(posted).toBe(true)
    expect(container.textContent).not.toContain(key)
    const probe = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '探测连通性')
    await act(async () => {
      probe?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-field="probe"]')?.textContent).toContain('可用模型 2')
    })
    expect(container.textContent).not.toContain(key)
  })

  it('有 settingsScope 时，保存走作用域回写，不把 Key 发给保存路由', async () => {
    const key = 'crsr_example_key_0123456789abcdef'
    let written = ''
    const scope: CursorSettingsScope = {
      set: async (_field, value) => {
        written = String(value)
        return true
      },
      unset: async () => true,
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === CURSOR_SAVED_KEY_PATH) return Response.json({ schemaVersion: 1, apiKey: 'crsr_example_old_ab12' })
      if (init?.method === 'POST') {
        return Response.json({ error: 'save route should not be used' }, { status: 500 })
      }
      return Response.json({
        schemaVersion: 1,
        configured: true,
        status: '已配置',
        source: 'settings',
        mask: written === '' ? 'crsr…ab12' : 'crsr…cdef',
        fingerprint: 'key-a9f1c29f5c1c7604',
        sdkVersion: '1.4.1',
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => {
      root.render(<CursorSettingsCard t={t} settingsScope={scope} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    const input = container.querySelector<HTMLInputElement>('input[name="apiKey"]')
    const form = container.querySelector('form')
    if (input === null || form === null) throw new Error('missing form')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, key)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
    expect(written).toBe(key)
    const postedSave = fetchMock.mock.calls.some((call) => {
      const url = String(call[0])
      const method = (call[1] as RequestInit | undefined)?.method
      return url.includes('/__save') || method === 'POST'
    })
    expect(postedSave).toBe(false)
    expect(container.querySelector('[data-field="mask"]')?.textContent).toBe('crsr…cdef')
    expect(container.textContent).not.toContain(key)

    await act(async () => { root.render(null) })
    await act(async () => { root.render(<CursorSettingsCard t={t} settingsScope={scope} />) })
    expect(container.querySelector('.dsm-cursor-saved-key')?.textContent).toBe('crsr…cdef')
  })

  it('settingsScope 拒绝写入时，输入留着，也不请求保存路由', async () => {
    const key = 'crsr_example_key_0123456789abcdef'
    const scope: CursorSettingsScope = {
      set: async () => false,
      unset: async () => false,
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ error: 'refused' }, { status: 500 })
      return Response.json({
        schemaVersion: 1,
        configured: false,
        status: '未配置',
        sdkVersion: null,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => {
      root.render(<CursorSettingsCard t={t} settingsScope={scope} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    const input = container.querySelector<HTMLInputElement>('input[name="apiKey"]')
    const form = container.querySelector('form')
    if (input === null || form === null) throw new Error('missing form')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, key)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(container.querySelector<HTMLInputElement>('input[name="apiKey"]')?.value).toBe(key)
    const posted = fetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'POST')
    expect(posted).toBe(false)
    expect(container.textContent).not.toContain(key)
  })

  it('留空提交不会清除 Key，专用清除按钮确认后才清空设置和保管库', async () => {
    let unsetCalls = 0
    const scope: CursorSettingsScope = {
      set: async () => true,
      unset: async () => {
        unsetCalls += 1
        return true
      },
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return Response.json({
        schemaVersion: 1,
        configured: true,
        status: '已配置',
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
        sdkVersion: null,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('confirm', vi.fn(() => true))
    await act(async () => {
      root.render(<CursorSettingsCard t={t} settingsScope={scope} />)
    })
    const form = container.querySelector('form')
    if (form === null) throw new Error('missing form')
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(unsetCalls).toBe(0)
    expect(fetchMock.mock.calls.some(([path]) => path === CURSOR_SAVE_PATH)).toBe(false)
    vi.stubGlobal('confirm', vi.fn(() => true))
    const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
    await act(async () => { clear?.click() })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(CURSOR_SAVE_PATH, expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ apiKey: '' }),
      }))
    })
  })

  it.each([
    { canRefresh: true, label: '未配置', sdkText: '1.4.1' },
    { canRefresh: false, label: 'Key 状态未知', sdkText: '状态未知' },
  ])('清除响应断连后显示 $label，并提示未收到确认', async ({ canRefresh, label, sdkText }) => {
    let configured = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (input === CURSOR_SAVE_PATH) {
        configured = false
        throw new TypeError('connection closed')
      }
      if (input !== CURSOR_STATUS_PATH) return new Response(null, { status: 404 })
      if (!configured && !canRefresh) throw new TypeError('connection closed')
      return configured ? Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: '1.4.1',
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
      }) : Response.json({ schemaVersion: 1, configured: false, status: '未配置', sdkVersion: '1.4.1' })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('confirm', vi.fn(() => true))
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe('已配置')
    const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
    if (clear === undefined) throw new Error('missing clear button')

    await act(async () => { clear.click() })

    expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe(label)
    expect(container.querySelector('[data-field="sdk"]')?.textContent).toBe(sdkText)
    expect(container.querySelector('[data-field="mask"]')).toBeNull()
    expect(container.querySelector('[data-field="key-clear-status"][role="status"]')?.textContent)
      .toBe('未能确认 Key 是否已清除。')
    const requests = fetchMock.mock.calls.map(([path]) => path)
    expect(requests.filter(path => path === CURSOR_SAVE_PATH)).toHaveLength(1)
    expect(requests.filter(path => path === CURSOR_STATUS_PATH)).toHaveLength(2)
    expect(fetchMock.mock.lastCall).toEqual([CURSOR_STATUS_PATH, expect.objectContaining({ cache: 'no-store' })])
    expect(container.querySelector<HTMLButtonElement>('.dsm-cursor-icon-danger')?.disabled).toBe(true)
  })

  it.each(['超时', '卸载'])('清除后的状态回读挂起时，%s会取消请求', async (stop) => {
    let clearing = false
    const abortableRead = vi.fn((signal?: AbortSignal | null) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
    }))
    vi.stubGlobal('confirm', vi.fn(() => true))
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === CURSOR_SAVE_PATH) {
        clearing = true
        throw new TypeError('connection closed')
      }
      if (clearing) return abortableRead(init?.signal)
      return Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: null,
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
      })
    }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => { root.render(<CursorSettingsCard t={t} />) })
      const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
      if (clear === undefined) throw new Error('missing clear button')
      await act(async () => { clear.click() })
      expect(abortableRead).toHaveBeenCalledOnce()
      expect(container.querySelector('button[type="submit"]:disabled')).not.toBeNull()

      if (stop === '超时') {
        await act(async () => { await vi.runOnlyPendingTimersAsync() })
        expect(container.querySelector<HTMLButtonElement>('.dsm-cursor-icon-danger')?.disabled).toBe(true)
        expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe('Key 状态未知')
      } else {
        await act(async () => { root.render(null) })
      }

      expect(abortableRead.mock.lastCall?.[0]?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['响应头', '响应体'])('清除请求的%s挂起时，超时后提示并回读状态', async (stalled) => {
    const previous = {
      schemaVersion: 1, configured: true, status: '已配置', sdkVersion: null,
      source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
    }
    const pendingResponse = Promise.withResolvers<Response>()
    const pendingBody = Promise.withResolvers<unknown>()
    const response = Response.json(previous)
    vi.spyOn(response, 'json').mockReturnValue(pendingBody.promise)
    let statusReads = 0
    const requests = vi.fn(async (path: RequestInfo | URL, _init?: RequestInit) => {
      if (path === CURSOR_SAVE_PATH) return stalled === '响应头' ? pendingResponse.promise : response
      if (path !== CURSOR_STATUS_PATH) return new Response(null, { status: 404 })
      return Response.json(statusReads++ === 0
        ? previous
        : { schemaVersion: 1, configured: false, status: '未配置', sdkVersion: null })
    })
    vi.stubGlobal('fetch', requests)
    vi.stubGlobal('confirm', vi.fn(() => true))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => { root.render(<CursorSettingsCard t={t} />) })
      const description = container.querySelector('.dsm-plugin-card-description')
      expect(description?.textContent).toBe('已配置')
      const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
      if (clear === undefined) throw new Error('missing clear button')
      await act(async () => { clear.click() })
      await act(async () => { await vi.advanceTimersByTimeAsync(4_999) })
      expect(container.querySelector('button[type="submit"]:disabled')).not.toBeNull()

      await act(async () => { await vi.advanceTimersByTimeAsync(1) })

      expect(description?.textContent).toBe('未配置')
      expect(container.querySelector('[data-field="key-clear-status"]')?.textContent).toBe('未能确认 Key 是否已清除。')
      expect(container.querySelector<HTMLButtonElement>('.dsm-cursor-icon-danger')?.disabled).toBe(true)
      expect(statusReads).toBe(2)
      const posts = requests.mock.calls.filter(([path]) => path === CURSOR_SAVE_PATH)
      expect(posts).toHaveLength(1)
      expect(posts[0]?.[1]?.signal?.aborted).toBe(true)

      await act(async () => {
        pendingResponse.resolve(response)
        pendingBody.resolve(previous)
      })
      expect(description?.textContent).toBe('未配置')
    } finally {
      vi.useRealTimers()
    }
  })

  it('清除后到达的旧状态响应不能重新显示已配置', async () => {
    const initial = Promise.withResolvers<Response>()
    vi.stubGlobal('confirm', vi.fn(() => true))
    let clearing = false
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (input === CURSOR_STATUS_PATH) {
        if (!clearing) return Promise.resolve(Response.json({
          schemaVersion: 1, configured: true, status: '已配置', sdkVersion: null,
          source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
        }))
        return initial.promise
      }
      if (input === CURSOR_SAVE_PATH) clearing = true
      return Promise.resolve(Response.json({ schemaVersion: 1, configured: false, status: '未配置', sdkVersion: null }))
    }))
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await vi.waitFor(() => {
      const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
      expect(clear?.disabled).toBe(false)
    })
    const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
    await act(async () => { clear?.click() })

    await act(async () => {
      initial.resolve(Response.json({
        schemaVersion: 1, configured: true, status: '已配置', sdkVersion: null,
        source: 'settings', mask: 'crsr…cdef', fingerprint: 'key-a9f1c29f5c1c7604',
      }))
    })

    expect(container.querySelector('.dsm-plugin-card-description')?.textContent).toBe('未配置')
    expect(container.querySelector('[data-field="mask"]')).toBeNull()
  })

  it('清保管库失败时仍显示回退后的状态，空白输入留着', async () => {
    const scope: CursorSettingsScope = {
      set: async () => true,
      unset: async () => true,
    }
    let posts = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === CURSOR_SAVED_KEY_PATH) return Response.json({ schemaVersion: 1, apiKey: 'crsr_example_key_0123456789abcdef' })
      if (init?.method === 'POST') {
        posts += 1
        return Response.json({ error: 'request failed' }, { status: 500 })
      }
      return Response.json({
        schemaVersion: 1,
        configured: true,
        status: '已配置',
        source: 'vault',
        mask: 'crsr…cdef',
        fingerprint: 'key-a9f1c29f5c1c7604',
        sdkVersion: '1.4.1',
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('confirm', vi.fn(() => true))
    await act(async () => {
      root.render(<CursorSettingsCard t={t} settingsScope={scope} />)
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-field="mask"]')?.textContent).toBe('crsr…cdef')
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')?.click() })
    const input = container.querySelector<HTMLInputElement>('input[name="apiKey"]')
    const form = container.querySelector('form')
    if (input === null || form === null) throw new Error('missing form')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '   ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(posts).toBe(0)
    const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
    await act(async () => { clear?.click() })
    await vi.waitFor(() => { expect(posts).toBe(1) })
    expect(input.value).toBe('   ')
    expect(container.querySelector('[data-field="source"]')?.textContent).toBe('本地保管库')
    expect(container.querySelector('[data-field="key-clear-status"]')?.textContent).toBe('未能确认 Key 是否已清除。')
  })

  it('模型设置按名称、参数和能力开关分组，同时保留原有控件', () => {
    const models = {
      schemaVersion: 1 as const,
      kind: 'ok' as const,
      selectionSaved: true,
      imageSelectionSaved: true,
      models: [{
        id: 'composer-2.5',
        name: 'Composer 2.5',
        enabled: true,
        context: {
          id: 'context',
          label: 'context',
          values: [{ value: '200k', label: '200k' }, { value: '1m', label: '1M' }],
          defaultValue: '200k',
        },
        params: [{
          id: 'fast',
          label: 'Fast',
          values: [{ value: 'false', label: 'false' }, { value: 'true', label: 'true' }],
          defaultValue: 'false',
        }],
        maxAvailable: true,
        maxEnabled: false,
        image: 'supported' as const,
        imageEnabled: true,
      }],
    }
    act(() => {
      root.render(
        <CursorCard
          t={t}
          showModels
          models={models}
          modelDraft={draftFromRows(models.models)}
        />,
      )
    })

    const model = container.querySelector('.dsm-cursor-model')
    expect(model?.classList.contains('is-enabled')).toBe(true)
    expect(model?.querySelector('.dsm-cursor-model-heading input[name="enabled:composer-2.5"]')).not.toBeNull()
    expect(model?.querySelector('.dsm-cursor-model-options input[name="max:composer-2.5"]')).not.toBeNull()
    expect(model?.querySelector('.dsm-cursor-model-options input[name="image:composer-2.5"]')).not.toBeNull()
    expect(model?.querySelector('.dsm-cursor-model-controls select[name="context:composer-2.5"]')).not.toBeNull()
    expect(model?.querySelector('.dsm-cursor-model-controls select[name="fast:composer-2.5"]')).not.toBeNull()
    const name = model?.querySelector('.dsm-cursor-model-name')
    expect(name?.id).not.toBe('')
    expect(model?.getAttribute('aria-labelledby')).toBe(name?.id)
    expect(container.querySelector('.dsm-cursor-models-form > .dsm-cursor-section-heading .dsm-cursor-actions')).not.toBeNull()
    expect(container.querySelector('.dsm-cursor-models-form > .dsm-cursor-actions button[type="submit"]')?.textContent).toBe('保存模型')
  })

  it('模型勾选在保存前是草稿，放弃后回到原来的勾选', () => {
    const models = {
      schemaVersion: 1 as const,
      kind: 'ok' as const,
      selectionSaved: false,
      imageSelectionSaved: false,
      models: [
        {
          id: 'default',
          name: 'Default',
          enabled: true,
          params: [],
          maxAvailable: false,
          maxEnabled: false,
          image: 'unknown' as const,
          imageEnabled: false,
        },
        {
          id: 'composer-2.5',
          name: 'Composer 2.5',
          enabled: false,
          context: {
            id: 'context',
            label: 'context',
            values: [{ value: '200k', label: '200k' }, { value: '1m', label: '1M' }],
            defaultValue: '200k',
          },
          params: [{
            id: 'fast',
            label: 'Fast',
            values: [{ value: 'false', label: 'false' }, { value: 'true', label: 'true' }],
            defaultValue: 'false',
          }],
          maxAvailable: true,
          maxEnabled: false,
          image: 'unknown' as const,
          imageEnabled: false,
        },
      ],
    }
    const baseline: CursorModelDraft = {
      enabledModelIds: ['default'],
      contextByModel: {},
      thinkingByModel: {},
      paramsByModel: {},
      maxModeModelIds: [],
      imageModelIds: [],
    }
    const saved: unknown[] = []
    let draft = baseline
    const render = (): void => {
      root.render(
        <CursorCard
          t={t}
          status={{
            schemaVersion: 1,
            configured: true,
            status: '已配置',
            source: 'settings',
            mask: 'crsr…cdef',
            fingerprint: 'key-a9f1c29f5c1c7604',
            sdkVersion: '1.4.1',
          }}
          showModels
          models={models}
          modelDraft={draft}
          modelsDirty={draft.enabledModelIds.includes('composer-2.5')}
          onModelDraft={(next) => { draft = next }}
          onDiscardModels={() => { draft = baseline }}
          onSaveModels={(next) => { saved.push(next) }}
        />,
      )
    }
    act(() => { render() })
    expect(container.querySelector('[data-field="models-summary"]')?.textContent).toContain('已启用 1 个')
    expect(container.textContent).toContain('未经核实，默认保持关闭')
    const boxes = Array.from(container.querySelectorAll('[data-model] input[type="checkbox"]'))
    const composer = boxes.find(box => box instanceof HTMLInputElement && box.name === 'enabled:composer-2.5')
    if (!(composer instanceof HTMLInputElement)) throw new Error('missing composer checkbox')
    act(() => {
      composer.click()
      render()
    })
    expect(container.querySelector('.dsm-cursor-models-dirty')?.textContent).toBe('有未保存的修改')
    const save = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    act(() => { save?.click() })
    expect(saved).toEqual([{ ...baseline, enabledModelIds: ['default', 'composer-2.5'] }])
    const discard = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '放弃修改')
    act(() => {
      discard?.click()
      render()
    })
    const after = container.querySelector('input[name="enabled:composer-2.5"]')
    expect(after instanceof HTMLInputElement && after.checked).toBe(false)
    expect(container.querySelector('.dsm-cursor-models-dirty')).toBeNull()
  })

  it('保存模型失败时保留草稿，并提示可以重试', async () => {
    const models = {
      schemaVersion: 1,
      kind: 'ok' as const,
      selectionSaved: false,
      imageSelectionSaved: false,
      models: [{
        id: 'composer-2.5',
        name: 'Composer 2.5',
        enabled: false,
        params: [],
        maxAvailable: false,
        maxEnabled: false,
        image: 'unknown' as const,
        imageEnabled: false,
      }],
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/models/save')) return Response.json({ error: 'request failed' }, { status: 500 })
      if (url.includes('/models')) return Response.json(models)
      return Response.json({
        schemaVersion: 1,
        configured: true,
        status: '已配置',
        source: 'settings',
        mask: 'crsr…cdef',
        fingerprint: 'key-a9f1c29f5c1c7604',
        sdkVersion: '1.4.1',
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await vi.waitFor(() => {
      expect(container.querySelector('input[name="enabled:composer-2.5"]')).not.toBeNull()
    })
    const box = container.querySelector('input[name="enabled:composer-2.5"]')
    if (!(box instanceof HTMLInputElement)) throw new Error('missing checkbox')
    await act(async () => { box.click() })
    const save = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    await act(async () => { save?.click() })
    await vi.waitFor(() => {
      expect(container.textContent).toContain('保存失败，可重试')
    })
    expect(box.checked).toBe(true)
  })

  it('Max 关闭时不列出只属于 Max 的档位', () => {
    const models = {
      schemaVersion: 1 as const,
      kind: 'ok' as const,
      selectionSaved: true,
      imageSelectionSaved: false,
      models: [{
        id: 'composer-2.5',
        name: 'Composer 2.5',
        enabled: true,
        context: {
          id: 'context',
          label: 'context',
          values: [
            { value: '200k', label: '200k' },
            { value: '1m', label: '1M', requiresMax: true },
          ],
          defaultValue: '200k',
        },
        params: [],
        maxAvailable: true,
        maxEnabled: false,
        image: 'unknown' as const,
        imageEnabled: false,
      }],
    }
    const baseline: CursorModelDraft = {
      enabledModelIds: ['composer-2.5'],
      contextByModel: {},
      thinkingByModel: {},
      paramsByModel: {},
      maxModeModelIds: [],
      imageModelIds: [],
    }
    let draft: CursorModelDraft = baseline
    const render = (): void => {
      root.render(
        <CursorCard
          t={t}
          showModels
          models={models}
          modelDraft={draft}
          modelsDirty={draft.maxModeModelIds.length > 0}
          onModelDraft={(next) => { draft = next }}
        />,
      )
    }
    act(() => { render() })
    expect(container.textContent).not.toContain('1M')
    expect(container.textContent).toContain('这些档位要先打开 Max')
    const max = container.querySelector('input[name="max:composer-2.5"]')
    if (!(max instanceof HTMLInputElement)) throw new Error('missing max checkbox')
    act(() => {
      max.click()
      render()
    })
    expect(container.querySelector('select[name="context:composer-2.5"]')?.textContent).toContain('1M')
    expect(container.textContent).not.toContain('这些档位要先打开 Max')
  })

  it('Max 组合冲突时不能保存，并提示先打开 Max', () => {
    const draft: CursorModelDraft = {
      enabledModelIds: ['mixed'],
      contextByModel: { mixed: '1m' },
      thinkingByModel: {},
      paramsByModel: { mixed: { fast: 'true' } },
      maxModeModelIds: [],
      imageModelIds: [],
    }
    act(() => {
      root.render(
        <CursorCard
          t={t}
          showModels
          modelsDirty
          modelDraft={draft}
          models={{
            schemaVersion: 1,
            kind: 'ok',
            selectionSaved: true,
            imageSelectionSaved: false,
            models: [{
              id: 'mixed',
              name: 'Mixed',
              enabled: true,
              context: {
                id: 'context',
                label: 'context',
                values: [{ value: '200k', label: '200k' }, { value: '1m', label: '1M' }],
                defaultValue: '200k',
              },
              params: [{
                id: 'fast',
                label: 'Fast',
                values: [{ value: 'false', label: 'false' }, { value: 'true', label: 'true' }],
                defaultValue: 'false',
              }],
              variants: [
                { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'false' }] },
                { params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'false' }] },
                { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'true' }] },
                { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'true' }] },
              ],
              maxAvailable: true,
              maxEnabled: false,
              image: 'unknown',
              imageEnabled: false,
            }],
          }}
        />,
      )
    })
    expect(container.textContent).toContain('这个参数组合需要先打开 Max')
    const save = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    expect(save instanceof HTMLButtonElement && save.disabled).toBe(true)
  })

  it('已保存的 Max 组合打开卡片就会提示，不用先改草稿', () => {
    act(() => {
      root.render(
        <CursorCard
          t={t}
          showModels
          modelDraft={{
            enabledModelIds: ['mixed'],
            contextByModel: { mixed: '1m' },
            thinkingByModel: {},
            paramsByModel: { mixed: { fast: 'true' } },
            maxModeModelIds: [],
            imageModelIds: [],
          }}
          models={{
            schemaVersion: 1,
            kind: 'ok',
            selectionSaved: true,
            imageSelectionSaved: false,
            models: [{
              id: 'mixed',
              name: 'Mixed',
              enabled: true,
              context: {
                id: 'context',
                label: 'context',
                values: [{ value: '200k', label: '200k' }, { value: '1m', label: '1M' }],
                defaultValue: '200k',
              },
              params: [{
                id: 'fast',
                label: 'Fast',
                values: [{ value: 'false', label: 'false' }, { value: 'true', label: 'true' }],
                defaultValue: 'false',
              }],
              variants: [
                { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'false' }] },
                { params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'false' }] },
                { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'true' }] },
                { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'true' }] },
              ],
              maxAvailable: true,
              maxEnabled: false,
              image: 'unknown',
              imageEnabled: false,
            }],
          }}
        />,
      )
    })
    expect(container.textContent).toContain('这个参数组合需要先打开 Max')
    const save = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    expect(save instanceof HTMLButtonElement && save.disabled).toBe(true)
  })

  it('未勾选模型上的 Max 组合不挡住其他模型保存', () => {
    const mixed = {
      id: 'mixed',
      name: 'Mixed',
      enabled: false,
      context: {
        id: 'context',
        label: 'context',
        values: [{ value: '200k', label: '200k' }, { value: '1m', label: '1M' }],
        defaultValue: '200k',
      },
      params: [{
        id: 'fast',
        label: 'Fast',
        values: [{ value: 'false', label: 'false' }, { value: 'true', label: 'true' }],
        defaultValue: 'false',
      }],
      variants: [
        { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'false' }] },
        { params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'false' }] },
        { params: [{ id: 'context', value: '200k' }, { id: 'fast', value: 'true' }] },
        { isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'fast', value: 'true' }] },
      ],
      maxAvailable: true,
      maxEnabled: false,
      image: 'unknown' as const,
      imageEnabled: false,
    }
    const plain = {
      id: 'plain',
      name: 'Plain',
      enabled: true,
      params: [],
      maxAvailable: false,
      maxEnabled: false,
      image: 'unknown' as const,
      imageEnabled: false,
    }
    const render = (enabledModelIds: string[]): void => {
      act(() => {
        root.render(
          <CursorCard
            t={t}
            showModels
            modelsDirty
            modelDraft={{
              enabledModelIds,
              contextByModel: { mixed: '1m' },
              thinkingByModel: {},
              paramsByModel: { mixed: { fast: 'true' } },
              maxModeModelIds: [],
              imageModelIds: [],
            }}
            models={{
              schemaVersion: 1,
              kind: 'ok',
              selectionSaved: true,
              imageSelectionSaved: false,
              models: [plain, mixed],
            }}
          />,
        )
      })
    }
    render(['plain'])
    expect(container.textContent).not.toContain('这个参数组合需要先打开 Max')
    const allowed = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    expect(allowed instanceof HTMLButtonElement && allowed.disabled).toBe(false)
    render(['plain', 'mixed'])
    expect(container.textContent).toContain('这个参数组合需要先打开 Max')
    const blocked = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    expect(blocked instanceof HTMLButtonElement && blocked.disabled).toBe(true)
  })

  it('保存失败的提示在清除并重新配置后消失', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true))
    let configured = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/models/save')) return Response.json({ error: 'request failed' }, { status: 500 })
      if (url.includes('/models')) {
        return Response.json({
          schemaVersion: 1,
          kind: 'ok',
          selectionSaved: false,
          imageSelectionSaved: false,
          models: [{
            id: 'composer-2.5',
            name: 'Composer 2.5',
            enabled: false,
            params: [],
            maxAvailable: false,
            maxEnabled: false,
            image: 'unknown',
            imageEnabled: false,
          }],
        })
      }
      if (url.includes('/__save')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { apiKey?: string }
        configured = (body.apiKey ?? '').trim() !== ''
      }
      return Response.json({
        schemaVersion: 1,
        configured,
        status: configured ? '已配置' : '未配置',
        ...configured ? {
          source: 'settings' as const,
          mask: 'crsr…cdef',
          fingerprint: 'key-a9f1c29f5c1c7604',
        } : {},
        sdkVersion: '1.4.1',
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await vi.waitFor(() => {
      expect(container.querySelector('input[name="enabled:composer-2.5"]')).not.toBeNull()
    })
    const box = container.querySelector('input[name="enabled:composer-2.5"]')
    if (!(box instanceof HTMLInputElement)) throw new Error('missing checkbox')
    await act(async () => { box.click() })
    const saveModels = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '保存模型')
    await act(async () => { saveModels?.click() })
    await vi.waitFor(() => {
      expect(container.textContent).toContain('保存失败，可重试')
    })
    const setInput = async (value: string): Promise<void> => {
      const edit = container.querySelector<HTMLButtonElement>('button[aria-label="编辑已保存 Key"]')
      if (edit !== null) edit.click()
      await vi.waitFor(() => { expect(container.querySelector('input[name="apiKey"]')).not.toBeNull() })
      const key = container.querySelector('input[name="apiKey"]')
      const keyForm = container.querySelector('form')
      if (!(key instanceof HTMLInputElement) || keyForm === null) throw new Error('missing key form')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(key, value)
      key.dispatchEvent(new Event('input', { bubbles: true }))
      keyForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    }
    await act(async () => {
      const clear = Array.from(container.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === '清除已保存 Key')
      clear?.click()
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-field="key-clear-status"]')?.textContent).toContain('已清除保存的 Key。')
      expect(container.textContent).not.toContain('保存失败，可重试')
    })
    await vi.waitFor(() => { expect(container.querySelector('input[name="apiKey"]')).not.toBeNull() })
    await act(async () => { await setInput('crsr_example_key_0123456789abcdef') })
    await vi.waitFor(() => {
      expect(container.querySelector('input[name="enabled:composer-2.5"]')).not.toBeNull()
    })
    expect(container.textContent).not.toContain('保存失败，可重试')
    const discard = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '放弃修改')
    expect(discard instanceof HTMLButtonElement && discard.disabled).toBe(true)
  })

  it('编辑其他模型时，刷新回来的模型仍保持已保存的图片勾选', async () => {
    const row = (id: string, imageEnabled: boolean) => ({
      id,
      name: id,
      enabled: id === 'a',
      params: [],
      maxAvailable: false,
      maxEnabled: false,
      image: 'supported' as const,
      imageEnabled,
    })
    let listed = [row('a', true), row('b', false)]
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/models')) {
        return Response.json({
          schemaVersion: 1,
          kind: 'ok',
          selectionSaved: true,
          imageSelectionSaved: true,
          models: listed,
        })
      }
      void init
      return Response.json({
        schemaVersion: 1,
        configured: true,
        status: '已配置',
        source: 'settings',
        mask: 'crsr…cdef',
        fingerprint: 'key-a9f1c29f5c1c7604',
        sdkVersion: '1.4.1',
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(<CursorSettingsCard t={t} />) })
    await vi.waitFor(() => {
      const image = container.querySelector('input[name="image:a"]')
      expect(image instanceof HTMLInputElement && image.checked).toBe(true)
    })
    const enableB = container.querySelector('input[name="enabled:b"]')
    if (!(enableB instanceof HTMLInputElement)) throw new Error('missing b')
    await act(async () => { enableB.click() })
    listed = [row('b', false)]
    const refresh = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '刷新目录')
    await act(async () => { refresh?.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('input[name="image:a"]')).toBeNull()
    })
    listed = [row('a', true), row('b', false)]
    const refreshAgain = Array.from(container.querySelectorAll('button')).find(button => button.textContent === '刷新目录')
    await act(async () => { refreshAgain?.click() })
    await vi.waitFor(() => {
      const image = container.querySelector('input[name="image:a"]')
      expect(image instanceof HTMLInputElement && image.checked).toBe(true)
    })
  })

  it('有未保存修改时保存条改挂浮动标记，没有改动时仍留在列表末尾', () => {
    const models = {
      schemaVersion: 1 as const,
      kind: 'ok' as const,
      selectionSaved: true,
      imageSelectionSaved: true,
      models: [{
        id: 'composer-2.5',
        name: 'Composer 2.5',
        enabled: true,
        params: [],
        maxAvailable: false,
        maxEnabled: false,
        image: 'unknown' as const,
        imageEnabled: false,
      }],
    }
    const draft = draftFromRows(models.models)
    const bar = (): Element | null => container.querySelector('.dsm-cursor-save-actions')
    act(() => {
      root.render(<CursorCard t={t} showModels models={models} modelDraft={draft} modelsDirty={false} />)
    })
    expect(bar()?.classList.contains('is-floating')).toBe(false)
    act(() => {
      root.render(<CursorCard t={t} showModels models={models} modelDraft={draft} modelsDirty />)
    })
    // 只有改动时才吸附：否则一张干净的卡片底部会常驻一条挡住内容的浮层。
    expect(bar()?.classList.contains('is-floating')).toBe(true)
  })

  it('浮动保存条吸在滚动区底部，且卡片外壳不拦 sticky', () => {
    const floating = /\.dsm-cursor-save-actions\.is-floating\{([^}]*)\}/u.exec(CURSOR_CARD_CSS)?.[1] ?? ''
    expect(floating).toContain('position:sticky')
    expect(floating).toMatch(/bottom:\s*0/u)
    expect(floating).toMatch(/z-index:\s*\d/u)
    // 不透明底色与分隔线是 sticky 的一部分：否则滚上来的模型行会从按钮缝里透出来。
    expect(floating).toMatch(/background:/u)
    expect(floating).toMatch(/border-block-start:/u)
    // 卡片圆角靠外壳裁剪。overflow:hidden 会建出滚动容器，把 sticky 关在自己的盒子里，
    // 于是吸附在页面上完全失效；overflow:clip 同样裁圆角却不建滚动容器。
    const shell = /\.dsm-plugin-card\.dsm-cursor-card\{([^}]*)\}/u.exec(CURSOR_CARD_CSS)?.[1] ?? ''
    expect(shell).toContain('overflow:clip')
    expect(shell).not.toContain('overflow:hidden')
  })

  it('旧宿主更新卡片样式不会覆盖其他插件的同名样式表', () => {
    const other = document.createElement('style')
    other.dataset.plugin = 'other'
    other.dataset.pluginCss = 'card'
    other.textContent = '.other {}'
    document.head.prepend(other)
    try {
      const dispose = installPluginStyle('card', CURSOR_CARD_CSS)
      const disposeCurrent = installPluginStyle('card', CURSOR_CARD_CSS)
      const own = 'style[data-plugin="dsh-cursor-connect"][data-plugin-css="card"]'
      dispose()
      expect(document.querySelectorAll(own)).toHaveLength(1)
      disposeCurrent()
      expect(document.querySelector(own)).toBeNull()
      expect(other.dataset.plugin).toBe('other')
      expect(other.textContent).toBe('.other {}')
    } finally {
      other.remove()
    }
  })

  it('样式表带上 dsm 外壳，并标成这个包', () => {
    installPluginStyle('card', CURSOR_CARD_CSS)
    const tag = document.querySelector('style[data-plugin-css="card"]')
    expect(tag?.textContent).toContain('.dsm-plugin-card.dsm-cursor-card{')
    expect(CURSOR_CARD_CSS).not.toMatch(/(?:^|\n)\.dsm-plugin-card(?:-open|-header|-head|-title|-description)?\{/)
    expect(tag?.getAttribute('data-plugin')).toBe('dsh-cursor-connect')
  })
})
