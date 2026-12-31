/**
 * dsh-next-suggestion client:
 * - Inline ghost suggestion inside the composer: while the draft is empty, the
 *   suggestion is rendered as dim placeholder-style text directly in the input
 *   box (through the conversation.input.placeholder chain slot); Tab fills the
 *   draft (editable), Esc dismisses. When the draft already holds text, the
 *   suggestion falls back to a bar under the composer.
 * - Auto-send: when the auto-send switch is on and the session is still inside
 *   the auto-follow window (the later of session creation and the last time the
 *   auto-send switch was turned on, plus hours), the suggestion is filled and
 *   submitted automatically after a short delay.
 * - A settings section registered under the Settings shell with three controls:
 *   enable suggestions, auto-send, and the auto-follow hours cap (default 24).
 */
import { useEffect, useRef, useState } from 'react'

const ENDPOINT = '/_plugins/dsh-next-suggestion/suggestion'
const SETTINGS_ENDPOINT = '/_plugins/dsh-next-suggestion/settings'
const POLL_MS = 1200
/** Settings namespace served by the host half of this plugin. */
const SETTINGS_NS = 'dsh-next-suggestion'
const DEFAULT_AUTO_FOLLOW_HOURS = 24
const MIN_AUTO_FOLLOW_HOURS = 1
const MAX_AUTO_FOLLOW_HOURS = 720
const DEFAULT_AUTO_ANSWER_MINUTES = 3
const MIN_AUTO_ANSWER_MINUTES = 1
const MAX_AUTO_ANSWER_MINUTES = 1440
/** 选择框自动确认的扫描间隔与设置刷新间隔。 */
const AUTO_ANSWER_SCAN_MS = 500
const AUTO_ANSWER_SETTINGS_REFRESH_MS = 3000
/** Delay after filling the draft before submitting, so the editor state settles. */
const SUBMIT_DELAY_MS = 200
/** Window to confirm the submission actually left the composer. */
const SUBMIT_CONFIRM_MS = 1600

interface SuggestionSnapshot {
  seq: number
  status: 'idle' | 'thinking' | 'ready' | 'empty' | 'error'
  text: string
  updatedAt: number
  createdAt: number
  deadline: number
  enabled: boolean
  autoSend: boolean
  autoFollowHours: number
  autoSendAllowed: boolean
}

const EMPTY_SNAPSHOT: SuggestionSnapshot = {
  seq: 0,
  status: 'idle',
  text: '',
  updatedAt: 0,
  createdAt: 0,
  deadline: 0,
  enabled: true,
  autoSend: false,
  autoFollowHours: DEFAULT_AUTO_FOLLOW_HOURS,
  autoSendAllowed: false,
}

interface SettingsValue {
  enabled?: boolean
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
  submit?(mode?: string): void
}

interface InputSnapshotLike {
  draft?: string
  attachmentIds?: readonly unknown[]
}

/** Business face of the ghost registration controller built in apply(). */
interface GhostController {
  set(sessionId: string, text: string | null): void
}

interface SuggestionBarProps {
  sessionId: string
  inputActions?: InputActionsLike
  useInput?: <T>(selector: (state: InputSnapshotLike | undefined) => T) => T
  ghost?: GhostController
}

type AutoPhase = 'idle' | 'filling' | 'submitting' | 'failed'

/** Chain component for conversation.input.placeholder: the dim in-box suggestion. */
function GhostPlaceholder({ matched }: { matched?: { text?: string } }) {
  const text = matched?.text ?? ''
  if (text === '') return null
  return <span className="dns-ghost" data-next-suggestion-ghost="">{text}</span>
}

