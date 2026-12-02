/**
 * 设置页上的 Cursor 卡片。
 *
 * 掩码、来源和探测结果都来自调用方给的状态。探测原文即使夹带 Key 也不渲染。
 *
 * @module dsh-cursor-connect/client/CursorCard
 */

import { useId, type FormEvent, type ReactElement, type ReactNode } from 'react'
import { defaultThinkingValue, draftModelConflicts, draftThinkingChoices, omitMaxOnlyChoices } from '../model-derive.ts'
import { probeSentence } from '../probe-copy.ts'
import type { CursorModelChoiceDto, CursorModelDraft, CursorModelRowDto, CursorModelsDto, CursorProbeDto, CursorStatusDto } from '../status-paths.ts'
import { CURSOR_MODELS_SAVE_PATH, CURSOR_SAVE_PATH } from '../status-paths.ts'
import type { Translate } from './locales.ts'

type KeyIconName = 'copy' | 'edit' | 'delete' | 'show' | 'hide'

function KeyIcon({ name }: { name: KeyIconName }): ReactNode {
  const paths: Record<KeyIconName, ReactNode> = {
    copy: <><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3" /></>,
    edit: <><path d="m14 4 6 6-10 10H4v-6L14 4Z" /><path d="m12 6 6 6" /></>,
    delete: <><path d="M3 6h18M9 6V3h6v3m-9 0 1 15h10l1-15M10 10v7m4-7v7" /></>,
    show: <><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" /><circle cx="12" cy="12" r="2.5" /></>,
    hide: <><path d="m3 3 18 18M10.6 6.2A11.5 11.5 0 0 1 12 6c6.5 0 10 6 10 6a18 18 0 0 1-3 3.6M6.2 6.8C3.4 8.6 2 12 2 12s3.5 6 10 6c1.6 0 3-.4 4.2-1M9.8 9.8a3 3 0 0 0 4.4 4.4" /></>,
  }
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}

export interface CursorCardProps {
  t: Translate
  status?: CursorStatusDto | 'unknown' | null
  probe?: CursorProbeDto | 'unknown' | null
  /** 探测请求进行中，与保存 Key 的 busy 分开，避免状态区误报。 */
  probing?: boolean
  draft?: string
  busy?: boolean
  clearUnconfirmed?: boolean
  onDraft?: (value: string) => void
  onSave?: (apiKey: string) => void
  onClear?: () => void
  savedKey?: string | null
  savedKeyEditing?: boolean
  savedKeyVisible?: boolean
  savedKeyBusy?: boolean
  savedKeyNotice?: 'copied' | 'copy-failed' | 'read-failed' | null
  onToggleSavedKey?: () => void
  onCopySavedKey?: () => void
  onEditSavedKey?: () => void
  clearConfirmed?: boolean
  clearRemainingSource?: CursorStatusDto['source']
  onProbe?: () => void
  auth?: ReactElement | undefined
  browserMode?: boolean
  configured?: boolean
  showModels?: boolean
  models?: CursorModelsDto | null
  modelDraft?: CursorModelDraft | null
  modelsBusy?: boolean
  modelsDirty?: boolean
  modelsError?: boolean
  onModelDraft?: (draft: CursorModelDraft) => void
  onRefreshModels?: () => void
  onDiscardModels?: () => void
  onSaveModels?: (draft: CursorModelDraft) => void
}

function sourceLabel(t: Translate, source: CursorStatusDto['source']): string {
  if (source === 'settings') return t('source.settings')
  if (source === 'env') return t('source.env')
  if (source === 'vault') return t('source.vault')
  if (source === 'browser-login') return t('auth.browser')
  return ''
}

function probeText(t: Translate, probe: CursorProbeDto): string {
  const language = t('locale.id') === 'zh' ? 'zh' : 'en'
  return probeSentence(probe.kind, language, {
    sdkVersion: probe.sdkVersion,
    ...probe.modelCount === undefined ? {} : { modelCount: probe.modelCount },
  })
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => values[key] ?? '')
}

function toggleId(ids: readonly string[], id: string, checked: boolean): string[] {
  const next = ids.filter(item => item !== id)
  if (checked) next.push(id)
  return next
}

