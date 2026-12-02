/**
 * 卡片的数据：从回环路由读取状态，维护 Key 草稿和探测反馈。
 *
 * @module dsh-cursor-connect/client/CursorSettingsCard
 */

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { draftFromRows, mergeReturningModelSettings, sameDraft } from '../model-derive.ts'
import { isCursorModelsDto, isCursorProbeDto, isCursorStatusDto } from '../status-paths.ts'
import type { CursorModelDraft, CursorModelsDto, CursorProbeDto, CursorStatusDto } from '../status-paths.ts'
import {
  CURSOR_MODELS_PATH,
  CURSOR_MODELS_REFRESH_PATH,
  CURSOR_MODELS_SAVE_PATH,
  CURSOR_PROBE_PATH,
  CURSOR_SAVE_PATH,
  CURSOR_SAVED_KEY_PATH,
  CURSOR_STATUS_PATH,
  isCursorSavedKeyDto,
} from '../status-paths.ts'
import { CursorBrowserAuth, useCursorBrowserAuth } from './CursorBrowserAuth.tsx'
import type { CursorAuthMode } from './CursorBrowserAuth.tsx'
import { CursorCard } from './CursorCard.tsx'
import type { Translate } from './locales.ts'
import { withRequestDeadline } from './request-deadline.ts'
import { writeCursorApiKey } from './settings-write.ts'
import type { CursorSettingsScope } from './settings-write.ts'

const KEY_CONFIRMATION_TIMEOUT_MS = 5_000

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown
  } catch {
    return undefined
  }
}

async function readStatus(signal: AbortSignal): Promise<CursorStatusDto | null> {
  try {
    return await withRequestDeadline(signal, KEY_CONFIRMATION_TIMEOUT_MS, async requestSignal => {
      const response = await fetch(CURSOR_STATUS_PATH, { cache: 'no-store', signal: requestSignal })
      requestSignal.throwIfAborted()
      const body = await readJson(response)
      return response.ok && isCursorStatusDto(body) ? body : null
    })
  } catch {
    return null
  }
}

async function saveKeyToHost(apiKey: string, signal: AbortSignal): Promise<CursorStatusDto | null> {
  const response = await fetch(CURSOR_SAVE_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey }),
    signal,
  })
  signal.throwIfAborted()
  const body = await readJson(response)
  return response.ok && isCursorStatusDto(body) ? body : null
}

