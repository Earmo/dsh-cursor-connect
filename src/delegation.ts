/**
 * DSH 委派入口共用权限、运行状态和 CLI 调用；默认拒绝未验证的只读模式。
 */
import { cursorKeyFingerprint } from './credentials.ts'
import type { CursorLaunchCredential } from './credentials.ts'
import { locateCursorCliEntry } from './cursor-cli.ts'
import { resolveDelegationDirectory } from './delegation-directory.ts'
import type { DelegationDirectory } from './delegation-directory.ts'
import {
  DELEGATION_CLEANUP_WAIT_MS,
  DELEGATION_PREPARE_TIMEOUT_MS,
  captureTemporaryDelegationDirectory,
  createTemporaryDelegationCleanup,
  waitForDelegationPhase,
} from './delegation-resources.ts'
import type { TemporaryDelegationCleanup, TemporaryDelegationDirectory } from './delegation-resources.ts'
import { DELEGATION_STOP_GRACE_MS, DELEGATION_TIMEOUT_MS, runCursorCli } from './delegation-runner.ts'
import type { CursorCliUsage, SpawnCursorCli } from './delegation-runner.ts'
import { CURSOR_DELEGATION_PERMISSIONS, isCursorDelegationPermission, isDelegationSessionId } from './status-paths.ts'
import type { CursorDelegationPermission, CursorDelegationPrefs, CursorDelegationProgress } from './status-paths.ts'

const REVIEW_PROMPT = '评审当前工作区里未提交的改动。检查已暂存、未暂存和未跟踪的文件，必要时阅读相关上下文。' +
  '按严重程度报告有证据的问题，给出文件位置、影响和修复建议。只报告结论，不修改文件。'
const MODEL_SEGMENT = '[a-z0-9][a-z0-9._-]*'
const MODEL_PARAMETER = `${MODEL_SEGMENT}=${MODEL_SEGMENT}`
const MODEL_SELECTOR = new RegExp(`^${MODEL_SEGMENT}(?:\\[${MODEL_PARAMETER}(?:,${MODEL_PARAMETER})*\\])?$`, 'iu')
const INVALID_MODEL = '模型格式无效。使用模型 ID 或 model[context=1m,effort=high]。'
const CANCELLED = 'Cursor 委派已取消。'
const MAX_PROMPT_LENGTH = 12_000
const HOUR_MS = 60 * 60 * 1_000
const SESSION_HOURLY_LIMIT = 6
const HOST_HOURLY_LIMIT = 20
const MAX_RESUMABLE_SESSIONS = 128
const CLI_SESSION_ID = /^[a-z0-9][a-z0-9_.-]{0,127}$/iu
// DSH 的工具输出校验支持 oneOf。非负安全整数的范围由 CLI 结果解析检查。
const TOKEN_COUNT_SCHEMA = { oneOf: [{ type: 'integer' }, { type: 'null' }] }

/** 委派的实时宿主设置；目录字段只供服务端使用，不发给卡片。 */
export interface CursorDelegationSettings extends CursorDelegationPrefs {
  workingDir: string
  allowedDirs: readonly string[]
}

interface CursorDelegationDeps {
  settings(): CursorDelegationSettings
  credentialChanging?(): boolean
  resolveCredential(signal: AbortSignal): Promise<CursorLaunchCredential | undefined>
  projectedDirectory?(session: unknown): string | null | undefined
  locateCli?(signal: AbortSignal): string | undefined | Promise<string | undefined>
  spawn?: SpawnCursorCli
  warn?(text: string): void
}

interface CursorInvocation {
  agent?: { id?: string, session?: { header?: { cwd?: string } } }
  signal?: AbortSignal
}

interface DelegationFailure {
  ok: false
  text: string
}

type DelegationOutcome =
  | DelegationFailure
  | { ok: true, text: string, usage: CursorCliUsage, truncated: boolean }

interface DelegationRequest {
  prompt: string
  model: string | undefined
  permission: Exclude<CursorDelegationPermission, 'read-only'>
  usesDefaultPermission: boolean
  toolDirectory?: { explicit: string | undefined, allowTemporary: boolean }
}

