/**
 * dsh-next-suggestion（宿主侧）
 *
 * 回合结束后，辅助模型对照用户意图和本轮结果查找可能遗漏的问题。
 * 客户端提供可采纳的草稿，宿主负责经复核且在授权范围内的自动跟进。
 *
 * 模型路由走辅助模型插槽（AuxiliaryModel.bindSlot），与当前会话主模型解耦；
 * 插槽未选到辅助模型时，回退到当前会话主模型路由。
 *
 * 配置以 Config 为准。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { literal, number } from 'zod'
import { AuxiliaryModel } from '@deepseek-ai/dsh-auxiliary-model'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'

import {
  MINUTE_MS, RETRY_TEXT, RETRY_MINUTES, RETRY_COUNT, retryValue,
  CANCEL_HEADER, INSIGHT_KIND, PLUGIN_NAME, POLL_MS, SUGGESTION_PATH, SETTINGS_PATH, SESSION_PARAM, DEFAULT_AUTO_FOLLOW_HOURS,
  SESSION_AUTO_HEADER, SESSION_HOURS_HEADER, SESSION_ON, SESSION_OFF, SESSION_INHERIT, HOUR_MS, parseSessionHours,
  MIN_AUTO_FOLLOW_HOURS, MAX_AUTO_FOLLOW_HOURS, DEFAULT_AUTO_ANSWER_MINUTES, MIN_AUTO_ANSWER_MINUTES, MAX_AUTO_ANSWER_MINUTES,
} from './shared.js'
import { codeEvidence } from './code.js'
import { readProgress, decideFollowup } from './progress.js'
import { createIntentReader, isAutomaticTurn, isScopeChange, isTurnInput, observeRecoveryInput, nextRetry, projectGapQuestion, taskProgress } from './intent.js'
import { atRoundLimit, auditReason, BLOCKED, GOAL_CHANGE, nativeHoldReason, sameGoal, terminalChange, workBlocked } from './goals.js'
import { createSubagentTracker, isChild, isReport } from './subagents.js'
import { PROJECT_TABLE, projectPointers, projectSchema, restoreProject } from './project.js'

export const name = PLUGIN_NAME
export const inject = ['llm', 'webServer', 'storageDomain']

// 保留旧表的声明以兼容已有存储。旧版仅记录关闭项，无法推断用户主动开启过哪些会话。
const DISABLED_TABLE = 'disabled'
export const AUTO_TABLE = 'auto_send'
export const HOURS_TABLE = 'follow_hours'
const sessionPreferences = defineDomain({
  name: PLUGIN_NAME.replaceAll('-', '_'),
  version: 1,
  tables: {
    [DISABLED_TABLE]: domainTable(literal(true)),
    [AUTO_TABLE]: domainTable(literal(true)),
    [HOURS_TABLE]: domainTable(number().int().min(MIN_AUTO_FOLLOW_HOURS).max(MAX_AUTO_FOLLOW_HOURS)),
    [PROJECT_TABLE]: domainTable(projectSchema),
  },
})

/** 设置项配置 schema；volatile 字段可在设置页实时编辑。 */
const retryField = ({ min, max, initial }) => z.number().min(min).max(max).step(1).default(initial).volatile()

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  progressOnly: z.boolean().default(false).volatile(),
  autoFollowHours: z.number().min(MIN_AUTO_FOLLOW_HOURS).max(MAX_AUTO_FOLLOW_HOURS).step(1).default(DEFAULT_AUTO_FOLLOW_HOURS).volatile(),
  [RETRY_MINUTES.key]: retryField(RETRY_MINUTES),
  [RETRY_COUNT.key]: retryField(RETRY_COUNT),
  autoAnswer: z.boolean().default(true).volatile(),
  autoAnswerMinutes: z.number().min(MIN_AUTO_ANSWER_MINUTES).max(MAX_AUTO_ANSWER_MINUTES).step(1).default(DEFAULT_AUTO_ANSWER_MINUTES).volatile(),
  autoAnswerFallback: z.boolean().default(true).volatile(),
  autoAnswerFallbackMinutes: z.number().min(MIN_AUTO_ANSWER_MINUTES).max(MAX_AUTO_ANSWER_MINUTES).step(1).default(DEFAULT_AUTO_ANSWER_MINUTES).volatile(),
  promptAssertions: z.string().default('').volatile(),
})


/** 建议输出令牌上限（含思考与正文）。 */
const MAX_OUTPUT_TOKENS = 16384
const TRUNCATED = 'max-tokens'
/** 回合结束后等待的防抖毫秒数，避免连续多次回复时重复生成。 */
const DEBOUNCE_MS = 500
const MANUAL_DEBOUNCE_MS = 100
/** 单次辅助请求的超时毫秒数（5 分钟）。 */
const TIMEOUT_MS = 5 * 60_000
// 自动轮的总时限从判断开始计算，不计主任务、子任务和队列的等待。
const AUTO_DECISION_MS = 60_000
const CODE_DECISION_MS = 180_000
const DIFF_TIMEOUT_MS = 1500
/** 辅助模型失败后的重试次数（不含首次尝试）。 */
const AUX_MAX_RETRIES = 3
/** 从全局工作约定中截取“通用工作习惯”章节，作为第 3 优先级“用户习惯”的参考。 */
function loadHabitExcerpt() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  try {
    const text = readFileSync(join(home, 'AGENTS.md'), 'utf8')
    const section = text.match(/##[^\n]*通用工作习惯[\s\S]*?(?=\n## |$)/)
    return codePointSlice((section ? section[0] : text).trim(), 2400)
  } catch {
    return ''
  }
}

