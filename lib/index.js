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
import { AuxiliaryModel } from '@deepseek-ai/dsh-auxiliary-model'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'

import {
  CANCEL_HEADER, INSIGHT_KIND, PLUGIN_NAME, POLL_MS, SUGGESTION_PATH, SETTINGS_PATH, SESSION_PARAM, DEFAULT_AUTO_FOLLOW_HOURS,
  MIN_AUTO_FOLLOW_HOURS, MAX_AUTO_FOLLOW_HOURS, DEFAULT_AUTO_ANSWER_MINUTES, MIN_AUTO_ANSWER_MINUTES, MAX_AUTO_ANSWER_MINUTES,
} from './shared.js'
import { readProgress, decideFollowup, fallback } from './progress.js'

export const name = PLUGIN_NAME
export const inject = ['llm', 'webServer']

/** 设置项配置 schema；volatile 字段可在设置页实时编辑。 */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  progressOnly: z.boolean().default(false).volatile(),
  autoSend: z.boolean().default(false).volatile(),
  autoFollowHours: z.number().min(MIN_AUTO_FOLLOW_HOURS).max(MAX_AUTO_FOLLOW_HOURS).step(1).default(DEFAULT_AUTO_FOLLOW_HOURS).volatile(),
  autoAnswer: z.boolean().default(true).volatile(),
  autoAnswerMinutes: z.number().min(MIN_AUTO_ANSWER_MINUTES).max(MAX_AUTO_ANSWER_MINUTES).step(1).default(DEFAULT_AUTO_ANSWER_MINUTES).volatile(),
  autoAnswerFallback: z.boolean().default(true).volatile(),
  autoAnswerFallbackMinutes: z.number().min(MIN_AUTO_ANSWER_MINUTES).max(MAX_AUTO_ANSWER_MINUTES).step(1).default(DEFAULT_AUTO_ANSWER_MINUTES).volatile(),
  promptAssertions: z.string().default('').volatile(),
})


/** 建议输出令牌上限（含思考与正文）。 */
const MAX_OUTPUT_TOKENS = 4096
/** 回合结束后等待的防抖毫秒数，避免连续多次回复时重复生成。 */
const DEBOUNCE_MS = 500
/** 单次辅助请求的超时毫秒数（5 分钟）。 */
const TIMEOUT_MS = 5 * 60_000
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
  const rawAutoSend = unwrap(config?.autoSend)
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
    autoSend: rawAutoSend === true,
    autoFollowHours: hours,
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