function setChoice(
  map: Readonly<Record<string, string>>,
  id: string,
  value: string,
): Record<string, string> {
  const next = { ...map }
  if (value === '') delete next[id]
  else next[id] = value
  return next
}

function setParamChoice(draft: CursorModelDraft, modelId: string, paramId: string, value: string): CursorModelDraft {
  const current = { ...draft.paramsByModel[modelId] }
  if (value === '') delete current[paramId]
  else current[paramId] = value
  const paramsByModel = { ...draft.paramsByModel }
  if (Object.keys(current).length === 0) delete paramsByModel[modelId]
  else paramsByModel[modelId] = current
  return { ...draft, paramsByModel }
}

function choiceNeedsMax(choice: CursorModelChoiceDto | undefined): boolean {
  return choice?.values.some(option => option.requiresMax === true) === true
}

function dropLockedChoice(
  draft: CursorModelDraft,
  row: CursorModelRowDto,
): CursorModelDraft {
  let next = draft
  const context = row.context?.values.find(option => option.value === draft.contextByModel[row.id])
  if (context?.requiresMax === true) next = { ...next, contextByModel: setChoice(next.contextByModel, row.id, '') }
  for (const param of row.selectionChoices ?? row.params) {
    const selected = param.values.find(option => option.value === draft.paramsByModel[row.id]?.[param.id])
    if (selected?.requiresMax === true) next = setParamChoice(next, row.id, param.id, '')
  }
  return next
}

function dropUnavailableThinking(draft: CursorModelDraft, row: CursorModelRowDto): CursorModelDraft {
  const selected = draft.thinkingByModel[row.id]
  if (selected === undefined || draftThinkingChoices(row, draft).some(option => option.value === selected)) return draft
  return { ...draft, thinkingByModel: setChoice(draft.thinkingByModel, row.id, '') }
}

function isUnavailableChoice(choices: CursorModelChoiceDto['values'], value: string): boolean {
  return value !== '' && !choices.some(option => option.value === value)
}

function shownDefault(choice: CursorModelChoiceDto | undefined, maxOn: boolean): string | undefined {
  if (choice?.defaultValue === undefined) return undefined
  const option = choice.values.find(item => item.value === choice.defaultValue)
  if (!maxOn && option?.requiresMax === true) return undefined
  return choice.defaultValue
}

function followLabel(t: Translate, defaultValue: string | undefined): string {
  if (defaultValue === undefined || defaultValue === '') return t('models.followDefault')
  return fill(t('models.followDefaultNamed'), { value: defaultValue })
}