function SuggestionBar({ sessionId, inputActions, useInput, ghost }: SuggestionBarProps) {
  const [snapshot, setSnapshot] = useState<SuggestionSnapshot>(EMPTY_SNAPSHOT)
  const [dismissedSeq, setDismissedSeq] = useState(-1)
  const [autoPhase, setAutoPhase] = useState<AutoPhase>('idle')

  // The slot runtime passes useInput as a hook selecting from the composer input state.
  const readDraft = useInput ?? ((selector: (state: InputSnapshotLike | undefined) => unknown) => selector(undefined))
  const draft = readDraft((state) => state?.draft ?? '')
  const hasAttachments = readDraft((state) => (state?.attachmentIds?.length ?? 0) > 0)

  const draftRef = useRef('')
  draftRef.current = draft
  const autoSeqRef = useRef(-1)
  const timersRef = useRef<{ submit?: ReturnType<typeof setTimeout>; confirm?: ReturnType<typeof setTimeout> }>({})

  // Session switch: drop the previous session's state and pending timers.
  useEffect(() => {
    setSnapshot(EMPTY_SNAPSHOT)
    setDismissedSeq(-1)
    setAutoPhase('idle')
    autoSeqRef.current = -1
    const timers = timersRef.current
    if (timers.submit !== undefined) clearTimeout(timers.submit)
    if (timers.confirm !== undefined) clearTimeout(timers.confirm)
    timersRef.current = {}
  }, [sessionId])

  // Poll the host route for the latest snapshot.
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined

    async function refresh() {
      try {
        const res = await fetch(`${ENDPOINT}?session=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
        if (res.ok) {
          const data = (await res.json()) as SuggestionSnapshot
          if (alive) setSnapshot(data)
        }
      } catch {
        // host route unreachable: keep the previous snapshot and retry on the next tick
      } finally {
        if (alive) timer = setTimeout(refresh, POLL_MS)
      }
    }

    refresh()
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId])

  // Clear pending timers on unmount.
  useEffect(() => () => {
    const timers = timersRef.current
    if (timers.submit !== undefined) clearTimeout(timers.submit)
    if (timers.confirm !== undefined) clearTimeout(timers.confirm)
    timersRef.current = {}
  }, [])

  const ready = snapshot.status === 'ready' && snapshot.text.trim() !== ''
  const enabled = snapshot.enabled !== false
  const canAuto = ready
    && enabled
    && snapshot.autoSend === true
    && snapshot.autoSendAllowed === true
    && inputActions !== undefined
    && dismissedSeq !== snapshot.seq
  const autoActive = (autoPhase === 'filling' || autoPhase === 'submitting') && autoSeqRef.current === snapshot.seq
  const visible = ready && enabled && dismissedSeq !== snapshot.seq && !autoActive
  const hasDraft = draft.trim() !== ''
  // Inline ghost shows inside the composer while it is empty; typed text or attachments fall back to the bar below.
  const inlineEligible = visible && !hasDraft && !hasAttachments
  const showBar = visible && (hasDraft || hasAttachments)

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
      const card = active instanceof Element ? active.closest('[data-composer-card]') : null
      if (!(card instanceof HTMLElement) || card.dataset.composerSession !== sessionId) return
      if (event.key === 'Tab' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        try {
          inputActions.setDraft(snapshot.text)
        } catch {
          return
        }
        setDismissedSeq(snapshot.seq)
      } else if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        setDismissedSeq(snapshot.seq)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [inlineEligible, inputActions, sessionId, snapshot.text, snapshot.seq])

  // Auto-send: fill the draft, then submit only if the draft still holds the suggestion.
  useEffect(() => {
    if (!canAuto || inputActions === undefined) return
    if (autoSeqRef.current === snapshot.seq) return
    // Never overwrite a draft the user is writing.
    if (draftRef.current.trim() !== '') return

    const seq = snapshot.seq
    const text = snapshot.text
    autoSeqRef.current = seq

    const timers = timersRef.current
    if (timers.submit !== undefined) clearTimeout(timers.submit)
    if (timers.confirm !== undefined) clearTimeout(timers.confirm)

    setAutoPhase('filling')
    try {
      inputActions.setDraft(text)
    } catch {
      setAutoPhase('failed')
      return
    }

    timers.submit = setTimeout(() => {
      if (draftRef.current.trim() !== text.trim()) {
        setAutoPhase('failed')
        return
      }
      try {
        inputActions.submit?.('queue')
      } catch {
        setAutoPhase('failed')
        return
      }
      setAutoPhase('submitting')
      timers.confirm = setTimeout(() => {
        // Draft cleared means the message left the composer; still-identical draft means it did not.
        if (draftRef.current.trim() === text.trim()) {
          setAutoPhase('failed')
        } else {
          // Consume this suggestion so it is not shown again while the new turn runs.
          setDismissedSeq(seq)
          setAutoPhase('idle')
        }
      }, SUBMIT_CONFIRM_MS)
    }, SUBMIT_DELAY_MS)
  }, [canAuto, draft, snapshot.seq, snapshot.text, inputActions])

  if (!enabled) return null

  if (autoActive) {
    return (
      <div className="dns-bar dns-bar-auto" data-next-suggestion={sessionId}>
        <span className="dns-bar-label">后续建议</span>
        <span className="dns-bar-text">正在自动发送：{snapshot.text}</span>
      </div>
    )
  }

  if (inlineEligible) {
    return (
      <div className="dns-hint" data-next-suggestion={sessionId}>
        <span className="dns-hint-text">按 Tab 采纳建议，Esc 忽略</span>
      </div>
    )
  }

  if (!showBar) return null

  function accept() {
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
    setDismissedSeq(snapshot.seq)
  }

  return (
    <div className="dns-bar" data-next-suggestion={sessionId}>
      <span className="dns-bar-label">后续建议</span>
      <span className="dns-bar-text">{snapshot.text}</span>
      <button type="button" className="dns-bar-accept" onClick={accept}>采纳填入</button>
      <button type="button" className="dns-bar-skip" onClick={skip}>跳过</button>
    </div>
  )
}

function SettingsRow({ title, description, checked, disabled, onChange }: {
  title: string
  description: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <div className="dns-set-row">
      <div className="dns-set-copy">
        <div className="dns-set-title">{title}</div>
        <div className="dns-set-desc">{description}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        disabled={disabled}
        className={`dns-switch${checked ? ' dns-switch-on' : ''}`}
        onClick={() => onChange(!checked)}
      >
        <span className="dns-switch-thumb" />
      </button>
    </div>
  )
}

interface SettingsSectionProps {
  useSettings: <T>(selector: (snapshot: SettingsSnapshot | undefined) => T) => T
  save: (field: string, value: unknown) => Promise<boolean>
}

function SettingsSection({ useSettings, save }: SettingsSectionProps) {
  const ready = useSettings((s) => s?.status === 'ready')
  const writable = useSettings((s) => s?.writable !== false)
  const enabled = useSettings((s) => s?.value?.enabled !== false)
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
        title="建议自动发送"
        description="开启后，预测出的建议经短暂缓冲自动填入并发送；关闭则只显示建议条，由用户手动采纳。用户输入框已有草稿时不会覆盖。"
        checked={autoSend}
        disabled={disabled}
        onChange={(next) => { void commit('autoSend', next, '已保存') }}
      />
      <div className="dns-set-row">
        <div className="dns-set-copy">
          <div className="dns-set-title">自主跟进时长上限</div>
          <div className="dns-set-desc">从会话创建时刻与“建议自动发送”开关最近一次打开时刻中较晚者起算。在该时长（小时）内，开启“建议自动发送”后会自动发送预测的后续消息；超过时限后只显示建议条，不再自动发送。默认 {DEFAULT_AUTO_FOLLOW_HOURS} 小时，可设 {MIN_AUTO_FOLLOW_HOURS}–{MAX_AUTO_FOLLOW_HOURS} 小时。</div>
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
          <div className="dns-set-desc">这里填写的自定义要求会放在系统提示词最前面，优先级最高、必须严格遵循；如与内置要求冲突，以你添加的为准。一行一条，保存后下一轮生成生效。此处只显示并保存你添加的内容，系统内置提示词不会显示。</div>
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

  const styleId = 'dsh-next-suggestion/client'
  const styles = `
.dns-bar{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;margin-top:6px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb);border-radius:8px;background:var(--dsw-alias-bg-layer-3, #f7f7f8);font-size:13px;line-height:1.5}
.dns-bar-auto{opacity:.85}
.dns-bar-label{flex:none;color:var(--dsw-alias-brand-primary, #2563eb);font-weight:600}
.dns-bar-text{flex:1;min-width:0;color:var(--dsw-alias-label-primary, #1f2328);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dns-bar-accept{flex:none;appearance:none;height:26px;padding:0 10px;border:0;border-radius:6px;background:var(--dsw-alias-brand-primary, #2563eb);color:#fff;font:inherit;font-size:12px;cursor:pointer}
.dns-bar-skip{flex:none;appearance:none;height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary, #57606a);font:inherit;font-size:12px;cursor:pointer}
.dns-hint{display:flex;justify-content:flex-end;padding:0 6px 2px;pointer-events:none;user-select:none}
.dns-hint-text{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-caption, #8b929a)}
.dns-ghost{font:inherit;color:inherit}
.dns-set{display:flex;flex-direction:column;gap:16px;padding:4px 2px}
.dns-set-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l2, #e5e7eb)}
.dns-set-copy{flex:1;min-width:0}
.dns-set-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-set-desc{margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-number{flex:none;display:flex;align-items:center;gap:6px}
.dns-number{width:84px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2, #d1d5db);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary, #1f2328);font:inherit;font-size:13px;text-align:right}
.dns-number:disabled{opacity:.5}
.dns-set-unit{font-size:12px;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-notice{font-size:12px;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-row-column{flex-direction:column;align-items:stretch;gap:10px}
.dns-textarea{width:100%;box-sizing:border-box;min-height:92px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2, #d1d5db);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary, #1f2328);font:inherit;font-size:13px;line-height:1.6;resize:vertical}
.dns-textarea:disabled{opacity:.5}
.dns-switch{flex:none;appearance:none;width:40px;height:22px;border:0;border-radius:11px;background:var(--dsw-alias-border-l2, #d1d5db);position:relative;cursor:pointer;transition:background .15s}
.dns-switch:disabled{opacity:.5;cursor:default}
.dns-switch-on{background:var(--dsw-alias-brand-primary, #2563eb)}
.dns-switch-thumb{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s}
.dns-switch-on .dns-switch-thumb{transform:translateX(18px)}
`

  ctx.effect(() => {
    if (document.querySelector(`style[data-plugin-css="${styleId}"]`) !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-next-suggestion'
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

  async function refreshAutoAnswerSettings(): Promise<void> {
    try {
      const res = await fetch(SETTINGS_ENDPOINT, { cache: 'no-store' })
      if (!res.ok) return
      const data = (await res.json()) as {
        enabled?: unknown
        autoAnswer?: unknown
        autoAnswerMinutes?: unknown
        autoAnswerFallback?: unknown
        autoAnswerFallbackMinutes?: unknown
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
      // keep the last known settings when the host route is unreachable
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
      if (Date.now() - state.startedAt < waitMinutes * 60_000) continue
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
    void refreshAutoAnswerSettings()
    const refreshTimer = window.setInterval(() => { void refreshAutoAnswerSettings() }, AUTO_ANSWER_SETTINGS_REFRESH_MS)
    const scanTimer = window.setInterval(() => {
      if (alive) scanQuestionFrames()
    }, AUTO_ANSWER_SCAN_MS)
    return () => {
      alive = false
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

  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'dsh-next-suggestion',
    order: 10,
    inject: () => ({ ghost }),
  }, SuggestionBar))

  ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'dsh-next-suggestion',
    order: 30,
    label: () => '后续建议',
    inject: () => ({ hooks: { settings: form }, save }),
  }, SettingsSection))), 'dsh-next-suggestion: settings section')
}
