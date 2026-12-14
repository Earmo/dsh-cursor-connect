/**
 * 委派设置表单。权限变更只交给宿主提供的 settingsScope。
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import {
  CURSOR_DELEGATION_PERMISSIONS, CURSOR_DELEGATION_PREFS_PATH, isCursorDelegationPermission, isCursorDelegationPrefs,
} from '../status-paths.ts'
import type { CursorDelegationPrefs } from '../status-paths.ts'
import type { Translate } from './locales.ts'
import { withRequestDeadline } from './request-deadline.ts'
import { delegationSettingEdits, readDelegationFormState } from './settings-write.ts'
import type { CursorDelegationForm, CursorDelegationFormState, CursorSettingsScope } from './settings-write.ts'

interface Props {
  t: Translate
  scope: CursorSettingsScope | undefined
}

type FallbackView = { status: 'loading' | 'unavailable' } | { status: 'ready', prefs: CursorDelegationPrefs }

interface EditorDraft {
  form: CursorDelegationForm
  base: CursorDelegationFormState
  prefs: CursorDelegationPrefs
}

const noSnapshot = (): undefined => undefined
const noSubscription = (): (() => void) => () => {}
const FALLBACK_SETTINGS_TIMEOUT_MS = 5_000

/** 显示已保存的权限档，保存失败时保留草稿。 */
export function CursorDelegationSettings({ t, scope }: Props): ReactElement {
  const title = useId()
  const selectId = useId()
  const permissionNoteId = useId()
  const form = scope?.delegation
  const getSnapshot = form?.getSnapshot ?? noSnapshot
  const state = readDelegationFormState(useSyncExternalStore(form?.subscribe ?? noSubscription, getSnapshot, getSnapshot))
  const [editing, setEditing] = useState<EditorDraft | null>(null)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saveFailed'>('idle')
  const [fallback, setFallback] = useState<FallbackView>({ status: 'loading' })
  const [reload, setReload] = useState(0)
  const lifecycle = useRef<AbortController | undefined>(undefined)
  const saving = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    setEditing(null)
    setSaveStatus('idle')
    if (form !== undefined) return () => { controller.abort() }

    // 老宿主没有原子修订校验时仍可显示设置，拒绝无保护的写入。
    setFallback({ status: 'loading' })
    void (async () => {
      try {
        const prefs = await withRequestDeadline(controller.signal, FALLBACK_SETTINGS_TIMEOUT_MS, async signal => {
          const response = await fetch(CURSOR_DELEGATION_PREFS_PATH, { signal })
          signal.throwIfAborted()
          const body: unknown = await response.json()
          return response.ok && isCursorDelegationPrefs(body) ? body : undefined
        })
        if (controller.signal.aborted) return
        if (prefs === undefined) {
          setFallback({ status: 'unavailable' })
          return
        }
        const { enabled, permissionMode, sessionContinuity } = prefs
        setFallback({ status: 'ready', prefs: { enabled, permissionMode, sessionContinuity } })
      } catch {
        if (!controller.signal.aborted) {
          setFallback({ status: 'unavailable' })
        }
      }
    })()
    return () => { controller.abort() }
  }, [form, reload])

  const editor = editing?.form === form ? editing : null
  const view = form === undefined ? fallback : state
  const draft = editor?.prefs ?? (view.status === 'ready' ? view.prefs : null)
  const conflict = saveStatus !== 'saving' && editor !== null
    && (state.status !== 'ready' || editor.base.revision !== state.revision)
  const writable = form !== undefined && state.status === 'ready' && state.writable
  const disabled = !writable || conflict || saveStatus === 'saving' || draft === null

  function updateDraft(patch: Partial<CursorDelegationPrefs>): void {
    if (disabled || form === undefined || state.status !== 'ready') return
    setEditing(current => {
      const own = current?.form === form ? current : null
      const base = own?.base ?? state
      const prefs = { ...(own?.prefs ?? base.prefs), ...patch }
      return delegationSettingEdits(base.prefs, prefs).length === 0 ? null : { form, base, prefs }
    })
  }

  async function save(): Promise<void> {
    const controller = lifecycle.current
    if (editor === null || form === undefined || disabled || controller?.signal.aborted !== false
      || saving.current === controller) return
    saving.current = controller
    setSaveStatus('saving')
    try {
      const written = await form.mutate(delegationSettingEdits(editor.base.prefs, editor.prefs), editor.base.revision)
      if (controller.signal.aborted) return
      if (!written) {
        setSaveStatus('saveFailed')
        return
      }
      setEditing(null)
      setSaveStatus('idle')
    } catch {
      if (!controller.signal.aborted) {
        setSaveStatus('saveFailed')
      }
    } finally {
      if (saving.current === controller) {
        saving.current = undefined
      }
    }
  }

  return (
    <form
      className="dsm-cursor-delegation"
      aria-labelledby={title}
      aria-busy={saveStatus === 'saving' || view.status === 'loading'}
      onSubmit={event => {
        event.preventDefault()
        void save()
      }}
    >
      <h3 id={title} className="dsm-plugin-card-title">{t('delegation.title')}</h3>
      {draft !== null ? (
        <>
          <label className="dsm-cursor-model-check">
            <input
              name="cursorDelegationEnabled"
              type="checkbox"
              checked={draft.enabled}
              disabled={disabled}
              onChange={event => { updateDraft({ enabled: event.currentTarget.checked }) }}
            />
            {t('delegation.enabled')}
          </label>
          <p className="dsm-cursor-help">{t('delegation.consent')}</p>
          <div className="dsm-cursor-field">
            <label htmlFor={selectId}>{t('delegation.permission')}</label>
            <select
              id={selectId}
              name="cursorDelegationMode"
              value={draft.permissionMode}
              disabled={disabled}
              aria-describedby={permissionNoteId}
              onChange={event => {
                const mode = event.currentTarget.value
                if (isCursorDelegationPermission(mode)) {
                  updateDraft({ permissionMode: mode })
                }
              }}
            >
              {CURSOR_DELEGATION_PERMISSIONS.map(mode => <option key={mode} value={mode}>{t(`delegation.${mode}`)}</option>)}
            </select>
            <p id={permissionNoteId} className="dsm-cursor-help">{t('delegation.readOnlyNote')}</p>
          </div>
          <label className="dsm-cursor-model-check">
            <input
              name="cursorDelegationContinuity"
              type="checkbox"
              checked={draft.sessionContinuity === 'auto'}
              disabled={disabled}
              onChange={event => { updateDraft({ sessionContinuity: event.currentTarget.checked ? 'auto' : 'off' }) }}
            />
            {t('delegation.continuity')}
          </label>
          <div className="dsm-cursor-actions">
            <button className="dsm-cursor-primary" name="saveCursorDelegation" type="submit" disabled={disabled || editor === null}>
              {saveStatus === 'saving' ? t('delegation.saving') : t('delegation.save')}
            </button>
          </div>
        </>
      ) : null}
      <p className="dsm-cursor-help" role="status">
        {view.status !== 'ready' ? t(`delegation.${view.status}`) : null}
        {conflict ? t('delegation.changed') : saveStatus === 'saveFailed' ? t('delegation.saveFailed') : null}
        {draft !== null && !writable ? t('delegation.noScope') : null}
      </p>
      {conflict ? (
        <div className="dsm-cursor-actions">
          <button name="reloadCursorDelegation" type="button" onClick={() => {
            setEditing(null)
            setSaveStatus('idle')
          }}>{t('delegation.discardDraft')}</button>
        </div>
      ) : null}
      {form === undefined && view.status === 'unavailable' ? (
        <div className="dsm-cursor-actions">
          <button type="button" onClick={() => { setReload(count => count + 1) }}>{t('delegation.retry')}</button>
        </div>
      ) : null}
    </form>
  )
}