function parseDelegationRequest(
  args: unknown,
  defaultPermission: CursorDelegationPermission,
  source: 'tool' | 'command',
): DelegationFailure | { ok: true, request: DelegationRequest } {
  if (typeof args !== 'object' || args === null || !('message' in args) || typeof args.message !== 'string') {
    return { ok: false, text: '请提供委派指令。' }
  }
  const override = 'permission_mode' in args ? args.permission_mode : undefined
  const permission = override === undefined ? defaultPermission : override
  if (!isCursorDelegationPermission(permission)) {
    return { ok: false, text: `权限档无效；合法值：${CURSOR_DELEGATION_PERMISSIONS.join(', ')}。` }
  }
  const model = 'model' in args ? args.model : undefined
  if (model !== undefined && (typeof model !== 'string' || model.length > 256 || !MODEL_SELECTOR.test(model))) {
    return { ok: false, text: INVALID_MODEL }
  }
  const prompt = args.message.trim()
  if (prompt === '' || prompt.length > MAX_PROMPT_LENGTH || prompt.includes('\0')) {
    return { ok: false, text: `委派指令须包含 1 至 ${MAX_PROMPT_LENGTH} 个字符，且不能含空字符。` }
  }
  const workingDir = 'working_dir' in args ? args.working_dir : undefined
  const allowTemporary = 'allow_unattended' in args ? args.allow_unattended : undefined
  if (workingDir !== undefined && typeof workingDir !== 'string') return { ok: false, text: '工作目录必须是绝对路径。' }
  if (allowTemporary !== undefined && typeof allowTemporary !== 'boolean') {
    return { ok: false, text: 'allow_unattended 必须为布尔值。' }
  }
  if (permission === 'read-only') {
    return { ok: false, text: '当前 Cursor CLI 没有通过验证的只读档；本次未启动。需要允许改文件时可使用 /cursor --edit。' }
  }
  return {
    ok: true,
    request: {
      prompt, model, permission, usesDefaultPermission: override === undefined,
      ...(source === 'tool' ? { toolDirectory: { explicit: workingDir?.trim(), allowTemporary: allowTemporary === true } } : {}),
    },
  }
}

interface Preparation {
  request: DelegationRequest
  invocation: CursorInvocation
  settings: CursorDelegationSettings
  signal: AbortSignal
}

interface PreparedDelegation {
  ok: true
  credential: CursorLaunchCredential | undefined
  entry: string | undefined
  directory: DelegationDirectory
  previousSessionDirectory: string | undefined
}

function launchCredentialChanged(
  previous: CursorLaunchCredential | undefined,
  current: CursorLaunchCredential | undefined,
): boolean {
  return previous?.apiKey !== current?.apiKey || previous?.source !== current?.source
    || previous?.matchesLiveSources() === false
}

function outcomeText(value: DelegationOutcome): string {
  if (!value.ok) return value.text
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = value.usage
  const note = value.truncated ? '\n\n[Cursor 回复已截断]' : ''
  return `${value.text}${note}\n\nCursor 用量：输入 ${inputTokens ?? '未知'}，输出 ${outputTokens ?? '未知'}，`
    + `缓存读取 ${cacheReadTokens ?? '未知'}，缓存写入 ${cacheWriteTokens ?? '未知'} token。`
}

interface CursorCommandInvocation extends CursorInvocation {
  rawInput?: string
}

interface CursorCommandResult {
  kind: 'success' | 'error'
  text: string
}

interface CursorToolDefinition {
  name: string
  description: string
  timeoutMs: number
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: DelegationOutcome): { type: 'text', text: string }[]
  }
  execute(args: unknown, invocation: CursorInvocation): Promise<DelegationOutcome>
}

interface CursorCommandDefinition {
  name: string
  description: string
  recordInput: false
  input: { hint: string }
  handler(invocation: CursorCommandInvocation): Promise<CursorCommandResult>
}

/** 宿主挂载的两个入口及生命周期控制。 */
export interface CursorDelegation {
  settingsChanged(settings?: CursorDelegationSettings): void
  invalidateIdentity(): void
  /** 请求终止自己启动的委派；回复结算后，尚未确认退出的进程继续被跟踪。 */
  dispose(): Promise<void>
  /** 直到确认退出前仍提供最后的计数；没有委派时返回 null。 */
  progress(sessionId: string): CursorDelegationProgress | null
  tool: CursorToolDefinition
  command: CursorCommandDefinition
}