function ModelChoices(props: {
  t: Translate
  row: CursorModelRowDto
  draft: CursorModelDraft
  busy: boolean
  baseId: string
  onDraft: (draft: CursorModelDraft) => void
}): ReactElement {
  const { t, row, draft, busy, baseId, onDraft } = props
  const maxOn = draft.maxModeModelIds.includes(row.id)
  const contextChoices = row.context === undefined ? [] : omitMaxOnlyChoices(row.context.values, maxOn)
  const contextDefault = shownDefault(row.context, maxOn) ?? contextChoices[0]?.value
  const thinkingChoices = draftThinkingChoices(row, draft)
  const thinkingDefault = defaultThinkingValue(row, thinkingChoices)
  const contextValue = draft.contextByModel[row.id] ?? ''
  const isContextUnavailable = isUnavailableChoice(contextChoices, contextValue)
  const thinkingValue = draft.thinkingByModel[row.id] ?? ''
  const isThinkingUnavailable = isUnavailableChoice(thinkingChoices, thinkingValue)
  const showThinking = isThinkingUnavailable || ((row.thinking?.values.length ?? 0) > 1 && thinkingChoices.length > 0)
  const maxLocked = !maxOn && (choiceNeedsMax(row.context) || choiceNeedsMax(row.thinking) || row.params.some(choiceNeedsMax))
  const imageHint = row.image === 'unknown'
    ? t('models.imageUnknown')
    : row.image === 'unsupported' ? t('models.imageUnsupported') : ''
  const imageHintId = `${baseId}-${row.id}-image-hint`
  const enabled = draft.enabledModelIds.includes(row.id)
  return (
    <div className={`dsm-cursor-model${enabled ? ' is-enabled' : ''}`} data-model={row.id} role="group" aria-labelledby={`${baseId}-${row.id}-name`}>
      <div className="dsm-cursor-model-heading">
        <label className="dsm-cursor-model-check dsm-cursor-model-enabled-check">
          <input
            type="checkbox"
            name={`enabled:${row.id}`}
            checked={enabled}
            disabled={busy}
            onChange={(event) => {
              onDraft({ ...draft, enabledModelIds: toggleId(draft.enabledModelIds, row.id, event.target.checked) })
            }}
          />
          <span id={`${baseId}-${row.id}-name`} className="dsm-cursor-model-name">{row.name}</span>
        </label>
        {row.context !== undefined && contextChoices.length <= 1 && !isContextUnavailable ? (
          <p className="dsm-cursor-model-fixed">{fill(t('models.contextFixed'), { value: shownDefault(row.context, maxOn) ?? contextChoices[0]?.label ?? '' })}</p>
        ) : null}
      </div>
      <div className="dsm-cursor-model-controls">
        {row.context !== undefined && (contextChoices.length > 1 || isContextUnavailable) ? (
          <div className="dsm-cursor-field">
            <label htmlFor={`${baseId}-${row.id}-context`}>{t('models.context')}</label>
            <select
              id={`${baseId}-${row.id}-context`}
              name={`context:${row.id}`}
              value={contextValue}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => {
                const next = { ...draft, contextByModel: setChoice(draft.contextByModel, row.id, event.target.value) }
                onDraft(dropUnavailableThinking(next, row))
              }}
            >
              {isContextUnavailable ? (
                <option value={contextValue} disabled hidden>{t('models.parameterUnavailable')}</option>
              ) : null}
              <option value="">{followLabel(t, contextDefault)}</option>
              {contextChoices.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
        ) : null}
        {showThinking ? (
          <div className="dsm-cursor-field">
            <label htmlFor={`${baseId}-${row.id}-thinking`}>{t('models.thinking')}</label>
            <select
              id={`${baseId}-${row.id}-thinking`}
              name={`thinking:${row.id}`}
              value={thinkingValue}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => {
                onDraft({ ...draft, thinkingByModel: setChoice(draft.thinkingByModel, row.id, event.target.value) })
              }}
            >
              {isThinkingUnavailable ? (
                <option value={thinkingValue} disabled hidden>{t('models.thinkingUnavailable')}</option>
              ) : null}
              <option value="">{followLabel(t, thinkingDefault)}</option>
              {thinkingChoices.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
        ) : null}
        {(row.selectionChoices ?? row.params).map(param => {
          const options = omitMaxOnlyChoices(param.values, maxOn)
          const value = draft.paramsByModel[row.id]?.[param.id] ?? ''
          const isUnavailable = isUnavailableChoice(options, value)
          if (param.values.length <= 1 && !isUnavailable) return null
          // 来自变体的默认值可能随思考组合省略。
          const defaultValue = param.variantOnly && row.thinking?.variantOnly ? undefined : shownDefault(param, maxOn)
          return (
            <div className="dsm-cursor-field" key={param.id}>
              <label htmlFor={`${baseId}-${row.id}-${param.id}`}>{param.label}</label>
              <select
                id={`${baseId}-${row.id}-${param.id}`}
                name={`${param.id}:${row.id}`}
                value={value}
                disabled={busy}
                autoComplete="off"
                onChange={(event) => {
                  onDraft(dropUnavailableThinking(setParamChoice(draft, row.id, param.id, event.target.value), row))
                }}
              >
                {isUnavailable ? (
                  <option value={value} disabled hidden>{t('models.parameterUnavailable')}</option>
                ) : null}
                <option value="">{followLabel(t, defaultValue)}</option>
                {options.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
          )
        })}
        <div className="dsm-cursor-model-options">
          {row.maxAvailable ? (
            <label className="dsm-cursor-model-check dsm-cursor-model-option">
              <input
                type="checkbox"
                name={`max:${row.id}`}
                checked={draft.maxModeModelIds.includes(row.id)}
                disabled={busy}
                onChange={(event) => {
                  const checked = event.target.checked
                  const next = { ...draft, maxModeModelIds: toggleId(draft.maxModeModelIds, row.id, checked) }
                  onDraft(dropUnavailableThinking(checked ? next : dropLockedChoice(next, row), row))
                }}
              />
              <span>{t('models.max')}</span>
            </label>
          ) : null}
          <label className="dsm-cursor-model-check dsm-cursor-model-option">
            <input
              type="checkbox"
              name={`image:${row.id}`}
              checked={draft.imageModelIds.includes(row.id)}
              disabled={busy}
              aria-describedby={imageHint === '' ? undefined : imageHintId}
              onChange={(event) => {
                onDraft({ ...draft, imageModelIds: toggleId(draft.imageModelIds, row.id, event.target.checked) })
              }}
            />
            <span>{t('models.image')}</span>
          </label>
        </div>
      </div>
      {maxLocked || imageHint !== '' ? (
        <div className="dsm-cursor-model-notes">
          {maxLocked ? <p className="dsm-cursor-help">{t('models.maxLocked')}</p> : null}
          {imageHint === '' ? null : <p id={imageHintId} className="dsm-cursor-help">{imageHint}</p>}
        </div>
      ) : null}
    </div>
  )
}

export function CursorCard(props: CursorCardProps): ReactElement {
  const { t, status = null, probe = null, probing = false, draft = '', busy = false } = props
  const fieldId = useId()
  const helpId = useId()
  const probeId = useId()
  const modelsHeadingId = useId()
  const modelsBaseId = useId()
  const modelsStatusId = useId()
  const configured = props.configured ?? (status !== 'unknown' && status?.configured === true)
  const statusLabel = status === 'unknown' ? 'card.statusUnknown' : configured ? 'card.configured' : 'card.unconfigured'
  const sdkVersion = status === 'unknown' ? undefined : status?.sdkVersion
  const sdkText = sdkVersion === null ? t('sdk.versionNotDetected') : sdkVersion || t('sdk.unknown')
  const modelDraft = props.modelDraft ?? null
  const modelsBusy = props.modelsBusy === true
  const modelsDirty = props.modelsDirty === true
  const models = props.models ?? null
  const modelConflicts = modelDraft === null || models === null ? undefined : draftModelConflicts(models.models, modelDraft)
  const hasModelConflicts = modelConflicts !== undefined && modelConflicts.size > 0
  const modelCount = models?.models.length ?? 0
  // 目录区的反馈按优先级只取一条：刷新失败 / 保存失败 / 组合冲突 / 正在刷新 / 刷新成功。
  const modelNoticeTone = modelsBusy ? 'working'
    : models?.kind === 'refresh-failed' || props.modelsError === true || hasModelConflicts ? 'error'
      : models?.kind === 'ok' && modelCount > 0 ? 'ok' : ''
  const modelNotice = [
    models?.kind === 'missing-key' ? t('models.missingKey') : '',
    models?.kind === 'refresh-failed' ? t('models.refreshFailed') : '',
    props.modelsError === true ? t('models.saveFailed') : '',
    modelConflicts?.has('requires-max') ? t('models.maxConflict') : '',
    modelConflicts?.has('unmatched-thinking') ? t('models.thinkingUnavailable') : '',
    modelsBusy && models?.kind === 'ok' ? t('models.refreshingStatus') : '',
    !modelsBusy && models?.kind === 'ok' && modelCount > 0 ? fill(t('models.refreshed'), { count: String(modelCount) }) : '',
  ].filter(text => text !== '').join(' ')
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (draft.trim() !== '') props.onSave?.(draft)
  }
  return (
    <section className="dsm-plugin-card dsm-plugin-card-open dsm-cursor-card" aria-label={t('section.label')}>
      <div className="dsm-plugin-card-header">
        <span className="dsm-plugin-card-head">
          <span className="dsm-plugin-card-title">{t('card.title')}</span>
          <span className="dsm-plugin-card-description">
            {t(statusLabel)}
          </span>
        </span>
      </div>
      <div className="dsm-cursor-body">
        <div className="dsm-cursor-connection-heading">
          <h3 className="dsm-plugin-card-title">{t('connection.title')}</h3>
        </div>
        <dl className="dsm-cursor-meta">
          {configured && status !== 'unknown' && props.browserMode !== true ? (
            <>
              <div>
                <dt>{t('key.mask')}</dt>
                <dd data-field="mask">{status?.mask}</dd>
              </div>
              <div>
                <dt>{t('key.source')}</dt>
                <dd data-field="source">{sourceLabel(t, status?.source)}</dd>
              </div>
              <div>
                <dt>{t('key.fingerprint')}</dt>
                <dd data-field="fingerprint">{status?.fingerprint}</dd>
              </div>
            </>
          ) : null}
          <div>
            <dt>{t('sdk.label')}</dt>
            <dd data-field="sdk">{sdkText}</dd>
          </div>
        </dl>
        <div className="dsm-cursor-authentication">
          {props.auth === undefined ? (
            <div className="dsm-cursor-section-heading">
              <h3 className="dsm-plugin-card-title">{t('auth.label')}</h3>
            </div>
          ) : null}
          {props.auth}
          {props.browserMode === true ? null : (
            <form className="dsm-cursor-key-form" method="post" action={CURSOR_SAVE_PATH} onSubmit={submit}>
              <div className="dsm-cursor-field">
                <label htmlFor={fieldId}>{t('key.label')}</label>
                <div className="dsm-cursor-key-input-shell">
                  {props.savedKeyEditing === true ? (
                    <input
                      id={fieldId}
                      name="apiKey"
                      type={props.savedKeyVisible === true ? 'text' : 'password'}
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="done"
                      aria-describedby={helpId}
                      value={draft}
                      disabled={busy}
                      onChange={(event) => { props.onDraft?.(event.target.value) }}
                    />
                  ) : (
                    <output id={fieldId} className="dsm-cursor-saved-key" aria-label={t('key.savedLabel')}>
                      {props.savedKeyVisible === true && props.savedKey !== null ? props.savedKey : status !== 'unknown' && status?.mask !== undefined ? status.mask : '••••'}
                    </output>
                  )}
                  <div className="dsm-cursor-key-icons">
                    <button type="button" title={t('key.copy')} aria-label={t('key.copy')} disabled={busy || props.savedKeyBusy === true} onClick={() => { props.onCopySavedKey?.() }}><KeyIcon name="copy" /></button>
                    <button type="button" title={t('key.edit')} aria-label={t('key.edit')} disabled={busy} onClick={() => { props.onEditSavedKey?.() }}><KeyIcon name="edit" /></button>
                    <button className="dsm-cursor-icon-danger" type="button" title={t('key.clear')} aria-label={t('key.clear')} disabled={busy || status === 'unknown' || status?.configured !== true || status.source === 'env'} onClick={() => { props.onClear?.() }}><KeyIcon name="delete" /></button>
                    <button type="button" title={t(props.savedKeyVisible === true ? 'key.hide' : 'key.show')} aria-label={t(props.savedKeyVisible === true ? 'key.hide' : 'key.show')} disabled={busy || props.savedKeyBusy === true} onClick={() => { props.onToggleSavedKey?.() }}><KeyIcon name={props.savedKeyVisible === true ? 'hide' : 'show'} /></button>
                  </div>
                </div>
                <p id={helpId} className="dsm-cursor-help">{t('key.help')}</p>
              </div>
              <p className="dsm-cursor-help" role="status" aria-live="polite" data-field="saved-key-notice">
                {props.savedKeyNotice === 'copied' ? t('key.copied') : props.savedKeyNotice === 'copy-failed' ? t('key.copyFailed') : props.savedKeyNotice === 'read-failed' ? t('key.readFailed') : ''}
              </p>
              <div className="dsm-cursor-actions dsm-cursor-key-actions">
                <div className="dsm-cursor-action-group">
                  <button type="button" disabled={busy} onClick={() => { props.onProbe?.() }}>
                    {probing ? t('probe.working') : t('key.probe')}
                  </button>
                </div>
                <div className="dsm-cursor-action-group dsm-cursor-action-group-end">
                  <button className="dsm-cursor-primary" type="submit" disabled={busy || draft.trim() === '' || props.savedKeyEditing !== true}>{t('key.save')}</button>
                </div>
              </div>
              <p className="dsm-cursor-help" role="status" data-field="key-clear-status">
                {props.clearUnconfirmed === true ? t('key.clearUnconfirmed') : props.clearConfirmed === true ? t('key.clearSuccess') : ''}
                {props.clearRemainingSource !== undefined ? ` ${t('key.clearRemaining').replace('{source}', sourceLabel(t, props.clearRemainingSource))}` : ''}
              </p>
            </form>
          )}
        </div>
        <p
          id={probeId}
          className={`dsm-cursor-notice ${probing ? 'dsm-cursor-notice-working' : probe === 'unknown' ? 'dsm-cursor-notice-error' : probe ? 'dsm-cursor-notice-ok' : ''}`}
          role="status"
          aria-live="polite"
          data-field="probe"
        >
          {probing ? t('probe.workingStatus') : probe === 'unknown' ? t('probe.unconfirmed')
            : probe?.kind === 'invalid-key' && props.browserMode === true ? t('auth.state.rejected') : probe && probeText(t, probe)}
        </p>
        {props.showModels === true ? (
          <form
            className="dsm-cursor-models-form"
            method="post"
            action={CURSOR_MODELS_SAVE_PATH}
            aria-labelledby={modelsHeadingId}
            aria-busy={modelsBusy}
            onSubmit={(event) => {
              event.preventDefault()
              if (modelDraft !== null && !hasModelConflicts) props.onSaveModels?.(modelDraft)
            }}
          >
            <div className="dsm-cursor-section-heading">
              <div>
                <div className="dsm-cursor-models-title-row">
                  <h3 id={modelsHeadingId} className="dsm-plugin-card-title">{t('models.title')}</h3>
                  {modelsDirty ? <span className="dsm-cursor-models-dirty">{t('models.dirty')}</span> : null}
                </div>
                <p className="dsm-cursor-help" data-field="models-summary">{models === null ? t('models.description') : fill(t('models.summary'), { count: String(modelDraft?.enabledModelIds.length ?? 0) })}</p>
              </div>
              <div className="dsm-cursor-actions">
                <button type="button" disabled={modelsBusy || busy} onClick={() => { props.onRefreshModels?.() }}>
                  {modelsBusy ? t('models.refreshing') : t('models.refresh')}
                </button>
              </div>
            </div>
            <p
              id={modelsStatusId}
              className={`dsm-cursor-notice dsm-cursor-notice-${modelNoticeTone}`}
              role="status"
              aria-live="polite"
              data-field="models-status"
            >
              {modelNotice}
            </p>
            {models === null || models.models.length === 0 ? (
              <p className="dsm-cursor-help">{t('models.empty')}</p>
            ) : modelDraft === null ? null : (
              <fieldset className="dsm-cursor-models">
                <legend className="dsm-cursor-visually-hidden">{t('models.catalog')}</legend>
                {models.models.map(row => (
                  <ModelChoices
                    key={row.id}
                    t={t}
                    row={row}
                    draft={modelDraft}
                    busy={modelsBusy || busy}
                    baseId={modelsBaseId}
                    onDraft={(next) => { props.onModelDraft?.(next) }}
                  />
                ))}
              </fieldset>
            )}
            <p className="dsm-cursor-help">{t('models.note')}</p>
            <div className={`dsm-cursor-actions dsm-cursor-save-actions${modelsDirty ? ' is-floating' : ''}`}>
              <span role="status" aria-live="polite" data-field="models-draft-status">
                {modelsDirty ? t('models.dirty') : ''}
              </span>
              {props.modelsError === true ? <span className="dsm-cursor-save-error">{t('models.saveFailed')}</span> : null}
              <button className="dsm-cursor-primary" type="submit" disabled={modelsBusy || busy || !modelsDirty || hasModelConflicts || modelDraft === null || models === null || models.models.length === 0}>
                {modelsBusy ? t('models.saving') : t('models.save')}
              </button>
              <button type="button" disabled={modelsBusy || busy || !modelsDirty} onClick={() => { props.onDiscardModels?.() }}>
                {t('models.discard')}
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </section>
  )
}