/** 读取 volatile 配置字段：Loader 下是 { get() } 引用，纯对象下是裸值。 */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/** 读取当前生效设置（每次调用都重新读取，跟随设置页的实时修改）。 */
function readSettings(config) {
  const rawEnabled = unwrap(config?.enabled)
  const rawHours = Number(unwrap(config?.autoFollowHours))
  const hours = Number.isFinite(rawHours)
    ? Math.min(MAX_AUTO_FOLLOW_HOURS, Math.max(MIN_AUTO_FOLLOW_HOURS, Math.round(rawHours)))
    : DEFAULT_AUTO_FOLLOW_HOURS
  const rawMinutes = Number(unwrap(config?.autoAnswerMinutes))
  const minutes = Number.isFinite(rawMinutes)
    ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(rawMinutes)))
    : DEFAULT_AUTO_ANSWER_MINUTES
  const rawFallbackMinutes = Number(unwrap(config?.autoAnswerFallbackMinutes))
  const fallbackMinutes = Number.isFinite(rawFallbackMinutes)
    ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(rawFallbackMinutes)))
    : DEFAULT_AUTO_ANSWER_MINUTES
  const rawAssertions = unwrap(config?.promptAssertions)
  return {
    enabled: rawEnabled !== false,
    progressOnly: unwrap(config?.progressOnly) === true,
    autoFollowHours: hours,
    [RETRY_MINUTES.key]: retryValue(RETRY_MINUTES, unwrap(config?.[RETRY_MINUTES.key])),
    [RETRY_COUNT.key]: retryValue(RETRY_COUNT, unwrap(config?.[RETRY_COUNT.key])),
    autoAnswer: unwrap(config?.autoAnswer) !== false,
    autoAnswerMinutes: minutes,
    autoAnswerFallback: unwrap(config?.autoAnswerFallback) !== false,
    autoAnswerFallbackMinutes: fallbackMinutes,
    promptAssertions: typeof rawAssertions === 'string' ? rawAssertions : '',
  }
}