interface ResumableSession {
  id: string
  directory: string
  permission: CursorDelegationPermission
  keyFingerprint: string
}

interface Admission {
  sessionId: string
  at: number
}

interface ActiveDelegation {
  controller: AbortController
  counts: CursorDelegationProgress
  replyDone: Promise<void>
}

/** 宿主持有的委派状态；热重载不会遗忘未退出的进程、配额或待清理目录。 */
export interface CursorDelegationProcessState {
  readonly activeSessions: Map<string, ActiveDelegation>
  admissions: Admission[]
  readonly cleanup: TemporaryDelegationCleanup
}

/** 为宿主根上下文创建独立的委派状态，不使用用户文件或进程全局属性。 */
export function createCursorDelegationProcessState(): CursorDelegationProcessState {
  return { activeSessions: new Map(), admissions: [], cleanup: createTemporaryDelegationCleanup() }
}

const localProcessState = createCursorDelegationProcessState()

/** 工具和命令共享同一窗口；准备失败仍占用已获准的次数。 */
function admitDelegation(state: CursorDelegationProcessState, sessionId: string): DelegationFailure | undefined {
  if (state.activeSessions.has(sessionId)) return { ok: false, text: '当前会话已有 Cursor 委派在运行。' }
  const now = Date.now()
  const admissions = state.admissions.filter(entry => now - entry.at < HOUR_MS)
  state.admissions = admissions
  if (admissions.length >= HOST_HOURLY_LIMIT) return { ok: false, text: '已达到 Cursor 委派的宿主每小时上限。' }
  if (admissions.filter(entry => entry.sessionId === sessionId).length >= SESSION_HOURLY_LIMIT) {
    return { ok: false, text: '已达到 Cursor 委派的会话每小时上限。' }
  }
  admissions.push({ sessionId, at: now })
  return undefined
}

