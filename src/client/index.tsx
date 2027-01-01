/**
 * dsh-next-suggestion client:
 * - Inline ghost suggestion inside the composer: while the draft is empty, the
 *   suggestion is rendered as dim placeholder-style text directly in the input
 *   box (through the conversation.input.placeholder chain slot); Tab fills the
 *   draft (editable), Esc dismisses. When the draft already holds text, the
 *   suggestion falls back to a bar under the composer.
 * - The host schedules unattended follow-ups. This client can veto a pending send.
 */
import { useEffect, useId, useRef, useState } from 'react'

import {
  PLUGIN_NAME as SETTINGS_NS, SUGGESTION_PATH as ENDPOINT, SETTINGS_PATH as SETTINGS_ENDPOINT, sessionURL,
  CANCEL_HEADER, INSIGHT_KIND, POLL_MS, DEFAULT_AUTO_FOLLOW_HOURS, MIN_AUTO_FOLLOW_HOURS, MAX_AUTO_FOLLOW_HOURS,
  SESSION_AUTO_HEADER, SESSION_INHERIT, SESSION_OFF,
  DEFAULT_AUTO_ANSWER_MINUTES, MIN_AUTO_ANSWER_MINUTES, MAX_AUTO_ANSWER_MINUTES,
} from '../../lib/shared.js'

const AUTO_ANSWER_SCAN_MS = 500
const SETTINGS_REFRESH_MS = 3000
const SESSION_REQUEST_TIMEOUT_MS = 10_000
const SESSION_AUTO_CLASS = 'dns-session-auto'
const MINUTE_MS = 60_000
const COMPOSER_SELECTOR = '[data-composer-card][data-composer-session]'
const AUTO_SEND_LABEL = '建议自动发送'
const FOLLOW_INFO_ID = SETTINGS_NS + '-follow-info'
interface SuggestionSnapshot {
  seq: number
  status: 'idle' | 'thinking' | 'ready' | 'empty' | 'error'
  text: string
  updatedAt: number
  createdAt: number
  deadline: number
  now: number
  enabled: boolean
  autoSend: boolean
  sessionAutoSend: boolean
  sessionAutoWritable: boolean
  autoFollowHours: number
  autoSendPending: boolean
  kind?: string
  counts?: string
}

const EMPTY_SNAPSHOT: SuggestionSnapshot = {
  seq: 0,
  status: 'idle',
  text: '',
  updatedAt: 0,
  createdAt: 0,
  deadline: 0,
  now: 0,
  enabled: true,
  autoSend: false,
  sessionAutoSend: false,
  sessionAutoWritable: false,
  autoFollowHours: DEFAULT_AUTO_FOLLOW_HOURS,
  autoSendPending: false,
}

interface SettingsValue {
  enabled?: boolean
  progressOnly?: boolean
  autoSend?: boolean
  autoFollowHours?: number
  autoAnswer?: boolean
  autoAnswerMinutes?: number
  autoAnswerFallback?: boolean
  autoAnswerFallbackMinutes?: number
  promptAssertions?: string
}

interface SettingsSnapshot {
  status?: string
  value?: SettingsValue
  writable?: boolean
}

interface InputActionsLike {
  setDraft(text: string): void
}

interface InputSnapshotLike {
  draft?: string
  attachmentIds?: readonly unknown[]
}

/** Business face of the ghost registration controller built in apply(). */
interface GhostController {
  set(sessionId: string, text: string | null): void
}

interface SessionProps {
  sessionId: string
  feeds: ReturnType<typeof createSessionFeeds>
}

interface SuggestionBarProps extends SessionProps {
  inputActions?: InputActionsLike
  useInput?: <T>(selector: (state: InputSnapshotLike | undefined) => T) => T
  ghost?: GhostController
}

const KIND_LABELS: Record<string, string> = {
  [INSIGHT_KIND]: '值得核实',
  focus: '已核对原话', nudge: '跟进进度', independent: '推进独立事项', confirm: '完成确认',
  review: '核对项目目标', deliveryError: '续发失败', blocked: '其余工作需要人工处理',
}

/** Chain component for conversation.input.placeholder: the dim in-box suggestion. */
function GhostPlaceholder({ matched }: { matched?: { text?: string } }) {
  const text = matched?.text ?? ''
  if (text === '') return null
  return <span className="dns-ghost" data-next-suggestion-ghost="">{text}</span>
}

type FeedState = { id: string; snapshot: SuggestionSnapshot; saving?: boolean; error?: string }
type FeedListener = (state: FeedState) => void