export function CursorSettingsCard(props: {
  t: Translate
  settingsScope?: CursorSettingsScope
}): ReactElement {
  const { t, settingsScope } = props
  const [status, setStatus] = useState<CursorStatusDto | 'unknown' | null>(null)
  const [probe, setProbe] = useState<CursorProbeDto | 'unknown' | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [clearUnconfirmed, setClearUnconfirmed] = useState(false)
  const [clearResult, setClearResult] = useState<'success' | 'remaining' | null>(null)
  const [savedKey, setSavedKey] = useState<string | null>(null)
  const [savedKeyVisible, setSavedKeyVisible] = useState(false)
  const [editingKey, setEditingKey] = useState(false)
  const [savedKeyBusy, setSavedKeyBusy] = useState(false)
  const [savedKeyNotice, setSavedKeyNotice] = useState<'copied' | 'copy-failed' | 'read-failed' | null>(null)
  const savedKeyRequest = useRef(0)
  const hasSavedKey = status !== 'unknown' && status?.configured === true
    && (status.source === 'settings' || status.source === 'vault')
  const clearSuccess = clearResult !== null
  const [models, setModels] = useState<CursorModelsDto | null>(null)
  const [modelDraft, setModelDraft] = useState<CursorModelDraft | null>(null)
  const [modelBaseline, setModelBaseline] = useState<CursorModelDraft | null>(null)
  const [modelsBusy, setModelsBusy] = useState(false)
  const [modelsError, setModelsError] = useState(false)
  const keyAction = useRef<AbortController | null>(null)
  const modelRequest = useRef(0)
  const modelDraftRef = useRef(modelDraft)
  const modelBaselineRef = useRef(modelBaseline)
  const seenModelIds = useRef(new Set<string>())
  modelDraftRef.current = modelDraft
  modelBaselineRef.current = modelBaseline

  const withKeyAction = async (work: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (keyAction.current !== null) return
    const controller = new AbortController()
    keyAction.current = controller
    setBusy(true)
    try {
      await work(controller.signal)
    } finally {
      if (keyAction.current === controller) {
        keyAction.current = null
        setBusy(false)
      }
    }
  }

  const recoverUnconfirmedClear = async (signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return
    setClearUnconfirmed(true)
    setClearResult(null)
    setProbe(null)
    setStatus('unknown')
    const next = await readStatus(signal)
    if (next !== null && !signal.aborted) {
      setStatus(next)
    }
  }

  const acceptModels = (body: CursorModelsDto, replaceDraft: boolean): void => {
    const next = draftFromRows(body.models)
    const visibleIds = body.models.map(row => row.id)
    setModels(body)
    if (body.kind === 'ok') setModelBaseline(next)
    const currentDraft = modelDraftRef.current
    const currentBaseline = modelBaselineRef.current
    const dirty = currentDraft !== null && currentBaseline !== null && !sameDraft(currentDraft, currentBaseline)
    if (body.kind !== 'ok') return
    if (replaceDraft || !dirty || currentDraft === null) {
      seenModelIds.current = new Set(visibleIds)
      setModelDraft(next)
      return
    }
    setModelDraft(mergeReturningModelSettings(currentDraft, next, seenModelIds.current, visibleIds))
    for (const id of visibleIds) seenModelIds.current.add(id)
  }

  const loadModels = async (path: string, init: RequestInit | undefined, replaceDraft: boolean): Promise<void> => {
    const requestId = modelRequest.current + 1
    modelRequest.current = requestId
    const saving = path === CURSOR_MODELS_SAVE_PATH
    setModelsBusy(true)
    try {
      const response = await fetch(path, init)
      const body = await readJson(response)
      if (modelRequest.current !== requestId) return
      if (response.ok && isCursorModelsDto(body)) {
        acceptModels(body, replaceDraft)
        if (saving) setModelsError(body.kind !== 'ok')
        return
      }
      if (saving) setModelsError(true)
    } catch {
      // 刷新失败时留着当前列表和草稿。保存失败要单独说出来。
      if (modelRequest.current === requestId && saving) setModelsError(true)
    } finally {
      if (modelRequest.current === requestId) setModelsBusy(false)
    }
  }

  useEffect(() => () => {
    savedKeyRequest.current += 1
  }, [])

  useEffect(() => {
    savedKeyRequest.current += 1
    setSavedKey(null)
    setSavedKeyVisible(false)
    setSavedKeyBusy(false)
    setSavedKeyNotice(null)
  }, [status])

  useEffect(() => {
    const initial = new AbortController()
    void readStatus(initial.signal).then(next => {
      if (!initial.signal.aborted && next !== null) {
        setStatus(current => current ?? next)
      }
    })
    return () => {
      initial.abort()
      keyAction.current?.abort()
      keyAction.current = null
    }
  }, [])

  const hasBrowserLogin = status !== 'unknown' && status?.browserLoginAvailable === true
  const browserAuth = useCursorBrowserAuth(hasBrowserLogin)
  const authStatus = browserAuth.status
  const [authMode, setAuthMode] = useState<CursorAuthMode>('api-key')
  const [selectedModeVersion, setSelectedModeVersion] = useState(0)
  const activeBrowserMode = authStatus?.mode === 'browser-login'
  const browserMode = hasBrowserLogin && authMode === 'browser-login'
  const authBusy = browserAuth.busy || authStatus?.busy === true
  useEffect(() => {
    if (selectedModeVersion > 0 || authStatus?.mode === null || authStatus?.mode === undefined) return
    setAuthMode(authStatus.mode)
  }, [authStatus?.mode, selectedModeVersion])
  const generation = authStatus?.generation
  const authIdentity = authStatus === null ? undefined : `${authStatus.mode}:${authStatus.state}:${authStatus.account ?? ''}`
  const lastGeneration = useRef(generation)
  const lastAuthIdentity = useRef(authIdentity)
  const configured = authStatus?.state === 'storage-error' ? false
    : activeBrowserMode ? authStatus?.state === 'signed-in' && authStatus.busy !== true
      : status !== 'unknown' && status?.configured === true
  useEffect(() => {
    if (generation === undefined || authIdentity === lastAuthIdentity.current) return
    const changed = lastGeneration.current !== undefined
    lastGeneration.current = generation
    lastAuthIdentity.current = authIdentity
    if (!changed) return
    modelRequest.current += 1
    setModels(null)
    setModelDraft(null)
    setModelBaseline(null)
    setModelsError(false)
    setModelsBusy(false)
    setProbe(null)
    setProbing(false)
    keyAction.current?.abort()
    const controller = new AbortController()
    void readStatus(controller.signal).then(next => {
      if (next !== null && !controller.signal.aborted) setStatus(next)
    })
    return () => { controller.abort() }
  }, [generation, authIdentity])

  const browserCatalogReady = activeBrowserMode && authStatus?.connection === 'ready'
  useEffect(() => {
    if (!configured) {
      setModels(null)
      setModelDraft(null)
      setModelBaseline(null)
      setModelsError(false)
      return
    }
    void loadModels(CURSOR_MODELS_PATH, undefined, false)
    return () => {
      modelRequest.current += 1
    }
  }, [configured, generation, browserCatalogReady])

  const save = (apiKey: string): Promise<void> => withKeyAction(async signal => {
    setClearUnconfirmed(false)
    setClearResult(null)
    const clearing = apiKey.trim() === ''
    try {
      // 清除统一由宿主处理。卡片提前清设置会让委派短暂回退到保管库里的旧值。
      if (settingsScope !== undefined && !clearing) {
        await writeCursorApiKey(settingsScope, apiKey)
        if (signal.aborted) return
        const next = await readStatus(signal)
        if (signal.aborted) return
        setStatus(next ?? 'unknown')
        setDraft('')
        setProbe(null)
        setEditingKey(false)
        setSavedKeyVisible(false)
        void loadModels(CURSOR_MODELS_PATH, undefined, false)
        return
      }
      const body = clearing
        ? await withRequestDeadline(signal, KEY_CONFIRMATION_TIMEOUT_MS, requestSignal => saveKeyToHost(apiKey, requestSignal))
        : await saveKeyToHost(apiKey, signal)
      if (signal.aborted) return
      if (body !== null) {
        setStatus(body)
        setDraft('')
        setProbe(null)
        setEditingKey(false)
        setSavedKeyVisible(false)
        if (clearing) {
          setClearResult(body.configured ? 'remaining' : 'success')
          if (!body.configured) {
            setModels(null)
            setModelDraft(null)
            setModelBaseline(null)
          }
        } else {
          void loadModels(CURSOR_MODELS_PATH, undefined, false)
        }
      } else if (clearing) {
        await recoverUnconfirmedClear(signal)
      }
    } catch {
      // 保存失败时留着输入，方便再试一次。
      if (clearing) {
        await recoverUnconfirmedClear(signal)
      }
    }
  })

  const readSavedKey = async (): Promise<string | undefined> => {
    const requestId = savedKeyRequest.current + 1
    savedKeyRequest.current = requestId
    setSavedKeyBusy(true)
    setSavedKeyNotice(null)
    try {
      const body = await withRequestDeadline(new AbortController().signal, KEY_CONFIRMATION_TIMEOUT_MS, async signal => {
        const response = await fetch(CURSOR_SAVED_KEY_PATH, { cache: 'no-store', signal })
        const value = await readJson(response)
        return response.ok && isCursorSavedKeyDto(value) ? value : undefined
      })
      if (savedKeyRequest.current !== requestId) return undefined
      if (body === undefined) throw new Error('saved key unavailable')
      setSavedKey(body.apiKey)
      return body.apiKey
    } catch {
      if (savedKeyRequest.current === requestId) setSavedKeyNotice('read-failed')
      return undefined
    } finally {
      if (savedKeyRequest.current === requestId) setSavedKeyBusy(false)
    }
  }

  const runProbe = (): Promise<void> => withKeyAction(async signal => {
    setProbing(true)
    try {
      const response = await fetch(CURSOR_PROBE_PATH, { method: 'POST', signal })
      const body = response.ok ? await readJson(response) : undefined
      if (!signal.aborted) {
        setProbe(isCursorProbeDto(body) ? body : 'unknown')
      }
    } catch {
      if (!signal.aborted) {
        setProbe('unknown')
      }
    } finally {
      if (!signal.aborted) setProbing(false)
    }
  })

  const saveModels = async (): Promise<void> => {
    if (modelDraft === null) return
    await loadModels(CURSOR_MODELS_SAVE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(modelDraft),
    }, true)
  }

  const modelsDirty = modelDraft !== null && modelBaseline !== null && !sameDraft(modelDraft, modelBaseline)

  return (
    <CursorCard
      t={t}
      status={status}
      probe={probe}
      probing={probing}
      draft={draft}
      busy={busy || authBusy}
      clearUnconfirmed={clearUnconfirmed}
      clearConfirmed={clearSuccess}
      savedKey={savedKey}
      savedKeyEditing={editingKey || !hasSavedKey}
      savedKeyVisible={savedKeyVisible}
      savedKeyBusy={savedKeyBusy}
      savedKeyNotice={savedKeyNotice}
      onToggleSavedKey={() => {
        if (savedKeyVisible) {
          savedKeyRequest.current += 1
          setSavedKey(null)
          setSavedKeyVisible(false)
          setSavedKeyNotice(null)
          return
        }
        if (savedKey !== null) {
          setSavedKeyVisible(true)
          return
        }
        void readSavedKey().then(value => {
          if (value !== undefined) setSavedKeyVisible(true)
        })
      }}
      onCopySavedKey={() => {
        void (async () => {
          const value = await readSavedKey()
          if (value === undefined) return
          try {
            await navigator.clipboard.writeText(value)
            setSavedKeyNotice('copied')
          } catch {
            setSavedKeyNotice('copy-failed')
          }
        })()
      }}
      clearRemainingSource={clearResult === 'remaining' && status !== 'unknown' ? status?.source : undefined}
      auth={hasBrowserLogin ? (
        <CursorBrowserAuth
          t={t}
          controls={browserAuth}
          locked={busy || modelsBusy}
          mode={authMode}
          probing={probing}
          onProbe={() => { void runProbe() }}
          onModeChange={(mode) => {
            setSelectedModeVersion(current => current + 1)
            setAuthMode(mode)
          }}
        />
      ) : undefined}
      browserMode={browserMode}
      configured={configured}
      onDraft={value => {
        setDraft(value)
        setEditingKey(true)
      }}
      onEditSavedKey={() => {
        void readSavedKey().then(value => {
          if (value === undefined) return
          setDraft(value)
          setEditingKey(true)
          setSavedKeyVisible(false)
        })
      }}
      onSave={(apiKey) => { void save(apiKey) }}
      onClear={() => {
        if (globalThis.confirm(t('key.clearConfirm'))) void save('')
      }}
      onProbe={() => { void runProbe() }}
      showModels={configured}
      models={models}
      modelDraft={modelDraft}
      modelsBusy={modelsBusy}
      modelsDirty={modelsDirty}
      modelsError={modelsError}
      onModelDraft={setModelDraft}
      onRefreshModels={() => { void loadModels(CURSOR_MODELS_REFRESH_PATH, { method: 'POST' }, false) }}
      onDiscardModels={() => {
        if (modelBaseline !== null) setModelDraft(modelBaseline)
        setModelsError(false)
      }}
      onSaveModels={() => { void saveModels() }}
    />
  )
}