/** 创建工具和命令定义，以及它们共用的委派运行状态。 */
export function createCursorDelegation(
  deps: CursorDelegationDeps,
  state: CursorDelegationProcessState = localProcessState,
): CursorDelegation {
  const { activeSessions, cleanup } = state
  const resumable = new Map<string, ResumableSession>()
  const ownedTurns = new Set<ActiveDelegation>()
  let continuityGeneration = 0
  let disposed = false
  cleanup.retry(deps.warn)

  function clearContinuity(): void {
    resumable.clear()
    continuityGeneration += 1
  }

  function invalidateIdentity(): void {
    clearContinuity()
    for (const { controller } of ownedTurns) controller.abort()
  }

  /** 设置关闭时立即取消运行；关掉续接时，之前的结果不得重新记录会话。 */
  function settingsChanged(settings = deps.settings()): void {
    if (!settings.enabled || settings.sessionContinuity === 'off') {
      clearContinuity()
    }
    if (settings.enabled && !disposed) return
    for (const { controller } of ownedTurns) {
      controller.abort()
    }
  }

  async function dispose(): Promise<void> {
    disposed = true
    clearContinuity()
    const running = [...ownedTurns]
    for (const { controller } of running) {
      controller.abort()
    }
    // 卸载不无限等待系统关闭进程；未确认退出的运行仍占用会话，直到 close。
    await Promise.all(running.map(turn => turn.replyDone))
    cleanup.retry(deps.warn)
  }

  function progress(sessionId: string): CursorDelegationProgress | null {
    const turn = activeSessions.get(sessionId)
    if (turn === undefined) return null
    return { toolCalls: turn.counts.toolCalls, chars: turn.counts.chars }
  }

  function sessionDirectory(invocation: CursorInvocation): string | undefined {
    const session = invocation.agent?.session
    if (session === undefined) return undefined
    const projected = deps.projectedDirectory?.(session)
    if (projected !== undefined) return projected ?? undefined
    const cwd = session.header?.cwd
    return typeof cwd === 'string' ? cwd.trim() || undefined : undefined
  }

  async function prepareDelegation(
    { request, invocation, settings, signal }: Preparation,
    keepTemporaryDirectory: (directory: TemporaryDelegationDirectory) => void,
  ): Promise<PreparedDelegation | DelegationFailure> {
    const currentDirectory = sessionDirectory(invocation)
    const toolDirectory = request.toolDirectory
    if (toolDirectory === undefined && currentDirectory === undefined) {
      return { ok: false, text: '当前会话没有工作区，请在 DSH 中打开工作区后再运行 /cursor。' }
    }
    const prepared = await waitForDelegationPhase(signal, DELEGATION_PREPARE_TIMEOUT_MS, async (phaseSignal) => {
      const key = await deps.resolveCredential(phaseSignal)
      phaseSignal.throwIfAborted()
      const entry = deps.locateCli === undefined
        ? await locateCursorCliEntry(process.env, phaseSignal)
        : await deps.locateCli(phaseSignal)
      phaseSignal.throwIfAborted()
      const directories = {
        explicit: toolDirectory?.explicit,
        session: currentDirectory,
        configured: toolDirectory === undefined ? '' : settings.workingDir,
        allowed: toolDirectory === undefined ? [] : settings.allowedDirs,
        allowTemporary: toolDirectory?.allowTemporary === true,
      }
      let directory = await resolveDelegationDirectory(directories, phaseSignal)
      let temporary: TemporaryDelegationDirectory | undefined
      if (directory?.temporary === true) {
        temporary = await captureTemporaryDelegationDirectory(directory.path, deps.warn)
        if (temporary === undefined) {
          directory = undefined
        } else if (phaseSignal.aborted) {
          // mkdtemp 不支持取消；超时后才拿到的目录由清理清单接管。
          void cleanup.remove(temporary, deps.warn)
        } else {
          keepTemporaryDirectory(temporary)
        }
      }
      phaseSignal.throwIfAborted()
      if (entry === undefined || directory === undefined) return { directory, credential: key, entry, credentialChanged: false }
      const credential = await deps.resolveCredential(phaseSignal)
      phaseSignal.throwIfAborted()
      // 清除设置到删除保管库之间，可能从另一来源读到同值的旧 Key。
      const credentialChanged = launchCredentialChanged(key, credential)
      if (credentialChanged || credential === undefined) return { directory, credential, entry, credentialChanged }
      // 按当前规则复核实际启动路径；已创建的临时目录不会重新分配。
      const rechecked = await resolveDelegationDirectory(directories, phaseSignal,
        directory.temporary ? directory.path : undefined)
      const sameDirectory = rechecked?.path === directory.path && (temporary === undefined || await temporary.matchesPath())
      phaseSignal.throwIfAborted()
      const verifiedDirectory = sameDirectory ? rechecked : undefined
      // 独立退出不经过宿主。目录检查后再次确认本地凭据记录仍然生效。
      const vaultChanged = verifiedDirectory !== undefined
        && (credential.source === 'vault' || credential.source === 'browser-login')
        && await credential.matchesVaultFile?.(phaseSignal) !== true
      return {
        directory: verifiedDirectory, credential, entry, credentialChanged: vaultChanged,
      }
    })
    if (signal.aborted || prepared.kind === 'cancelled') return { ok: false, text: CANCELLED }
    if (prepared.kind === 'timeout') return { ok: false, text: 'Cursor 委派准备超时。' }
    const { credential, credentialChanged, entry, directory } = prepared.value
    if (directory === undefined) return { ok: false, text: '没有可用的工作目录，或目录超出当前会话和配置允许的范围。' }
    if (credentialChanged) return { ok: false, text: 'Cursor 凭据已变更，本次未启动。' }
    return { ok: true, credential, entry, directory, previousSessionDirectory: currentDirectory }
  }

  async function execute(
    args: unknown,
    invocation: CursorInvocation,
    source: 'tool' | 'command',
  ): Promise<DelegationOutcome> {
    const settings = deps.settings()
    settingsChanged(settings)
    if (!settings.enabled || disposed) return { ok: false, text: 'Cursor 委派未开启。' }
    const parsed = parseDelegationRequest(args, settings.permissionMode, source)
    if (!parsed.ok) return parsed
    const { request } = parsed
    const { prompt, permission, model } = request
    const sessionId = invocation.agent?.id
    if (!isDelegationSessionId(sessionId)) return { ok: false, text: '当前没有可用的 DSH 会话。' }
    if (invocation.signal?.aborted === true) return { ok: false, text: CANCELLED }
    if (deps.credentialChanging?.() === true) return { ok: false, text: 'Cursor 正在切换认证方式。' }
    const refused = admitDelegation(state, sessionId)
    if (refused !== undefined) return refused

    const controller = new AbortController()
    const signal = invocation.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, invocation.signal])
    const counts = { toolCalls: 0, chars: 0 }
    const initialGeneration = continuityGeneration
    const replyDone = Promise.withResolvers<void>()
    const turn = { controller, counts, replyDone: replyDone.promise }
    activeSessions.set(sessionId, turn)
    ownedTurns.add(turn)
    cleanup.retry(deps.warn)
    let temporaryDirectory: TemporaryDelegationDirectory | undefined
    let pendingExit: Promise<void> | undefined

    const removeTemporaryDirectory = async (): Promise<void> => {
      const directory = temporaryDirectory
      if (directory === undefined) return
      temporaryDirectory = undefined
      await waitForDelegationPhase(undefined, DELEGATION_CLEANUP_WAIT_MS,
        () => cleanup.remove(directory, deps.warn))
    }

    const release = (): void => {
      activeSessions.delete(sessionId)
      ownedTurns.delete(turn)
    }

    try {
      const prepared = await prepareDelegation({ request, invocation, settings, signal }, (directory) => {
        temporaryDirectory = directory
      })
      if (!prepared.ok) return prepared
      const { credential, entry, directory, previousSessionDirectory } = prepared
      const latest = deps.settings()
      if (!latest.enabled || signal.aborted) return { ok: false, text: CANCELLED }
      const toolDirectoriesChanged = request.toolDirectory !== undefined && (latest.workingDir !== settings.workingDir
        || latest.allowedDirs.length !== settings.allowedDirs.length
        || latest.allowedDirs.some((path, index) => path !== settings.allowedDirs[index]))
      if ((request.usesDefaultPermission && latest.permissionMode !== permission)
        || toolDirectoriesChanged
        || sessionDirectory(invocation) !== previousSessionDirectory) {
        return { ok: false, text: '委派设置已变更，本次未启动。' }
      }
      if (entry === undefined) {
        return { ok: false, text: '未找到 Cursor CLI，或默认安装不支持内存凭据存储。请参阅 https://cursor.com/docs/cli/installation 安装。' }
      }
      if (credential === undefined) return { ok: false, text: '请先配置 Cursor API Key，或在设置中登录 Cursor 账号。' }
      if (!credential.matchesLiveSources()) return { ok: false, text: 'Cursor 凭据已变更，本次未启动。' }
      const { apiKey } = credential
      if (model?.includes(apiKey) === true) return { ok: false, text: INVALID_MODEL }
      const keyFingerprint = cursorKeyFingerprint(apiKey)
      const previous = resumable.get(sessionId)
      const canResume = (): boolean => {
        if (settings.sessionContinuity !== 'auto' || initialGeneration !== continuityGeneration) return false
        const current = deps.settings()
        return current.enabled && current.sessionContinuity === 'auto'
      }
      const resumeId = canResume() && !directory.temporary && previous?.directory === directory.path
        && previous.permission === permission && previous.keyFingerprint === keyFingerprint ? previous.id : undefined
      const result = await runCursorCli({
        entry, cwd: directory.path, apiKey, prompt, permission, signal, progress: counts,
        ...(model !== undefined ? { model } : {}),
        ...(resumeId !== undefined ? { resumeId } : {}),
      }, deps.spawn)
      if (!result.ok) {
        pendingExit = result.pendingExit
        if (result.enteredSession && resumeId !== undefined) {
          // 续接已开始，CLI 可能已写入未完成的上下文。无法启动时，原会话不受影响。
          resumable.delete(sessionId)
        }
        return { ok: false, text: result.text }
      }
      if (temporaryDirectory !== undefined) {
        await removeTemporaryDirectory()
      }
      if (signal.aborted) {
        if (resumeId !== undefined) {
          resumable.delete(sessionId)
        }
        return { ok: false, text: CANCELLED }
      }
      // 成功运行替换上一次记录；缺少有效的新会话号时，下次从空会话开始。
      resumable.delete(sessionId)
      if (canResume() && !directory.temporary && result.sessionId !== undefined
        && CLI_SESSION_ID.test(result.sessionId) && !result.sessionId.includes(apiKey)) {
        resumable.set(sessionId, { id: result.sessionId, directory: directory.path, permission, keyFingerprint })
        if (resumable.size > MAX_RESUMABLE_SESSIONS) {
          const oldest = resumable.keys().next().value
          if (oldest !== undefined) {
            resumable.delete(oldest)
          }
        }
      }
      return { ok: true, text: result.text, usage: result.usage, truncated: result.truncated }
    } catch {
      return { ok: false, text: '无法准备 Cursor 委派。' }
    } finally {
      if (pendingExit === undefined) {
        if (temporaryDirectory !== undefined) {
          await removeTemporaryDirectory()
        }
        release()
      } else {
        // 用户已收到固定失败结果，退出通知只用于收回资源。
        void pendingExit.then(async () => {
          await removeTemporaryDirectory()
          release()
        })
      }
      replyDone.resolve()
    }
  }

  async function handleCommand(invocation: CursorCommandInvocation): Promise<CursorCommandResult> {
    let prompt = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
    let allowEdit = false
    let model: string | undefined
    for (;;) {
      const flag = /^(--edit|--model|--)(?:\s+|$)/u.exec(prompt)
      if (flag === null) break
      prompt = prompt.slice(flag[0].length)
      if (flag[1] === '--') break
      if (flag[1] === '--edit' && !allowEdit) {
        allowEdit = true
        continue
      }
      const value = /^(\S+)(?:\s+|$)/u.exec(prompt)
      if (flag[1] !== '--model' || model !== undefined || value?.[1] === undefined) {
        return { kind: 'error', text: '命令参数无效。使用 /cursor [--edit] [--model 模型] [指令]。' }
      }
      model = value[1].replace(/^(["'])(.*)\1$/u, '$2')
      prompt = prompt.slice(value[0].length)
    }
    const permission = allowEdit ? 'edit' : prompt === '' ? 'read-only' : undefined
    const result = await execute({ message: prompt || REVIEW_PROMPT, permission_mode: permission, model }, invocation, 'command')
    return { kind: result.ok ? 'success' : 'error', text: outcomeText(result) }
  }

  return {
    settingsChanged,
    invalidateIdentity,
    dispose,
    progress,
    tool: {
      name: 'cursor_ask',
      description: '把完整任务交给本机 Cursor CLI，返回最终答复。需要改文件或执行命令时使用相应的权限档。',
      timeoutMs: DELEGATION_PREPARE_TIMEOUT_MS + DELEGATION_TIMEOUT_MS + DELEGATION_STOP_GRACE_MS + DELEGATION_CLEANUP_WAIT_MS,
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '要交给 Cursor CLI 的完整任务。' },
          permission_mode: { type: 'string', description: `仅本次覆盖默认档：${CURSOR_DELEGATION_PERMISSIONS.join(', ')}。` },
          model: { type: 'string', description: '模型 ID，可带方括号参数，如 model[context=1m,effort=high]。' },
          working_dir: { type: 'string', description: '绝对路径，必须在当前会话目录或配置允许的目录内。' },
          allow_unattended: { type: 'boolean', description: '没有目录且任务不需要工作区时，允许在新建的临时目录中运行。' },
        },
        required: ['message'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            text: { type: 'string' },
            truncated: { type: 'boolean' },
            usage: {
              type: 'object',
              properties: {
                inputTokens: TOKEN_COUNT_SCHEMA,
                outputTokens: TOKEN_COUNT_SCHEMA,
                cacheReadTokens: TOKEN_COUNT_SCHEMA,
                cacheWriteTokens: TOKEN_COUNT_SCHEMA,
              },
              required: ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'],
              additionalProperties: false,
            },
          },
          required: ['ok', 'text'],
          additionalProperties: false,
        },
        render(_args, value) {
          return [{ type: 'text', text: outcomeText(value) }]
        },
      },
      execute: (args, invocation) => execute(args, invocation, 'tool'),
    },
    command: {
      name: 'cursor',
      description: '在当前会话的工作区运行 Cursor。--edit 仅本次允许改文件；空指令的只读评审当前不可执行。',
      // 宿主在调用处理器前记录命令；原始指令可能包含误粘贴的 Key。
      recordInput: false,
      input: { hint: '[--edit] [--model 模型] [指令]' },
      handler: handleCommand,
    },
  }
}