// 输入框开关和下方建议共用一次轮询。保存期间作废旧 GET，避免旧响应覆盖刚保存的选择。
function createSessionFeeds() {
  const sessions = new Map<string, ReturnType<typeof open>>()
  function open(id: string) {
    const url = sessionURL(ENDPOINT, id)
    const listeners = new Set<FeedListener>()
    let state: FeedState = { id, snapshot: EMPTY_SNAPSHOT }
    let timer: ReturnType<typeof setTimeout> | undefined
    let revision = 0
    function publish(update: Partial<FeedState>) {
      state = { ...state, ...update }
      for (const notify of listeners) notify(state)
    }
    function release() {
      if (listeners.size || state.saving) return
      revision++
      clearTimeout(timer)
      sessions.delete(id)
    }
    async function refresh() {
      const ticket = ++revision
      try {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS) })
        if (!response.ok) throw new Error('read failed')
        const snapshot = await response.json() as SuggestionSnapshot
        if (ticket === revision) publish({ snapshot })
      } catch {
        if (ticket === revision) publish({ snapshot: { ...state.snapshot, sessionAutoWritable: false } })
      } finally {
        if (ticket === revision && listeners.size) timer = setTimeout(refresh, POLL_MS)
      }
    }
    async function setAutoSend(checked: boolean) {
      if (state.saving || !state.snapshot.sessionAutoWritable) return
      revision++
      clearTimeout(timer)
      publish({ saving: true, error: undefined })
      try {
        const response = await fetch(url, {
          method: 'POST', keepalive: true, signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
          headers: { [SESSION_AUTO_HEADER]: checked ? SESSION_INHERIT : SESSION_OFF },
        })
        if (!response.ok) throw new Error('write failed')
        publish({ snapshot: { ...state.snapshot, sessionAutoSend: checked, autoSendPending: false } })
      } catch {
        publish({ error: '未能确认保存，请重试' })
      } finally {
        publish({ saving: false })
        if (listeners.size) void refresh()
        else release()
      }
    }
    function subscribe(listener: FeedListener) {
      listeners.add(listener)
      listener(state)
      if (listeners.size === 1 && !state.saving) void refresh()
      return () => {
        listeners.delete(listener)
        release()
      }
    }
    return { subscribe, setAutoSend }
  }
  return {
    subscribe(id: string, listener: FeedListener) {
      const feed = sessions.get(id) ?? open(id)
      sessions.set(id, feed)
      return feed.subscribe(listener)
    },
    setAutoSend(id: string, checked: boolean) {
      return sessions.get(id)?.setAutoSend(checked)
    },
  }
}

function useSessionFeed({ feeds, sessionId }: SessionProps): FeedState {
  const [state, setState] = useState<FeedState>()
  useEffect(() => feeds.subscribe(sessionId, setState), [feeds, sessionId])
  return state?.id === sessionId ? state : { id: sessionId, snapshot: EMPTY_SNAPSHOT }
}

function SessionAutoSend(props: SessionProps) {
  const { snapshot, saving, error } = useSessionFeed(props)
  const globalOn = snapshot.enabled && snapshot.autoSend
  const expired = snapshot.deadline > 0 && snapshot.now >= snapshot.deadline
  const title = !globalOn ? '请先在后续建议设置中启用自动发送'
    : !snapshot.sessionAutoWritable ? '当前无法更改此会话的设置'
    : snapshot.sessionAutoSend ? '取消勾选后，仅此会话停止自动发送'
    : '重新勾选后，此会话跟随插件设置，不补发旧建议'
  return (
    <label className={SESSION_AUTO_CLASS} title={title}>
      <input
        type="checkbox"
        checked={globalOn && snapshot.sessionAutoSend === true}
        disabled={!globalOn || !snapshot.sessionAutoWritable || saving}
        aria-label="此会话自动发送"
        aria-busy={saving}
        onChange={event => { void props.feeds.setAutoSend(props.sessionId, event.target.checked) }}
      />
      自动发送{expired && snapshot.sessionAutoSend && '（已到期）'}
      {error && <span role="alert">{error}</span>}
    </label>
  )
}