export function apply(ctx, config = {}) {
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
  /** @type {Map<string, { timer: NodeJS.Timeout|undefined, controller: AbortController, autoEligible: boolean }>} */
  const inflight = new Map()
  const histories = new Map()
  const changeEvents = new WeakMap()

  function turnChanges(session) {
    const event = changeEvents.get(session)
    if (!event) return
    const stats = ctx.get?.('workspaceChanges')?.summary(session.id, event.seq)
    if (stats && stats.turn === event.data.turn) {
      return { files: stats.total, added: stats.added, deleted: stats.deleted }
    }
  }

  let lastAutoSend = false
  let autoSendSince = 0

  function syncAutoSendWindow({ autoSend }) {
    if (lastAutoSend === autoSend) return
    lastAutoSend = autoSend
    autoSendSince = autoSend ? Date.now() : 0
    if (autoSend) return
    // 旧轮次可以继续生成可编辑建议，重新开启后也不能补发。
    for (const [id, pending] of inflight) {
      pending.autoEligible = false
      if (snapshotOf(id).auto) {
        cancelInflight(id, 'auto-send disabled')
        record(id, { auto: false })
      }
    }
  }

  // 直接响应宿主提交的配置变化，避免两次轮询之间的关开被漏掉。
  syncAutoSendWindow(readSettings(config))
  ctx.on('loader/volatile-update', () => syncAutoSendWindow(readSettings(config)))

  function snapshotOf(sessionId) {
    return store.get(sessionId) ?? { seq: 0, status: 'idle', text: '', updatedAt: 0, createdAt: 0 }
  }

  function record(sessionId, patch) {
    const prev = snapshotOf(sessionId)
    store.set(sessionId, { ...prev, ...patch, updatedAt: Date.now() })
  }

  function cancelInflight(sessionId, reason) {
    const pending = inflight.get(sessionId)
    if (pending === undefined) return
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.controller.abort(new Error(reason))
    inflight.delete(sessionId)
  }

  function followWindow(settings, createdAt = 0) {
    syncAutoSendWindow(settings)
    const start = Math.max(createdAt, autoSendSince)
    const deadline = settings.autoSend ? start + settings.autoFollowHours * 3600_000 : 0
    const now = Date.now()
    return { autoSendSince, deadline, now, allowed: settings.enabled && settings.autoSend && now < deadline }
  }

  // 客户端只负责撤销。一个会话的一轮只能由宿主投递一次，不依赖前台标签页。
  function offer(session, seq, controller, decision, originalProgress) {
    let { text, kind } = decision
    const { quote, history } = decision
    const id = String(session.id)
    const current = snapshotOf(id)
    if (controller.signal.aborted || current.seq !== seq) return
    const settings = readSettings(config)
    const window = followWindow(settings, current.createdAt)
    const pending = inflight.get(id)
    const auto = Boolean(pending?.autoEligible && window.allowed)
    function nudgeOnly() {
      text = fallback(history.recent)
      kind = 'nudge'
      history.recent[history.recent.length - 1] = text
    }
    if ((auto && decision.manualOnly) || (settings.progressOnly && (quote || kind === INSIGHT_KIND))) nudgeOnly()
    record(id, { status: 'ready', text, kind, counts: originalProgress.counts, auto })
    if (!auto) return
    pending.timer = setTimeout(async () => {
      const { signal } = controller
      try {
        const agents = ctx.get?.('agents')
        const agent = agents?.get(session.id)
        if (!agent || agent.session !== session) throw new Error('当前会话没有可续发的 agent')
        if (agent.whenIdle) await raceAbort(agent.whenIdle(), signal)
        const children = ctx.get?.('subagents')
        if (children?.waitForTreeWork) await raceAbort(children.waitForTreeWork(agent), signal)
        const latest = snapshotOf(id)
        if (signal.aborted || latest.seq !== seq || !latest.auto || ctx.fiber?.isLive === false) return
        const live = readSettings(config)
        if (!followWindow(live, latest.createdAt).allowed || agents.get(session.id) !== agent ||
            agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.some(m => m.source?.kind === 'user')) {
          record(id, { auto: false })
          return
        }
        const progress = readProgress(ctx, session)
        if (progress.native) {
          record(id, { auto: false, status: 'empty', text: '' })
          return
        }
        const outdatedTask = kind === 'focus' && (live.progressOnly || progress.active.length !== 1 || progress.active[0].content.trim() !== quote)
        const outdatedInsight = kind === INSIGHT_KIND && (live.progressOnly || decision.manualOnly ||
          progress.counts !== originalProgress.counts || JSON.stringify(progress.items) !== JSON.stringify(originalProgress.items))
        if (outdatedTask || outdatedInsight || (kind === 'confirm' && progress.open)) nudgeOnly()
        record(id, { status: 'empty', text: '', auto: false })
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: PLUGIN_NAME } }))
        logDebug('followup/sent', { sessionId: id, seq, kind })
      } catch (error) {
        if (signal.aborted || snapshotOf(id).seq !== seq) return
        record(id, { status: 'ready', text, auto: false, kind: 'deliveryError' })
        ctx.logger?.warn?.('[dsh-next-suggestion] 续发失败：' + String(error))
      }
    }, POLL_MS * 3)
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
      if (assembler.finish.kind === 'error') throw new Error('model stream failed')
      return { ok: true, text: textOfBlocks(assembler.blocks()) }
    } catch (error) {
      return { ok: false, error }
    } finally {
      clearTimeout(timer)
      outerSignal.removeEventListener('abort', abortAttempt)
    }
  }

  async function generate(session, sessionId, seq, controller) {
    const startedAt = Date.now()
    const signal = controller.signal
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
      const generationSettings = readSettings(config)
      if (!generationSettings.enabled) {
        if (isCurrent()) record(sessionId, { seq, status: 'idle', text: '' })
        return
      }
      const progress = readProgress(ctx, session)
      if (progress.native) {
        record(sessionId, { status: 'empty', text: '', auto: false, kind: 'native' })
        return
      }
      const callModel = async (systemPrompt, userText) => {
        const requestOptions = {
          system: systemPrompt,
          messages: [createUserMessage({
            content: [{ type: 'text', text: userText }],
            source: { kind: PLUGIN_NAME },
          })],
          sessionId,
          purpose: 'next-suggestion',
        }
        let succeeded = false
        let reply = ''
        let lastError
        let selection
        try {
          selection = await slot.resolve(() => primaryRoute(session), signal)
        } catch (error) {
          if (abortIfCancelled()) return ''
          lastError = error
          ctx.logger?.warn?.(`[dsh-next-suggestion] auxiliary model selection failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (selection) {
          for (let attempt = 1; attempt <= AUX_MAX_RETRIES + 1; attempt++) {
            if (abortIfCancelled()) return ''
            const attemptStartedAt = Date.now()
            const result = await requestSuggestion(selection, requestOptions, signal)
            if (abortIfCancelled()) return ''
            if (result.ok) {
              reply = result.text
              succeeded = true
              logDebug('aux/success', { sessionId, seq, attempt, provider: selection.route?.provider, model: selection.route?.model, elapsedMs: Date.now() - attemptStartedAt })
              break
            }
            lastError = result.error
            ctx.logger?.warn?.(`[dsh-next-suggestion] auxiliary attempt ${attempt}/${AUX_MAX_RETRIES + 1} failed (${Date.now() - attemptStartedAt}ms): ${result.error instanceof Error ? result.error.message : String(result.error)}`)
          }
        }
        if (!succeeded) {
          if (abortIfCancelled()) return ''
          const fallback = primarySelection(session)
          if (fallback) {
            ctx.logger?.warn?.(`[dsh-next-suggestion] switching to primary model ${fallback.route.provider}/${fallback.route.model}`)
            const result = await requestSuggestion(fallback, requestOptions, signal)
            if (abortIfCancelled()) return ''
            if (result.ok) {
              reply = result.text
              succeeded = true
              logDebug('primary-fallback/success', { sessionId, seq, provider: fallback.route.provider, model: fallback.route.model })
            } else {
              lastError = result.error
            }
          }
        }
        if (!succeeded) {
          throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'suggestion model unavailable'))
        }
        return reply
      }

      const decision = await decideFollowup({
        messages: session.deriveMessages(), settings: generationSettings, habits: habitExcerpt, progress, changes: turnChanges(session),
        previous: histories.get(sessionId), signal, callModel,
        warn: error => ctx.logger?.warn?.('[dsh-next-suggestion] 判断不可用，改为催进度：' + String(error)),
      })
      if (abortIfCancelled() || !isCurrent()) return
      const { kind, text, history } = decision
      if (history) histories.set(sessionId, history)
      else histories.delete(sessionId)
      if (text) offer(session, seq, controller, decision, progress)
      else record(sessionId, { status: 'empty', text: '', auto: false, kind, counts: progress.counts })
      logDebug('followup/decision', { sessionId, seq, kind, latencyMs: Date.now() - startedAt })
    } catch (error) {
      if (abortIfCancelled()) return
      ctx.logger?.warn?.(`[dsh-next-suggestion] generate failed: ${error instanceof Error ? error.message : String(error)}`)
      if (isCurrent()) record(sessionId, { seq, status: 'error', text: '' })
    }
  }

  ctx.effect(() => () => {
    for (const id of inflight.keys()) cancelInflight(id, 'plugin disposed')
    histories.clear()
    store.clear()
  }, 'dsh-next-suggestion: release pending work')

  ctx.on('session/event', (session, event) => {
    if (session.header?.origin === 'subagent' || session.header?.delegationDepth > 0) return
    if (event?.type === 'workspace/changes') {
      changeEvents.set(session, event)
      return
    }
    if (event?.type === 'goal/change' || event?.type === 'workspace-root/change') {
      const id = String(session.id)
      changeEvents.delete(session)
      cancelInflight(id, 'session scope changed')
      histories.delete(id)
      store.delete(id)
      return
    }
    if (event?.type === 'turn/start') {
      changeEvents.delete(session)
      const sessionId = String(session.id)
      cancelInflight(sessionId, 'superseded by a new turn')
      const prev = snapshotOf(sessionId)
      record(sessionId, { seq: prev.seq + 1, status: 'thinking', text: '', auto: false, kind: '', counts: '', createdAt: prev.createdAt })
      return
    }
    if (event?.type !== 'turn/end') return

    const header = session.header

    const sessionId = String(session.id)
    cancelInflight(sessionId, 'superseded by a newer turn')
    if (event?.data?.reason?.kind !== 'completed') {
      record(sessionId, { status: 'idle', text: '', auto: false })
      return
    }

    const prev = snapshotOf(sessionId)
    const headerCreatedAt = typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : undefined
    const createdAt = headerCreatedAt ?? (prev.createdAt > 0 ? prev.createdAt : Date.now())
    const seq = prev.seq + 1

    const turnSettings = readSettings(config)
    const { allowed } = followWindow(turnSettings, createdAt)
    if (!turnSettings.enabled) {
      record(sessionId, { seq, status: 'idle', text: '', createdAt })
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(() => {
      void generate(session, sessionId, seq, controller)
    }, DEBOUNCE_MS)
    inflight.set(sessionId, { timer, controller, autoEligible: allowed })
    record(sessionId, { seq, status: 'thinking', text: '', auto: false, kind: '', counts: '', createdAt })
  })

  ctx.on('session/disposed', (session) => {
    const sessionId = String(session.id)
    cancelInflight(sessionId, 'session disposed')
    store.delete(sessionId)
    histories.delete(sessionId)
  })

  function sessionParam(req) {
    return new URL(req.url ?? '', 'http://localhost').searchParams.get(SESSION_PARAM) ?? ''
  }

  const webServer = typeof ctx.get === 'function' ? (ctx.get('webServer') ?? ctx.webServer) : ctx.webServer
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: SUGGESTION_PATH,
      handler: (req, res) => {
        const sessionId = sessionParam(req)
        const snapshot = snapshotOf(sessionId)
        if (req.method === 'POST' && req.headers?.[CANCEL_HEADER] === String(snapshot.seq)) {
          if (snapshot.auto) {
            cancelInflight(sessionId, 'user editing')
            record(sessionId, { auto: false })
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
        const createdAt = snapshot.createdAt
        const { autoSendSince, now, deadline, allowed } = followWindow(settings, createdAt)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify({
          seq: snapshot.seq,
          status: snapshot.status,
          text: snapshot.text,
          updatedAt: snapshot.updatedAt,
          createdAt,
          autoSendSince,
          deadline,
          enabled: settings.enabled,
          autoSend: settings.autoSend,
          autoFollowHours: settings.autoFollowHours,
          autoSendAllowed: false, // 旧版客户端也不得重复投递
          autoSendPending: allowed && snapshot.auto === true,
          kind: snapshot.kind,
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
        const { autoSendSince, deadline, now } = followWindow(settings)
        const id = sessionParam(req)
        let sessionDeadline
        if (id && settings.autoSend) {
          const createdAt = snapshotOf(id).createdAt || ctx.get?.('agents')?.get(id)?.session?.header?.createdAt
          if (Number.isFinite(createdAt) && createdAt > autoSendSince) {
            sessionDeadline = followWindow(settings, createdAt).deadline
          }
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify({
          enabled: settings.enabled,
          autoSend: settings.autoSend,
          autoFollowHours: settings.autoFollowHours,
          autoSendSince,
          deadline,
          sessionDeadline,
          now,
          autoAnswer: settings.autoAnswer,
          autoAnswerMinutes: settings.autoAnswerMinutes,
          autoAnswerFallback: settings.autoAnswerFallback,
          autoAnswerFallbackMinutes: settings.autoAnswerFallbackMinutes,
        }))
      },
    }), 'dsh-next-suggestion: settings route')
  }
}