/** 按码点截断，避免拆开代理对。 */
function codePointSlice(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

/** 从模型输出块中提取纯文本。 */
function textOfBlocks(blocks) {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export async function apply(ctx, config = {}) {
  const domain = await ctx.storageDomain.open(sessionPreferences)
  ctx.effect(() => () => domain.close(), 'dsh-next-suggestion: session preferences')
  const automatic = domain.table(AUTO_TABLE)
  const followHours = domain.table(HOURS_TABLE)
  const projects = domain.table(PROJECT_TABLE)
  const saving = new Map()
  // 已勾选的会话在插件加载时重新计时。切换面板或释放会话不改变起点。
  const loadedAt = Date.now()
  const followStarts = new Map()
  const habitExcerpt = loadHabitExcerpt()

  function logDebug(event, fields) {
    try {
      if (typeof ctx.logger?.debug === 'function') {
        ctx.logger.debug(`[dsh-next-suggestion] ${event} ${JSON.stringify(fields)}`)
      }
    } catch {}
  }
  const slot = AuxiliaryModel.bindSlot(ctx, {
    id: 'next-suggestion',
    defaultModel: 'auxiliary',
    defaultEffort: 'inherit',
    label: { en: 'Next suggestion', zh: '后续建议', ja: '次の提案', es: 'Sugerencia siguiente', fr: 'Suggestion suivante', de: 'Nächster Vorschlag', ru: 'Следующее предложение', pt: 'Próxima sugestão' },
  })

  const store = new Map()
  const inflight = new Map()
  const recoveryTurns = new Map()
  const histories = new Map()
  const readIntent = createIntentReader()
  const changeEvents = new WeakMap()
  const scheduledEnds = new WeakMap()
  const children = createSubagentTracker(ctx, invalidate)

  async function readCode(session, archive, signal) {
    if (!archive?.codeRounds?.length) return []
    const timeout = AbortSignal.timeout(DIFF_TIMEOUT_MS)
    const local = AbortSignal.any([signal, timeout])
    try {
      return await raceAbort(codeEvidence(archive, session.id, ctx.get?.('workspaceChanges'), local), local)
    } catch {
      signal.throwIfAborted()
      logDebug('followup/code-fallback', { sessionId: session.id, timeout: timeout.aborted })
      return codeEvidence(archive, session.id, undefined, signal)
    }
  }

  function turnChanges(session) {
    const event = changeEvents.get(session)
    if (!event) return
    let stats
    try {
      stats = ctx.get?.('workspaceChanges')?.summary(session.id, event.seq)
    } catch {
      logDebug('followup/summary-unavailable', { sessionId: session.id, seq: event.seq })
      return
    }
    if (stats && stats.turn === event.data.turn) {
      return { files: stats.total, added: stats.added, deleted: stats.deleted }
    }
  }

  function stopAutoSend(id, retryReason = 'retry-disabled') {
    recoveryTurns.delete(id)
    const pending = inflight.get(id)
    if (!pending) return
    if (pending.retry) {
      cancelInflight(id, 'recovery disabled')
      return stopRecovery(id, retryReason)
    }
    // 旧轮次可以继续生成可编辑建议，重新开启后也不能补发。
    pending.autoEligible = false
    if (snapshotOf(id).auto) {
      cancelInflight(id, 'auto-send disabled')
      record(id, { auto: false })
    }
  }

  function stopAllAutoSend() {
    recoveryTurns.clear()
    for (const id of inflight.keys()) stopAutoSend(id)
  }

  ctx.on('loader/volatile-update', () => {
    const settings = readSettings(config)
    if (!settings.enabled) return stopAllAutoSend()
    // 修改间隔时从本次错误发生时重算，不重置同一组重试的序号。
    for (const [id, pending] of [...inflight]) {
      if (expirePending(id, settings)) continue
      const { retry } = pending
      if (!retry || (retry.minutes === settings.modelRetryMinutes && retry.limit === settings.modelRetryCount)) continue
      cancelInflight(id, 'retry settings changed')
      schedule(pending.session, pending.turnEndSeq, pending)
    }
  })

  function snapshotOf(sessionId) {
    return store.get(sessionId) ?? { seq: 0, status: 'idle', text: '', updatedAt: 0, createdAt: 0 }
  }

  function record(sessionId, patch) {
    const prev = snapshotOf(sessionId)
    store.set(sessionId, { ...prev, ...(patch.status === 'thinking' && { reason: undefined }), ...patch, updatedAt: Date.now() })
  }

  function cancelInflight(sessionId, reason) {
    const pending = inflight.get(sessionId)
    if (pending === undefined) return
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.controller.abort(new Error(reason))
    inflight.delete(sessionId)
  }

  function sessionCreatedAt(id, agent = ctx.get?.('agents')?.get(id)) {
    const created = snapshotOf(id).createdAt || agent?.session?.header?.createdAt
    return Number.isFinite(created) ? created : 0
  }

  function followWindow(settings, createdAt, id) {
    const change = saving.get(id)
    const sessionAutoSend = !change?.mode && automatic.get(id) === true
    const autoSendSince = sessionAutoSend ? Math.max(createdAt, followStarts.get(id) ?? loadedAt) : 0
    const sessionFollowHours = followHours.get(id) ?? null
    const hours = sessionFollowHours ?? settings.autoFollowHours
    const deadline = sessionAutoSend ? autoSendSince + hours * HOUR_MS : 0
    const now = Date.now()
    // 保存时不提前放宽，也不让正在缩短的期限内有旧消息越过新截止时间。
    const limit = change ? Math.min(deadline, autoSendSince + (change.hours ?? settings.autoFollowHours) * HOUR_MS) : deadline
    const allowed = settings.enabled && sessionAutoSend && now < limit
    return { autoSendSince, sessionFollowHours, deadline, now, sessionAutoSend, allowed }
  }

  function expirePending(id, settings) {
    const { deadline, now } = followWindow(settings, sessionCreatedAt(id), id)
    if (!deadline || (now < deadline && (inflight.get(id)?.retry?.at ?? 0) < deadline)) return false
    stopAutoSend(id, 'retry-expired')
    return true
  }

  // 客户端只负责撤销。一个会话的一轮只能由宿主投递一次，不依赖前台标签页。
  // 一轮只有一个有效请求。重算沿用本轮开始前的历史和自动发送权限，不把旧草稿当成已发送。
  function schedule(session, turnEndSeq, prior, retry = prior?.retry) {
    const id = String(session.id)
    const prev = snapshotOf(id)
    const start = session.header?.createdAt
    const createdAt = Number.isFinite(start) ? start : prev.createdAt || Date.now()
    const settings = readSettings(config)
    const { allowed, deadline } = followWindow(settings, createdAt, id)
    if (!settings.enabled || (retry && !allowed)) {
      record(id, { status: 'idle', text: '', auto: false })
      return
    }
    const seq = prev.seq + 1
    const controller = new AbortController()
    const pending = {
      session, turnEndSeq, controller, autoEligible: allowed && (prior?.autoEligible ?? true),
      previous: prior ? prior.previous : histories.get(id), reading: false,
      followupStartedAt: prior?.followupStartedAt ?? Date.now(), stage: 'queued',
    }
    inflight.set(id, pending)
    record(id, { seq, status: 'thinking', text: '', auto: false, kind: '', counts: '', createdAt })
    if (!retry) {
      pending.timer = setTimeout(() => { void generate(session, id, seq, pending) }, pending.autoEligible ? DEBOUNCE_MS : MANUAL_DEBOUNCE_MS)
      return
    }

    // 错误恢复不进入模型流程。只挂一个定时器，重试轮再次失败才安排下一次。
    const { modelRetryMinutes: minutes, modelRetryCount: limit } = settings
    const at = retry.failedAt + minutes * MINUTE_MS
    if (retry.attempt > limit) return stopRecovery(id, 'retry-exhausted')
    if (at >= deadline) return stopRecovery(id, 'retry-expired')
    pending.retry = { ...retry, minutes, limit, at }
    pending.waitingForChildren = children.busy(session)
    try {
      const progress = readProgress(ctx, session)
      const hold = nativeHoldReason(progress.native)
      if (hold || workBlocked(progress.native)) return holdFollowup(id, hold ?? 'native-blocked')
      record(id, { reason: 'retry-waiting' })
      offer(session, seq, controller, { text: RETRY_TEXT, kind: 'retry' }, progress)
    } catch (error) {
      ctx.logger?.warn?.('[dsh-next-suggestion] 无法安排模型重试：' + String(error))
      stopRecovery(id, 'retry-unavailable')
    }
  }

  function invalidate(session) {
    const id = String(session.id)
    const pending = inflight.get(id)
    if (pending?.session !== session) return
    if (pending.retry) {
      if (!pending.waitingForChildren) {
        cancelInflight(id, 'new subagent work')
        return stopRecovery(id, 'retry-superseded')
      }
      if (children.busy(session)) return
      pending.waitingForChildren = false
    }
    if (!pending.reading) return
    cancelInflight(id, 'subagent work changed')
    if (pending.previous) histories.set(id, pending.previous)
    else histories.delete(id)
    schedule(session, pending.turnEndSeq, pending)
  }

  function yieldToMain(agent, session) {
    if (agent && agent.session === session && ctx.get?.('agents')?.get(session.id) === agent &&
        agent.status === 'idle' && !agent.inbox.nextTurn.length &&
        !agent.inbox.nextStep.some(m => isTurnInput(m) || m.source?.kind === 'user' || isReport(m))) return false
    const id = String(session.id)
    record(id, { status: 'idle', text: '', auto: false, kind: '' })
    cancelInflight(id, 'main agent has new work')
    return true
  }

  // DSH 在等待子树期间可能把结果送回主会话，触发下一轮。此时旧轮次不能再工作。
  async function waitForWork(agent, signal, pending) {
    const idle = () => {
      if (pending) pending.stage = 'waiting-main'
      return raceAbort(agent.whenIdle(), signal)
    }
    if (agent.whenIdle) await idle()
    const service = ctx.get?.('subagents')
    if (!service?.waitForTreeWork) return false
    if (pending) pending.stage = 'waiting-children'
    const joined = await raceAbort(service.waitForTreeWork(agent), signal)
    if (joined && agent.whenIdle) await idle()
    return joined
  }

  function holdFollowup(id, reason = 'goal-changed', kind = 'native') {
    inflight.delete(id)
    record(id, { status: 'empty', text: '', auto: false, kind, reason })
  }

  function stopRecovery(id, reason = 'retry-disabled') {
    logDebug('followup/retry', { sessionId: id, reason })
    holdFollowup(id, reason, 'idle')
  }

  function offer(session, seq, controller, decision, originalProgress) {
    let { text, kind } = decision
    const { quote, history } = decision
    const id = String(session.id)
    const current = snapshotOf(id)
    if (controller.signal.aborted || current.seq !== seq) return
    const settings = readSettings(config)
    const window = followWindow(settings, current.createdAt, id)
    const pending = inflight.get(id)
    const blocked = workBlocked(originalProgress.native)
    const auto = Boolean(pending?.autoEligible && window.allowed && !(blocked && decision.manualOnly))
    const retry = pending?.retry
    if (retry && !auto) return stopRecovery(id)
    const holdBlocked = () => holdFollowup(id, 'blocked-work-changed', BLOCKED)
    if (blocked && (settings.progressOnly || kind !== INSIGHT_KIND)) return holdBlocked()
    function nudgeOnly() {
      const recent = history.recent.slice(0, -1)
      text = history.project?.goals.length === 0 ? taskProgress(recent) : projectGapQuestion(recent)
      kind = 'nudge'
      history.recent[history.recent.length - 1] = text
    }
    if ((auto && decision.manualOnly) || (settings.progressOnly && (quote || kind === INSIGHT_KIND))) nudgeOnly()
    record(id, { status: 'ready', text, kind, counts: originalProgress.counts, auto })
    if (!auto) return
    const delay = retry ? Math.max(0, retry.at - Date.now()) : POLL_MS * 3
    pending.timer = setTimeout(async () => {
      const { signal } = controller
      try {
        const agents = ctx.get?.('agents')
        const agent = agents?.get(session.id)
        if (!agent || agent.session !== session) throw new Error('当前会话没有可续发的 agent')
        const joined = await waitForWork(agent, signal)
        const latest = snapshotOf(id)
        if (signal.aborted || latest.seq !== seq || !latest.auto || ctx.fiber?.isLive === false) return
        const live = readSettings(config)
        if (yieldToMain(agent, session)) return
        if (!followWindow(live, latest.createdAt, id).allowed) {
          if (retry) return stopRecovery(id, 'retry-expired')
          record(id, { auto: false })
          return
        }
        if (retry && retry.attempt > live.modelRetryCount) return stopRecovery(id, 'retry-exhausted')
        if (children.busy(session) || (joined && !retry)) {
          // 没有宿主等待服务时，等最后一个子任务结束，再按原到期时间检查。
          if (retry) pending.reading = true
          else invalidate(session)
          return
        }
        const progress = readProgress(ctx, session)
        if (!sameGoal(originalProgress.native, progress.native)) return holdFollowup(id)
        const outdatedTask = kind === 'focus' && (live.progressOnly || progress.active.length !== 1 || progress.active[0].content.trim() !== quote)
        const outdatedInsight = kind === INSIGHT_KIND && (live.progressOnly || decision.manualOnly ||
          progress.counts !== originalProgress.counts || JSON.stringify(progress.items) !== JSON.stringify(originalProgress.items))
        if (blocked && (outdatedTask || outdatedInsight)) return holdBlocked()
        if (outdatedTask || outdatedInsight || (kind === 'confirm' && progress.open)) nudgeOnly()
        record(id, { status: 'empty', text: '', auto: false, ...(retry && { reason: 'retry-sent' }) })
        inflight.delete(id)
        const source = { kind: PLUGIN_NAME }
        if (retry) source.retryAttempt = retry.attempt
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
        if (!retry && latest.lastDecision?.seq === seq && snapshotOf(id).lastDecision === latest.lastDecision) {
          record(id, { lastDecision: { ...latest.lastDecision, sentAfterMs: Date.now() - pending.followupStartedAt } })
        }
        logDebug('followup/sent', { sessionId: id, seq, kind })
      } catch (error) {
        if (signal.aborted || snapshotOf(id).seq !== seq) return
        inflight.delete(id)
        record(id, { status: 'ready', text, auto: false, kind: 'deliveryError' })
        ctx.logger?.warn?.('[dsh-next-suggestion] 续发失败：' + String(error))
      }
    }, delay)
  }

  function primaryRoute(session) {
    const header = session.requestHeader?.()
    const routeConfig = header?.config
    if (routeConfig?.provider && routeConfig?.model) {
      return { provider: routeConfig.provider, model: routeConfig.model }
    }
    return undefined
  }

  function primarySelection(session) {
    const config = session.requestHeader?.()?.config
    if (!config || typeof config.provider !== 'string' || typeof config.model !== 'string') return undefined
    const effort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort : undefined
    return {
      route: { provider: config.provider, model: config.model },
      ...(effort === undefined ? {} : { configure: (controls) => ({ ...controls, reasoningEffort: effort }) }),
    }
  }

  async function requestSuggestion(selection, requestOptions, outerSignal) {
    const attemptController = new AbortController()
    const abortAttempt = () => attemptController.abort(outerSignal.reason ?? new Error('suggestion request aborted'))
    if (outerSignal.aborted) abortAttempt()
    else outerSignal.addEventListener('abort', abortAttempt, { once: true })
    const timer = setTimeout(() => attemptController.abort(new Error('next-suggestion timed out')), TIMEOUT_MS)
    const signal = attemptController.signal
    try {
      const prepared = await raceAbort(
        ctx.llm.prepareCall({ ...selection.route, maxTokens: MAX_OUTPUT_TOKENS }, signal, selection.configure),
        signal,
      )
      const assembler = new BlockAssembler()
      const streamOptions = { ...prepared.config, ...requestOptions, signal }
      const stream = prepared.stream(streamOptions)[Symbol.asyncIterator]()
      try {
        while (true) {
          const next = await raceAbort(stream.next(), signal)
          if (next.done) break
          signal.throwIfAborted()
          assembler.push(next.value)
        }
      } finally {
        if (typeof stream.return === 'function') {
          try { await raceAbort(Promise.resolve(stream.return()), signal) } catch {}
        }
      }
      signal.throwIfAborted()
      if (assembler.finish.kind === TRUNCATED) {
        throw Object.assign(new Error('模型输出触及上限，丢弃不完整结果'), { code: TRUNCATED })
      }
      if (assembler.finish.kind === 'error') throw new Error('model stream failed')
      return { ok: true, text: textOfBlocks(assembler.blocks()) }
    } catch (error) {
      return { ok: false, error }
    } finally {
      clearTimeout(timer)
      outerSignal.removeEventListener('abort', abortAttempt)
    }
  }

  async function generate(session, sessionId, seq, pending) {
    const { controller, turnEndSeq, followupStartedAt } = pending
    const startedAt = Date.now()
    // 只留最近一次决策的阶段、时间和程序错误码，不留原话、候选或复核意见。
    const stages = []
    const timed = async (stage, run, model = false) => {
      const start = Date.now()
      const entry = { stage, offsetMs: start - followupStartedAt }
      stages.push(entry)
      try {
        return await run()
      } finally {
        entry.ms = Date.now() - start
        if (model) entry.attempts = pending.modelAttempt
      }
    }
    const signal = controller.signal
    let deadline
    const isCurrent = () => snapshotOf(sessionId).seq === seq
    const abortIfCancelled = () => {
      if (!signal.aborted) return false
      const current = snapshotOf(sessionId)
      if (current.seq === seq && current.status === 'thinking') {
        record(sessionId, { seq, status: 'error', text: '' })
      }
      return true
    }
    try {
      const agents = ctx.get?.('agents')
      const agent = agents?.get(session.id)
      if (agent?.session === session) {
        await timed('wait', () => waitForWork(agent, signal, pending))
        if (abortIfCancelled() || !isCurrent()) return
      }
      if (agents && yieldToMain(agent, session)) return
      pending.reading = true
      // 无等待服务或有暂时停靠的子代理时，由最后一次结束事件重新调度。
      if (children.busy(session)) {
        pending.stage = 'waiting-children'
        return
      }
      const generationSettings = readSettings(config)
      if (!generationSettings.enabled) {
        if (isCurrent()) record(sessionId, { seq, status: 'idle', text: '' })
        return
      }
      const progress = readProgress(ctx, session)
      const hold = nativeHoldReason(progress.native)
      if (hold) return holdFollowup(sessionId, hold)
      const budget = new AbortController()
      const modelSignal = AbortSignal.any([signal, budget.signal])
      const runModel = async (systemPrompt, userText, stage) => {
        modelSignal.throwIfAborted()
        pending.stage = stage
        pending.modelAttempt = 0
        const requestOptions = {
          system: systemPrompt,
          messages: [createUserMessage({
            content: [{ type: 'text', text: userText }],
            source: { kind: PLUGIN_NAME },
          })],
          sessionId,
          purpose: 'next-suggestion',
        }
        let lastError
        let selection
        try {
          selection = await raceAbort(slot.resolve(() => primaryRoute(session), modelSignal), modelSignal)
        } catch (error) {
          modelSignal.throwIfAborted()
          lastError = error
          ctx.logger?.warn?.(`[dsh-next-suggestion] auxiliary model selection failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        const attempt = async (route, channel, number) => {
          modelSignal.throwIfAborted()
          pending.modelAttempt++
          const started = Date.now()
          const result = await requestSuggestion(route, requestOptions, modelSignal)
          modelSignal.throwIfAborted()
          if (result.ok) {
            logDebug(channel + '/success', { sessionId, seq, stage, attempt: number, provider: route.route.provider,
              model: route.route.model, elapsedMs: Date.now() - started })
            return result.text
          }
          lastError = result.error
          ctx.logger?.warn?.(`[dsh-next-suggestion] ${stage}/${channel} attempt ${number}: ${lastError?.code ?? 'model-error'} ${lastError?.message ?? ''}`)
        }
        // 截断只重试当前阶段一次，不重复已经成功的判断，也不解析残缺的 JSON 或复核结论。
        const run = async (route, channel, retries) => {
          for (let number = 1; number <= retries + 1; number++) {
            const text = await attempt(route, channel, number)
            if (text !== undefined) return text
            if (lastError?.code === TRUNCATED) {
              const retry = await attempt(route, channel, number + 1)
              if (retry !== undefined) return retry
              throw lastError
            }
          }
        }
        if (selection) {
          const text = await run(selection, 'aux', AUX_MAX_RETRIES)
          if (text !== undefined) return text
        }
        const fallback = primarySelection(session)
        if (fallback) {
          ctx.logger?.warn?.(`[dsh-next-suggestion] switching to primary model ${fallback.route.provider}/${fallback.route.model}`)
          const text = await run(fallback, 'primary-fallback', 0)
          if (text !== undefined) return text
        }
        throw lastError instanceof Error ? lastError : new Error('suggestion model unavailable')
      }

      pending.stage = 'context'
      const { messages, archive, reports } = await timed('context', () => readIntent(session, turnEndSeq, signal, progress.native))
      if (abortIfCancelled() || !isCurrent()) return
      let previous = pending.previous
      if (!previous && archive && messages.length) {
        try {
          const project = await restoreProject(projects.get(sessionId), archive, session, signal)
          if (project) previous = { project }
        } catch (error) {
          signal.throwIfAborted()
          ctx.logger?.warn?.(`[dsh-next-suggestion] 项目引用读取失败，使用原始会话重新判断：${error.message}`)
        }
      }
      if (abortIfCancelled() || !isCurrent()) return
      // 手动草稿不能因中途重新开启或延长时限而转为自动投递。
      pending.autoEligible &&= followWindow(generationSettings, snapshotOf(sessionId).createdAt, sessionId).allowed
      const settings = { ...generationSettings, autoSend: pending.autoEligible }
      const decisionStart = Date.now()
      // 只取消模型请求，让决策层降级到缺口问句。用户接管和会话取消仍会终止整轮。
      const armDeadline = limit => {
        clearTimeout(deadline)
        deadline = setTimeout(() => budget.abort(Object.assign(new Error('自动跟进判断超时'), {
          code: 'decision-timeout',
        })), Math.max(0, decisionStart + limit - Date.now()))
      }
      if (settings.autoSend && isAutomaticTurn(messages, archive)) armDeadline(AUTO_DECISION_MS)
      let hasCode = false
      const callModel = async (systemPrompt, userText, stage) => {
        // 仍在分类完成且实际加入片段后才延长总时限，预读不能为慢分类续时。
        if (stage === 'plan' && hasCode && deadline && !budget.signal.aborted) armDeadline(CODE_DECISION_MS)
        const result = await timed(stage, () => runModel(systemPrompt, userText, stage), true)
        if (stage === 'classify') {
          pending.stage = 'code'
          pending.modelAttempt = 0
        }
        return result
      }
      const decision = await decideFollowup({
        messages, archive, settings, habits: habitExcerpt, progress, changes: turnChanges(session),
        readCode: async () => {
          pending.stage = 'code'
          pending.modelAttempt = 0
          const rows = await timed('code', () => readCode(session, archive, signal))
          hasCode = rows.length > 0
          return rows
        },
        subagents: children.snapshot(session, reports),
        previous, signal, callModel,
        onReject: code => { stages.at(-1).rejection = code },
        warn: error => ctx.logger?.warn?.('[dsh-next-suggestion] 判断不可用：' + String(error)),
      })
      if (abortIfCancelled() || !isCurrent()) return
      pending.stage = 'finalize'
      pending.modelAttempt = 0
      const { kind, text, history, reason } = decision
      if (archive && history?.project && history.project !== previous?.project) {
        try {
          await projects.put(sessionId, projectPointers(history.project, turnEndSeq))
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-next-suggestion] 项目引用保存失败：${error.message}`)
        }
        if (abortIfCancelled() || !isCurrent()) return
      }
      if (!sameGoal(progress.native, readProgress(ctx, session).native)) return holdFollowup(sessionId)
      const lastDecision = { seq, turnEndSeq, startedAt: followupStartedAt, elapsedMs: Date.now() - followupStartedAt, stages }
      record(sessionId, { lastDecision, reason: reason ?? (archive?.audit ? auditReason(progress.native) : undefined) })
      if (history) histories.set(sessionId, history)
      else histories.delete(sessionId)
      if (text) offer(session, seq, controller, decision, progress)
      else {
        inflight.delete(sessionId)
        record(sessionId, { status: 'empty', text: '', auto: false, kind, counts: progress.counts })
      }
      if (reason) ctx.logger?.warn?.(`[dsh-next-suggestion] followup/decision ${sessionId} #${seq} ${reason}`)
      logDebug('followup/decision', { sessionId, seq, kind: snapshotOf(sessionId).kind, reason, latencyMs: Date.now() - startedAt, lastDecision })
    } catch (error) {
      if (abortIfCancelled()) return
      ctx.logger?.warn?.(`[dsh-next-suggestion] generate failed: ${error instanceof Error ? error.message : String(error)}`)
      if (isCurrent()) record(sessionId, { seq, status: 'error', text: '' })
    } finally {
      clearTimeout(deadline)
    }
  }

  ctx.effect(() => () => {
    for (const id of inflight.keys()) cancelInflight(id, 'plugin disposed')
    recoveryTurns.clear()
    histories.clear()
    followStarts.clear()
    store.clear()
  }, 'dsh-next-suggestion: release pending work')

  ctx.on('session/event', (session, event) => {
    children.observe(session, event)
    if (isChild(session)) return
    const sessionId = String(session.id)
    if (isScopeChange(event.type)) {
      recoveryTurns.delete(sessionId)
      if (inflight.get(sessionId)?.retry) stopAutoSend(sessionId)
    }
    observeRecoveryInput(recoveryTurns.get(sessionId), event)
    if (event.type === 'user/message' && isTurnInput(event.data)) children.reset(session)
    if (event.type === 'agent/inbox/spliced' && event.data.inserted?.some(isReport)) {
      invalidate(session)
      return
    }
    if (event?.type === 'workspace/changes') {
      changeEvents.set(session, event)
      return
    }
    if (event.type === GOAL_CHANGE && terminalChange(event.data) && atRoundLimit(event.data.goal)) {
      // 保留尚未执行的轮末定时器。若已开始判断则按最新投影重算，已投递或撤销的不补发。
      invalidate(session)
      return
    }
    if (isScopeChange(event?.type)) {
      // 主任务执行中经常会创建或完成原生目标。撤销旧建议时仍保留主任务的执行状态。
      const mainRunning = snapshotOf(sessionId).status === 'thinking' && !inflight.has(sessionId)
      cancelInflight(sessionId, 'session scope changed')
      if (event.type === GOAL_CHANGE && terminalChange(event.data)) {
        // 结案变更只撤销旧稿；本轮原话、工作区变更和子任务仍是审查依据。
        if (!mainRunning) record(sessionId, { status: 'idle', text: '', auto: false, kind: '', reason: undefined })
        return
      }
      if (event.type !== GOAL_CHANGE || event.data?.operation !== 'create') {
        changeEvents.delete(session)
        children.reset(session, true)
      }
      histories.delete(sessionId)
      if (!mainRunning) store.delete(sessionId)
      return
    }
    if (event?.type === 'turn/start') {
      changeEvents.delete(session)
      cancelInflight(sessionId, 'superseded by a new turn')
      const prev = snapshotOf(sessionId)
      const createdAt = session.header?.createdAt ?? prev.createdAt
      recoveryTurns.delete(sessionId)
      if (Number.isSafeInteger(event.data?.turn) && followWindow(readSettings(config), createdAt, sessionId).allowed) {
        recoveryTurns.set(sessionId, { number: event.data.turn })
      }
      record(sessionId, { seq: prev.seq + 1, status: 'thinking', text: '', auto: false, kind: '', counts: '', createdAt })
      return
    }
    if (event?.type !== 'turn/end') return
    if (Number.isSafeInteger(event.seq)) {
      if (event.seq <= scheduledEnds.get(session)) return
      scheduledEnds.set(session, event.seq)
    }

    const turn = recoveryTurns.get(sessionId)
    recoveryTurns.delete(sessionId)
    cancelInflight(sessionId, 'superseded by a newer turn')
    if (event?.data?.reason?.kind !== 'completed') {
      const reason = event.data?.reason
      if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') {
        // 只重新计时，不续跑被用户停止的轮次，也不改变此会话的自动发送开关。
        if (automatic.get(sessionId) === true) followStarts.set(sessionId, Date.now())
      }
      children.reset(session, true)
      const retry = nextRetry(turn, event.data)
      if (retry && Number.isSafeInteger(event.seq)) schedule(session, event.seq, undefined, retry)
      else record(sessionId, { status: 'idle', text: '', auto: false, kind: '', reason: event.data?.reason?.kind === 'error' ? 'turn-error' : 'turn-stopped' })
      return
    }

    schedule(session, event.seq)
  })

  ctx.on('session/disposed', (session) => {
    const sessionId = String(session.id)
    recoveryTurns.delete(sessionId)
    children.reset(session, true)
    cancelInflight(sessionId, 'session disposed')
    store.delete(sessionId)
    histories.delete(sessionId)
  })

  function sessionParam(req) {
    return new URL(req.url ?? '', 'http://localhost').searchParams.get(SESSION_PARAM) ?? ''
  }

  function isOwner(peer) {
    return peer?.principal?.kind === 'owner'
  }

  async function saveSessionPreference(id, mode, rawHours, peer) {
    if (!isOwner(peer)) return 403
    if (!id || id.length > 256 || /[\p{C}\s]/u.test(id)) return 400
    if (mode !== undefined && (rawHours !== undefined || (mode !== SESSION_OFF && mode !== SESSION_ON))) return 400
    const hours = rawHours === SESSION_INHERIT ? null : parseSessionHours(rawHours)
    if (mode === undefined && hours === undefined) return 400
    if (saving.has(id) || (mode === SESSION_ON && !readSettings(config).enabled)) return 409
    if (mode === SESSION_ON && automatic.get(id) === true) return 204
    saving.set(id, { mode, hours })
    try {
      if (mode === undefined) {
        if (hours === null) await followHours.delete(id)
        else await followHours.put(id, hours)
        expirePending(id, readSettings(config))
      } else if (mode === SESSION_OFF) {
        stopAutoSend(id)
        await automatic.delete(id)
        followStarts.delete(id)
      } else {
        await automatic.put(id, true)
        followStarts.set(id, Date.now())
      }
      return 204
    } catch (error) {
      ctx.logger?.warn?.('[dsh-next-suggestion] 会话跟进设置保存失败：' + String(error))
      return 503
    } finally {
      saving.delete(id)
    }
  }

  const webServer = typeof ctx.get === 'function' ? (ctx.get('webServer') ?? ctx.webServer) : ctx.webServer
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: SUGGESTION_PATH,
      handler: async (req, res, peer) => {
        const sessionId = sessionParam(req)
        const preference = req.headers?.[SESSION_AUTO_HEADER]
        const hours = req.headers?.[SESSION_HOURS_HEADER]
        if (req.method === 'POST' && (preference !== undefined || hours !== undefined)) {
          const status = await saveSessionPreference(sessionId, preference, hours, peer)
          res.writeHead(status, { 'cache-control': 'no-store' })
          res.end()
          return
        }
        const snapshot = snapshotOf(sessionId)
        if (req.method === 'POST' && req.headers?.[CANCEL_HEADER] === String(snapshot.seq)) {
          if (snapshot.auto) {
            const retry = inflight.get(sessionId)?.retry
            cancelInflight(sessionId, 'user editing')
            if (retry) stopRecovery(sessionId, 'retry-cancelled')
            else record(sessionId, { auto: false })
          }
          res.writeHead(204)
          res.end()
          return
        }
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET, POST')
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        const settings = readSettings(config)
        // 进度只属于当前请求，旧请求即使迟到也不能改写新一轮的阶段或计时。
        const pending = inflight.get(sessionId)
        const retry = pending?.retry
        const agent = ctx.get?.('agents')?.get(sessionId)
        // 插件可能在一轮中途加载，错过 turn/start。只补全读接口的显示，不调度任务或改写快照。
        const running = snapshot.status === 'idle' && !snapshot.reason && !pending &&
          agent?.status === 'running' && agent.session && !isChild(agent.session)
        const status = running ? 'thinking' : snapshot.status
        const thinking = status === 'thinking'
        const createdAt = sessionCreatedAt(sessionId, agent)
        const { autoSendSince, now, deadline, allowed, sessionAutoSend, sessionFollowHours } = followWindow(settings, createdAt, sessionId)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify({
          seq: snapshot.seq,
          status,
          stage: thinking ? pending?.stage ?? 'main' : undefined,
          followupStartedAt: thinking ? pending?.followupStartedAt : undefined,
          modelAttempt: thinking && pending?.modelAttempt > 1 ? pending.modelAttempt : undefined,
          lastDecision: snapshot.lastDecision,
          text: snapshot.text,
          updatedAt: snapshot.updatedAt,
          createdAt,
          autoSendSince,
          deadline,
          enabled: settings.enabled,
          sessionAutoSend,
          sessionFollowHours,
          sessionAutoWritable: isOwner(peer) && !saving.has(sessionId),
          autoFollowHours: settings.autoFollowHours,
          retryAttempt: retry?.attempt,
          retryAt: retry?.at,
          retryLimit: retry?.limit,
          autoSendAllowed: false, // 旧版客户端也不得重复投递
          autoSendPending: allowed && snapshot.auto === true,
          kind: snapshot.kind,
          reason: snapshot.reason,
          counts: snapshot.counts,
          now,
        }))
      },
    }), 'dsh-next-suggestion: suggestion route')
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: SETTINGS_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET')
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        const settings = readSettings(config)
        const id = sessionParam(req)
        const current = id ? followWindow(settings, sessionCreatedAt(id), id) : undefined
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify({
          enabled: settings.enabled,
          autoFollowHours: settings.autoFollowHours,
          modelRetryMinutes: settings.modelRetryMinutes,
          modelRetryCount: settings.modelRetryCount,
          autoSendSince: current?.autoSendSince,
          sessionDeadline: current?.deadline,
          now: current?.now ?? Date.now(),
          autoAnswer: settings.autoAnswer,
          autoAnswerMinutes: settings.autoAnswerMinutes,
          autoAnswerFallback: settings.autoAnswerFallback,
          autoAnswerFallbackMinutes: settings.autoAnswerFallbackMinutes,
        }))
      },
    }), 'dsh-next-suggestion: settings route')
  }
}