function SuggestionBar({ sessionId, feeds, inputActions, useInput, ghost }: SuggestionBarProps) {
  const { snapshot } = useSessionFeed({ feeds, sessionId })
  const [dismissedSeq, setDismissedSeq] = useState(-1)
  const [cancelError, setCancelError] = useState(false)

  // The slot runtime passes useInput as a hook selecting from the composer input state.
  const readDraft = useInput ?? (<T,>(selector: (state: InputSnapshotLike | undefined) => T) => selector(undefined))
  const draft = readDraft((state) => state?.draft ?? '')
  const hasAttachments = readDraft((state) => (state?.attachmentIds?.length ?? 0) > 0)

  const editing = draft.trim() !== '' || hasAttachments
  const currentSession = useRef(sessionId)
  const cancelled = useRef(-1)
  const [owner, setOwner] = useState(sessionId)

  useEffect(() => {
    currentSession.current = sessionId
    setOwner(sessionId)
    setDismissedSeq(-1)
    setCancelError(false)
    cancelled.current = -1
  }, [sessionId])

  const enabled = owner === sessionId && snapshot.enabled
  const ready = snapshot.status === 'ready' && snapshot.text.trim() !== ''
  const visible = ready && enabled && dismissedSeq !== snapshot.seq
  const pending = visible && snapshot.autoSendPending
  const inlineEligible = visible && !editing
  const showBar = visible && editing
  const label = [KIND_LABELS[snapshot.kind ?? ''], snapshot.counts].filter(Boolean).join(' · ') || '后续建议'

  function cancelSend() {
    const seq = snapshot.seq
    if (!pending || cancelled.current === seq) return
    cancelled.current = seq
    void fetch(sessionURL(ENDPOINT, sessionId), {
      method: 'POST', headers: { [CANCEL_HEADER]: String(seq) }, keepalive: true,
    }).then(res => {
      if (!res.ok) throw new Error('cancel failed')
      if (currentSession.current === sessionId) setCancelError(false)
    }).catch(() => {
      if (currentSession.current !== sessionId || cancelled.current !== seq) return
      cancelled.current = -1
      setCancelError(true)
    })
  }

  useEffect(() => {
    if (editing) cancelSend()
  }, [editing, pending, snapshot])

  // Publish the in-box ghost through the placeholder chain while eligible.
  useEffect(() => {
    if (ghost === undefined) return
    ghost.set(sessionId, inlineEligible ? snapshot.text : null)
  }, [ghost, sessionId, inlineEligible, snapshot.text])

  // Clear this session's ghost when the composer unmounts or switches session.
  useEffect(() => {
    if (ghost === undefined) return
    return () => { ghost.set(sessionId, null) }
  }, [ghost, sessionId])

  // Tab fills the draft from the inline ghost; Esc dismisses it. Only while this session's composer card holds focus.
  useEffect(() => {
    if (!inlineEligible || inputActions === undefined) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
      const active = document.activeElement
      if (active?.closest('.' + SESSION_AUTO_CLASS)) return
      const card = active instanceof Element ? active.closest(COMPOSER_SELECTOR) : null
      if (!(card instanceof HTMLElement) || card.dataset.composerSession !== sessionId) return
      if (event.key === 'Tab' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        cancelSend()
        try {
          inputActions.setDraft(snapshot.text)
        } catch {
          return
        }
        setDismissedSeq(snapshot.seq)
      } else if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        cancelSend()
        setDismissedSeq(snapshot.seq)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [inlineEligible, inputActions, sessionId, snapshot.text, snapshot.seq, pending])

  if (!enabled) return null
  if (cancelError && snapshot.autoSendPending) return <div className="dns-bar" role="alert">未能撤销自动发送，请检查连接。</div>
  if (snapshot.kind === 'blocked') return <div className="dns-hint" role="status">{label}</div>
  if (inlineEligible) {
    return (
      <div className="dns-hint" data-next-suggestion={sessionId}>
        <span className="dns-hint-text">{label} · {pending ? '即将自动发送，Esc 取消' : 'Tab 采纳，Esc 忽略'}</span>
      </div>
    )
  }

  if (!showBar) return null

  function accept() {
    cancelSend()
    const text = snapshot.text
    try {
      inputActions?.setDraft(text)
    } catch {
      // The composer may be unavailable right now; copy as a fallback so the user can paste.
      void navigator.clipboard?.writeText(text).catch(() => undefined)
    }
    setDismissedSeq(snapshot.seq)
  }

  function skip() {
    cancelSend()
    setDismissedSeq(snapshot.seq)
  }

  return (
    <div className="dns-bar" data-next-suggestion={sessionId}>
      <span className="dns-bar-label" title={label}>{KIND_LABELS[snapshot.kind ?? ''] ?? '后续建议'}</span>
      <span className="dns-bar-text">{snapshot.text}</span>
      <button type="button" className="dns-bar-accept" onClick={accept}>采纳填入</button>
      <button type="button" className="dns-bar-skip" onClick={skip}>跳过</button>
    </div>
  )
}

function SettingsRow({ title, description, checked, disabled, onChange, switchHint }: {
  title: string
  description: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
  switchHint?: string
}) {
  const hintId = useId()
  const control = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={title}
      aria-describedby={switchHint ? hintId : undefined}
      disabled={disabled}
      className={`dns-switch${checked ? ' dns-switch-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="dns-switch-thumb" />
    </button>
  )
  return (
    <div className="dns-set-row">
      <div className="dns-set-copy">
        <div className="dns-set-title">{title}</div>
        <div className="dns-set-desc">{description}</div>
      </div>
      {switchHint ? (
        <div className="dns-switch-info">
          <span aria-hidden="true">{checked ? '开' : '关'}</span>
          {control}
          <span id={hintId} className="dns-set-desc">{switchHint}</span>
        </div>
      ) : control}
    </div>
  )
}

interface FollowTiming {
  autoSendSince: number
  deadline: number
  sessionDeadline?: number
  now: number
}

type ClockListener = (timing: FollowTiming | null) => void
type SubscribeClock = (listener: ClockListener) => () => void
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false })

function remainingTime(ms: number) {
  if (ms <= 0) return '已到期'
  if (ms < MINUTE_MS) return '还剩不到 1 分钟'
  const minutes = Math.ceil(ms / MINUTE_MS)
  if (minutes < 60) return `还剩 ${minutes} 分钟`
  return `还剩 ${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, '0')} 分钟`
}

function FollowClock({ subscribe }: { subscribe: SubscribeClock }) {
  const [clock, setClock] = useState<FollowTiming | null>()
  useEffect(() => subscribe(setClock), [subscribe])

  if (clock === undefined) return <div className="dns-set-desc">正在读取跟进时限…</div>
  if (!clock) return <div className="dns-set-desc">暂时无法读取跟进时限，正在重试。</div>
  const { autoSendSince, deadline, sessionDeadline, now } = clock
  const line = (label: string, end: number, start?: number) => (
    <div className="dns-clock">
      <span>{label} · <strong role="timer">{remainingTime(end - now)}</strong></span>
      <span>{start !== undefined && <>{localTime.format(start)} 开始 · </>}{localTime.format(end)} 到期</span>
    </div>
  )
  return <>
    {sessionDeadline !== undefined && line('当前会话', sessionDeadline)}
    {line('开启时已有的会话', deadline, autoSendSince)}
  </>
}

interface SettingsSectionProps {
  useSettings: <T>(selector: (snapshot: SettingsSnapshot | undefined) => T) => T
  save: (field: string, value: unknown) => Promise<boolean>
  subscribeClock: SubscribeClock
}

function SettingsSection({ useSettings, save, subscribeClock }: SettingsSectionProps) {
  const ready = useSettings((s) => s?.status === 'ready')
  const writable = useSettings((s) => s?.writable !== false)
  const enabled = useSettings((s) => s?.value?.enabled !== false)
  const progressOnly = useSettings((s) => s?.value?.progressOnly === true)
  const autoSend = useSettings((s) => s?.value?.autoSend === true)
  const hours = useSettings((s) => {
    const value = Number(s?.value?.autoFollowHours)
    return Number.isFinite(value) && value >= MIN_AUTO_FOLLOW_HOURS && value <= MAX_AUTO_FOLLOW_HOURS
      ? Math.round(value)
      : DEFAULT_AUTO_FOLLOW_HOURS
  })
  const autoAnswer = useSettings((s) => s?.value?.autoAnswer !== false)
  const answerMinutes = useSettings((s) => {
    const value = Number(s?.value?.autoAnswerMinutes)
    return Number.isFinite(value) && value >= MIN_AUTO_ANSWER_MINUTES && value <= MAX_AUTO_ANSWER_MINUTES
      ? Math.round(value)
      : DEFAULT_AUTO_ANSWER_MINUTES
  })
  const autoAnswerFallback = useSettings((s) => s?.value?.autoAnswerFallback !== false)
  const fallbackMinutes = useSettings((s) => {
    const value = Number(s?.value?.autoAnswerFallbackMinutes)
    return Number.isFinite(value) && value >= MIN_AUTO_ANSWER_MINUTES && value <= MAX_AUTO_ANSWER_MINUTES
      ? Math.round(value)
      : DEFAULT_AUTO_ANSWER_MINUTES
  })
  const [busyField, setBusyField] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const promptAssertions = useSettings((s) => typeof s?.value?.promptAssertions === 'string' ? s.value.promptAssertions : '')
  const [hoursText, setHoursText] = useState(String(hours))
  const [answerMinutesText, setAnswerMinutesText] = useState(String(answerMinutes))
  const [fallbackMinutesText, setFallbackMinutesText] = useState(String(fallbackMinutes))
  const [assertionsText, setAssertionsText] = useState(promptAssertions)

  useEffect(() => {
    setHoursText(String(hours))
  }, [hours])

  useEffect(() => {
    setAnswerMinutesText(String(answerMinutes))
  }, [answerMinutes])

  useEffect(() => {
    setFallbackMinutesText(String(fallbackMinutes))
  }, [fallbackMinutes])

  useEffect(() => {
    setAssertionsText(promptAssertions)
  }, [promptAssertions])

  const disabled = !ready || !writable || busyField !== null

  async function commit(field: string, value: unknown, okText: string): Promise<boolean> {
    setBusyField(field)
    setNotice('')
    let ok = false
    try {
      ok = await save(field, value)
    } catch {
      ok = false
    }
    setBusyField(null)
    setNotice(ok ? okText : '保存失败，请重试')
    return ok
  }

  function commitAssertions() {
    if (assertionsText === promptAssertions) return
    void commit('promptAssertions', assertionsText, '已保存')
  }

  function commitAnswerMinutes() {
    const parsed = Number(answerMinutesText)
    if (!Number.isFinite(parsed) || parsed < MIN_AUTO_ANSWER_MINUTES || parsed > MAX_AUTO_ANSWER_MINUTES) {
      setNotice(`请输入 ${MIN_AUTO_ANSWER_MINUTES}–${MAX_AUTO_ANSWER_MINUTES} 之间的整数分钟`)
      setAnswerMinutesText(String(answerMinutes))
      return
    }
    const next = Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(parsed)))
    if (next === answerMinutes) return
    void commit('autoAnswerMinutes', next, '已保存')
  }

  function commitFallbackMinutes() {
    const parsed = Number(fallbackMinutesText)
    if (!Number.isFinite(parsed) || parsed < MIN_AUTO_ANSWER_MINUTES || parsed > MAX_AUTO_ANSWER_MINUTES) {
      setNotice(`请输入 ${MIN_AUTO_ANSWER_MINUTES}–${MAX_AUTO_ANSWER_MINUTES} 之间的整数分钟`)
      setFallbackMinutesText(String(fallbackMinutes))
      return
    }
    const next = Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(parsed)))
    if (next === fallbackMinutes) return
    void commit('autoAnswerFallbackMinutes', next, '已保存')
  }

  function commitHours() {
    const parsed = Number(hoursText)
    if (!Number.isFinite(parsed) || parsed < MIN_AUTO_FOLLOW_HOURS || parsed > MAX_AUTO_FOLLOW_HOURS) {
      setNotice(`请输入 ${MIN_AUTO_FOLLOW_HOURS}–${MAX_AUTO_FOLLOW_HOURS} 之间的整数小时`)
      setHoursText(String(hours))
      return
    }
    const next = Math.min(MAX_AUTO_FOLLOW_HOURS, Math.max(MIN_AUTO_FOLLOW_HOURS, Math.round(parsed)))
    if (next === hours) return
    void commit('autoFollowHours', next, '已保存')
  }

  return (
    <div className="dns-set">
      <SettingsRow
        title="启用后续建议"
        description="助手每轮回复结束后，预测一条用户可能接着发出的消息：输入框为空时以灰色文字直接显示在输入框内，按 Tab 采纳、Esc 忽略；输入框已有文字时显示在输入框下方，可点击采纳或跳过。"
        checked={enabled}
        disabled={disabled}
        onChange={(next) => { void commit('enabled', next, '已保存') }}
      />
      <SettingsRow
        title="只催进度"
        description="开启后只催进度。关闭时，模型会对照你的真实用法和本轮结果，主动提醒可能遗漏的问题。需要你判断的追问只在手动模式下提示。"
        checked={progressOnly}
        disabled={disabled}
        onChange={(next) => { void commit('progressOnly', next, '已保存') }}
      />
      <SettingsRow
        title={AUTO_SEND_LABEL}
        switchHint={autoSend ? '关掉再打开后重置计时' : '打开后重置计时'}
        description="开启后宿主可在后台自动续发。可在发送框旁取消勾选「自动发送」，只关闭当前会话。不会改写草稿或发送附件。页面检测到正在编辑时会尝试取消本次续发。"
        checked={autoSend}
        disabled={disabled}
        onChange={(next) => { void commit('autoSend', next, '已保存') }}
      />
      <div className="dns-set-row">
        <div className="dns-set-copy">
          <div className="dns-set-title">自主跟进时长上限 <span className="dns-set-unit">（{MIN_AUTO_FOLLOW_HOURS}–{MAX_AUTO_FOLLOW_HOURS} 小时，默认 {DEFAULT_AUTO_FOLLOW_HOURS} 小时）</span></div>
          <div id={FOLLOW_INFO_ID}>
            {ready && (autoSend ? <>
              <FollowClock key={hours} subscribe={subscribeClock} />
              {!enabled && <div className="dns-set-desc">总开关已关闭，计时继续，暂停发送。</div>}
            </> : <div className="dns-set-desc">自动发送已关闭，开启后从 {hours} 小时开始计时。</div>)}
            <div className="dns-set-desc">新会话从创建时起算，到期后只显示建议，不自动续期。修改时长不重置起点，宿主重启会重新计时。</div>
          </div>
        </div>
        <div className="dns-set-number">
          <input
            className="dns-number"
            type="number"
            min={MIN_AUTO_FOLLOW_HOURS}
            max={MAX_AUTO_FOLLOW_HOURS}
            step={1}
            value={hoursText}
            disabled={disabled}
            aria-label="自主跟进时长上限（小时）"
            aria-describedby={FOLLOW_INFO_ID}
            onChange={(event) => setHoursText(event.target.value)}
            onBlur={commitHours}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <span className="dns-set-unit">小时</span>
        </div>
      </div>
      <SettingsRow
        title="有推荐时自动选择推荐项"
        description="选择框带有“推荐”标记的选项时，若超过下方等待时间仍无人操作，自动选择推荐项并提交。关闭后带推荐的选择框不会自动选择，会一直等待人工处理。用户点击或开始输入后，本次选择框不再自动操作。"
        checked={autoAnswer}
        disabled={disabled}
        onChange={(next) => { void commit('autoAnswer', next, '已保存') }}
      />
      <div className="dns-set-row">
        <div className="dns-set-copy">
          <div className="dns-set-title">有推荐时等待时间</div>
          <div className="dns-set-desc">选择框带有“推荐”标记的选项时，等待多久仍无人操作就自动选择推荐项并提交。默认 {DEFAULT_AUTO_ANSWER_MINUTES} 分钟，可设 {MIN_AUTO_ANSWER_MINUTES}–{MAX_AUTO_ANSWER_MINUTES} 分钟。</div>
        </div>
        <div className="dns-set-number">
          <input
            className="dns-number"
            type="number"
            min={MIN_AUTO_ANSWER_MINUTES}
            max={MAX_AUTO_ANSWER_MINUTES}
            step={1}
            value={answerMinutesText}
            disabled={disabled || !autoAnswer}
            aria-label="有推荐时等待时间（分钟）"
            onChange={(event) => setAnswerMinutesText(event.target.value)}
            onBlur={commitAnswerMinutes}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <span className="dns-set-unit">分钟</span>
        </div>
      </div>
      <SettingsRow
        title="无推荐时自动选择第一项"
        description="选择框没有“推荐”标记的选项时，是否在超过下方等待时间后自动选择第一项并提交。关闭后无推荐的选择框不会自动选择，会一直等待人工处理。"
        checked={autoAnswerFallback}
        disabled={disabled}
        onChange={(next) => { void commit('autoAnswerFallback', next, '已保存') }}
      />
      <div className="dns-set-row">
        <div className="dns-set-copy">
          <div className="dns-set-title">无推荐时等待时间</div>
          <div className="dns-set-desc">选择框没有“推荐”标记的选项时，等待多久仍无人操作就自动选择第一项并提交。默认 {DEFAULT_AUTO_ANSWER_MINUTES} 分钟，可设 {MIN_AUTO_ANSWER_MINUTES}–{MAX_AUTO_ANSWER_MINUTES} 分钟。</div>
        </div>
        <div className="dns-set-number">
          <input
            className="dns-number"
            type="number"
            min={MIN_AUTO_ANSWER_MINUTES}
            max={MAX_AUTO_ANSWER_MINUTES}
            step={1}
            value={fallbackMinutesText}
            disabled={disabled || !autoAnswerFallback}
            aria-label="无推荐时等待时间（分钟）"
            onChange={(event) => setFallbackMinutesText(event.target.value)}
            onBlur={commitFallbackMinutes}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <span className="dns-set-unit">分钟</span>
        </div>
      </div>
      <div className="dns-set-row dns-set-row-column">
        <div className="dns-set-copy">
          <div className="dns-set-title">提示词断言</div>
          <div className="dns-set-desc">每行一条，保存后下一轮优先参考。引用原话、任务状态和发送条件仍需核对。</div>
        </div>
        <textarea
          className="dns-textarea"
          rows={4}
          value={assertionsText}
          disabled={disabled}
          aria-label="提示词断言"
          placeholder="一行一条，例如：只输出一句简短催促，不复述任何具体内容"
          onChange={(event) => setAssertionsText(event.target.value)}
          onBlur={commitAssertions}
        />
      </div>
      {notice !== '' ? <div className="dns-set-notice">{notice}</div> : null}
    </div>
  )
}

/** Cordis services required by the client half. */
export const inject = ['slots', 'configForms']

/**
 * @param {any} ctx
 */
export function apply(ctx: any): void {
  const form = ctx.configForms.get(SETTINGS_NS) as {
    set(field: string, value: unknown): Promise<boolean>
  }
  const save = async (field: string, value: unknown): Promise<boolean> => {
    try {
      return (await form.set(field, value)) === true
    } catch {
      return false
    }
  }

  const styleId = SETTINGS_NS + '/client'
  const styles = `
.dns-bar{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;margin-top:6px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb);border-radius:8px;background:var(--dsw-alias-bg-layer-3, #f7f7f8);font-size:13px;line-height:1.5}
.dns-bar-label{flex:none;color:var(--dsw-alias-brand-primary, #2563eb);font-weight:600}
.dns-bar-text{flex:1;min-width:0;color:var(--dsw-alias-label-primary, #1f2328);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dns-bar-accept{flex:none;appearance:none;height:26px;padding:0 10px;border:0;border-radius:6px;background:var(--dsw-alias-brand-primary, #2563eb);color:#fff;font:inherit;font-size:12px;cursor:pointer}
.dns-bar-skip{flex:none;appearance:none;height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary, #57606a);font:inherit;font-size:12px;cursor:pointer}
.dns-hint{display:flex;justify-content:flex-end;padding:0 6px 2px;pointer-events:none;user-select:none}
.dns-hint-text{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-caption, #8b929a)}
.dns-ghost{font:inherit;color:inherit}
.${SESSION_AUTO_CLASS}{display:inline-flex;align-items:center;gap:5px;min-height:24px;font-size:12px;white-space:nowrap;color:var(--dsw-alias-label-secondary, #57606a);cursor:pointer}
.${SESSION_AUTO_CLASS} input{appearance:auto;width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary, #2563eb);cursor:inherit}
.${SESSION_AUTO_CLASS}:has(:disabled){cursor:default;opacity:.65}
.${SESSION_AUTO_CLASS} [role=alert]{color:var(--dsw-alias-label-danger, #ba2525);white-space:normal}
.dns-set{display:flex;flex-direction:column;gap:16px;padding:4px 2px}
.dns-set-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l2, #e5e7eb)}
.dns-set-copy{flex:1;min-width:0}
.dns-set-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-set-desc{margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-clock{display:flex;flex-wrap:wrap;gap:2px 12px;align-items:baseline;margin:6px 0;font-size:12px;line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-clock strong{font-size:13px;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-set-number{flex:none;display:flex;align-items:center;gap:6px}
.dns-number{width:84px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2, #d1d5db);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary, #1f2328);font:inherit;font-size:13px;text-align:right}
.dns-number:disabled{opacity:.5}
.dns-set-unit{font-size:12px;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-notice{font-size:12px;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-row-column{flex-direction:column;align-items:stretch;gap:10px}
.dns-textarea{width:100%;box-sizing:border-box;min-height:92px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2, #d1d5db);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary, #1f2328);font:inherit;font-size:13px;line-height:1.6;resize:vertical}
.dns-textarea:disabled{opacity:.5}
.dns-switch-info{display:grid;grid-template-columns:1fr auto;align-items:center;column-gap:8px;text-align:right;font-size:13px;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-switch-info .dns-set-desc{grid-column:1/-1}
.dns-switch{flex:none;appearance:none;width:40px;height:22px;border:0;border-radius:11px;background:var(--dsw-alias-border-l2, #d1d5db);position:relative;cursor:pointer;transition:background .15s}
.dns-switch:disabled{opacity:.5;cursor:default}
.dns-switch-on{background:var(--dsw-alias-brand-primary, #2563eb)}
.dns-switch-thumb{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s}
.dns-switch-on .dns-switch-thumb{transform:translateX(18px)}
`

  ctx.effect(() => {
    if (document.querySelector(`style[data-plugin-css="${styleId}"]`) !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.plugin = SETTINGS_NS
    tag.dataset.pluginCss = styleId
    tag.textContent = styles
    document.head.appendChild(tag)
    return () => tag.remove()
  }, 'dsh-next-suggestion: styles')

  // Auto-answer for user-question cards: after the configured delay with no user action,
  // click the recommended option (or the first one when none is recommended) and submit.
  const autoAnswerSettings = {
    enabled: true,
    autoAnswer: true,
    autoAnswerMinutes: DEFAULT_AUTO_ANSWER_MINUTES,
    autoAnswerFallback: true,
    autoAnswerFallbackMinutes: DEFAULT_AUTO_ANSWER_MINUTES,
  }
  interface QuestionFrameState { signature: string; startedAt: number; cancelled: boolean; submitted: boolean }
  const questionFrameStates = new WeakMap<Element, QuestionFrameState>()

  function questionSignature(frame: Element, options: readonly HTMLButtonElement[]): string {
    const title = frame.querySelector('h2')?.textContent?.trim() ?? ''
    const labels = options.map((button) => `${button.getAttribute('aria-label') ?? ''}:${button.textContent?.trim() ?? ''}`).join('|')
    return `${title}::${labels}`
  }

  function visibleOptionButtons(frame: Element): HTMLButtonElement[] {
    return Array.from(frame.querySelectorAll<HTMLButtonElement>('button[role="radio"], button[role="checkbox"]'))
      .filter((button) => !button.disabled && button.getClientRects().length > 0)
  }

  function isRecommendedOption(button: HTMLButtonElement): boolean {
    const spans = Array.from(button.querySelectorAll('span'))
    return spans.some((span) => /^[（(]?\s*(推荐|recommended)\s*[）)]?$/i.test((span.textContent ?? '').trim()))
  }

  function findSubmitButton(frame: Element): HTMLButtonElement | undefined {
    const buttons = Array.from(frame.querySelectorAll<HTMLButtonElement>('button'))
      .filter((button) => !button.disabled && button.getClientRects().length > 0)
    return buttons.find((button) => /^(提交|下一步|submit|next)$/i.test((button.textContent ?? '').trim()))
  }

  function rememberUserInteraction(event: Event): void {
    const target = event.target
    if (!(target instanceof Element)) return
    const frame = target.closest('[data-question-key]')
    if (frame === null) return
    const options = visibleOptionButtons(frame)
    const signature = questionSignature(frame, options)
    const current = questionFrameStates.get(frame)
    if (current !== undefined && current.signature === signature) {
      current.cancelled = true
    } else {
      questionFrameStates.set(frame, { signature, startedAt: 0, cancelled: true, submitted: false })
    }
  }

  ctx.effect(() => {
    const events: Array<keyof DocumentEventMap> = ['pointerdown', 'keydown', 'input', 'change']
    for (const name of events) document.addEventListener(name, rememberUserInteraction, true)
    return () => {
      for (const name of events) document.removeEventListener(name, rememberUserInteraction, true)
    }
  }, 'dsh-next-suggestion: question user activity')

  const clockListeners = new Set<ClockListener>()
  const subscribeClock: SubscribeClock = listener => {
    clockListeners.add(listener)
    void refreshSettings()
    return () => clockListeners.delete(listener)
  }

  let requestId = 0
  async function refreshSettings(): Promise<void> {
    const id = ++requestId
    let timing: FollowTiming | null = null
    try {
      // 设置面板本身不指定会话。只有唯一输入框存在时才另外显示该会话的期限。
      const cards = clockListeners.size ? document.querySelectorAll<HTMLElement>(COMPOSER_SELECTOR) : []
      const sessionId = cards.length === 1 ? cards[0].dataset.composerSession : undefined
      const res = await fetch(sessionURL(SETTINGS_ENDPOINT, sessionId), {
        cache: 'no-store', signal: AbortSignal.timeout(SETTINGS_REFRESH_MS),
      })
      if (!res.ok) return
      const data = (await res.json()) as SettingsValue & FollowTiming
      if (id !== requestId) return
      const { autoSendSince, deadline, sessionDeadline, now } = data
      if (data.autoSend && [autoSendSince, deadline, now].every(Number.isFinite) && deadline > autoSendSince) {
        timing = { autoSendSince, deadline, now }
        if (sessionId && sessionDeadline !== undefined && Number.isFinite(sessionDeadline) && sessionDeadline > deadline) {
          timing.sessionDeadline = sessionDeadline
        }
      }
      const minutes = Number(data.autoAnswerMinutes)
      const fallbackMinutesValue = Number(data.autoAnswerFallbackMinutes)
      autoAnswerSettings.enabled = data.enabled !== false
      autoAnswerSettings.autoAnswer = data.autoAnswer !== false
      autoAnswerSettings.autoAnswerMinutes = Number.isFinite(minutes)
        ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(minutes)))
        : DEFAULT_AUTO_ANSWER_MINUTES
      autoAnswerSettings.autoAnswerFallback = data.autoAnswerFallback !== false
      autoAnswerSettings.autoAnswerFallbackMinutes = Number.isFinite(fallbackMinutesValue)
        ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(fallbackMinutesValue)))
        : DEFAULT_AUTO_ANSWER_MINUTES
    } catch {
      // 保留选择框配置。计时数据不可用时明确显示重试状态。
    } finally {
      if (id === requestId) for (const listener of clockListeners) listener(timing)
    }
  }

  function scanQuestionFrames(): void {
    const frames = Array.from(document.querySelectorAll('[data-question-key]'))
    for (const frame of frames) {
      if (!(frame instanceof HTMLElement)) continue
      const options = visibleOptionButtons(frame)
      if (options.length === 0) continue
      const signature = questionSignature(frame, options)
      let state = questionFrameStates.get(frame)
      if (state === undefined || state.signature !== signature) {
        state = { signature, startedAt: 0, cancelled: false, submitted: false }
        questionFrameStates.set(frame, state)
      }
      const recommendedNow = options.filter(isRecommendedOption)
      const hasRecommendedNow = recommendedNow.length > 0
      const autoAllowed = hasRecommendedNow
        ? autoAnswerSettings.autoAnswer
        : autoAnswerSettings.autoAnswerFallback
      if (!autoAnswerSettings.enabled || !autoAllowed) {
        state.startedAt = 0
        continue
      }
      if (state.cancelled || state.submitted) continue
      if (state.startedAt === 0) {
        state.startedAt = Date.now()
        continue
      }
      const waitMinutes = hasRecommendedNow
        ? autoAnswerSettings.autoAnswerMinutes
        : autoAnswerSettings.autoAnswerFallbackMinutes
      if (Date.now() - state.startedAt < waitMinutes * MINUTE_MS) continue
      if (frame.dataset.dshAutoAnswered === signature) continue

      const latestOptions = visibleOptionButtons(frame)
      if (latestOptions.length === 0) continue
      const recommended = latestOptions.filter(isRecommendedOption)
      if (recommended.length === 0 && !autoAnswerSettings.autoAnswerFallback) continue
      const targets = recommended.length > 0 ? recommended : [latestOptions[0]]
      state.submitted = true
      frame.dataset.dshAutoAnswered = signature
      for (const button of targets) button.click()

      let attempts = 0
      const submit = (): void => {
        if (!frame.isConnected) return
        const button = findSubmitButton(frame)
        if (button !== undefined) {
          button.click()
          return
        }
        attempts += 1
        if (attempts < 10) window.setTimeout(submit, 120)
      }
      window.setTimeout(submit, 80)
    }
  }

  ctx.effect(() => {
    let alive = true
    void refreshSettings()
    const refreshTimer = window.setInterval(() => { void refreshSettings() }, SETTINGS_REFRESH_MS)
    const scanTimer = window.setInterval(() => {
      if (alive) scanQuestionFrames()
    }, AUTO_ANSWER_SCAN_MS)
    return () => {
      alive = false
      requestId++
      clockListeners.clear()
      window.clearInterval(refreshTimer)
      window.clearInterval(scanTimer)
    }
  }, 'dsh-next-suggestion: auto-answer question cards')

  // In-box ghost registrations: one dynamic chain entry per session while its suggestion shows inline.
  const ghosts = new Map<string, { text: string; dispose: () => void }>()
  const ghost: GhostController = {
    set(sessionId: string, text: string | null): void {
      const current = ghosts.get(sessionId)
      if (text === null || text === '') {
        if (current !== undefined) {
          ghosts.delete(sessionId)
          current.dispose()
        }
        return
      }
      if (current !== undefined && current.text === text) return
      if (current !== undefined) {
        ghosts.delete(sessionId)
        current.dispose()
      }
      const dispose = ctx.slots.inject('conversation.input.placeholder', () => ctx.slots.register({
        name: 'conversation.input.placeholder',
        select: (owner: { sessionId?: string }) => (owner.sessionId === sessionId ? { text } : null),
      }, GhostPlaceholder))
      ghosts.set(sessionId, { text, dispose })
    },
  }
  ctx.effect(() => () => {
    for (const record of ghosts.values()) record.dispose()
    ghosts.clear()
  }, 'dsh-next-suggestion: inline ghosts')

  const feeds = createSessionFeeds()
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: SETTINGS_NS,
    order: 10,
    inject: () => ({ feeds }),
  }, SessionAutoSend))

  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: SETTINGS_NS,
    order: 10,
    inject: () => ({ ghost, feeds }),
  }, SuggestionBar))

  ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SETTINGS_NS,
    order: 30,
    label: () => '后续建议',
    inject: () => ({ hooks: { settings: form }, save, subscribeClock }),
  }, SettingsSection))), 'dsh-next-suggestion: settings section')
}
