import { MINUTE_MS } from '../../lib/shared.js'

export function followClockTime(ms) {
  if (!Number.isFinite(ms)) return '--:--'
  const minutes = Math.max(0, Math.ceil(ms / MINUTE_MS))
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export function remainingTime(ms) {
  if (ms <= 0) return '已到期'
  if (ms < MINUTE_MS) return '还剩不到 1 分钟'
  const minutes = Math.ceil(ms / MINUTE_MS)
  if (minutes < 60) return `还剩 ${minutes} 分钟`
  return `还剩 ${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, '0')} 分钟`
}

const stages = {
  main: '主会话执行中',
  queued: '准备生成建议',
  'waiting-main': '等待主会话空闲',
  'waiting-children': '等待子任务结束',
  context: '正在读取会话记录',
  intent: '正在梳理历史要求',
  classify: '正在确认项目目标',
  code: '正在读取代码改动',
  plan: '正在生成建议',
  'code-review': '正在检查代码改动',
  select: '正在挑选跟进问题',
  review: '正在复核建议',
  reason: '正在核实复核意见',
  rewrite: '正在重写建议',
  synthesize: '正在综合多个版本',
  'final-review': '正在终审建议',
  finalize: '正在整理判断结果',
}

const reasons = {
  'user-stop': '已按要求停止',
  'turn-stopped': '会话已停止',
  'no-project': '当前没有项目任务',
  'native-active': '原生目标仍在推进',
  'native-paused': '原生目标已暂停',
  'retry-exhausted': '重试次数已用完',
  'retry-expired': '自动跟进已到期',
  'retry-cancelled': '已取消重试',
}
const emptyKinds = { complete: '任务已完成', blocked: '其余工作需要人工处理', native: '由原生目标接管', idle: '' }
const noSuggestion = '无下一步提示'

function elapsed(start, now) {
  const seconds = Math.floor((now - start) / 1000)
  if (!Number.isFinite(start) || !(seconds > 0)) return
  const minutes = Math.floor(seconds / 60)
  const parts = []
  if (minutes) parts.push(minutes + ' 分')
  if (seconds % 60 || !minutes) parts.push(seconds % 60 + ' 秒')
  return '已用 ' + parts.join(' ')
}

// 状态行不进入建议正文。等待时间来自同一份宿主快照，不依赖客户端时钟或额外计时器。
export function suggestionStatus(snapshot, disconnected = false, dismissed = false) {
  const { enabled, status, stage, followupStartedAt, now, modelAttempt, kind, reason } = snapshot
  if (!enabled) return
  if (disconnected) return { error: true, label: '暂时无法读取建议状态，正在重连' }
  if (status === 'thinking') {
    const label = stages[stage] ?? stages.plan
    return {
      active: true,
      title: stage === 'main' ? label + '，结束后再判断下一步' : undefined,
      label: modelAttempt > 1 ? label + ' · 第 ' + modelAttempt + ' 次尝试' : label,
      elapsed: elapsed(followupStartedAt, now),
    }
  }
  if (status === 'error') return { error: true, label: '建议生成失败' }
  if (status === 'idle' && reason === 'turn-error') return { error: true, label: '会话出错，未生成建议' }
  const stopped = status === 'idle' && reason === 'turn-stopped'
  if ((status === 'idle' && !stopped) || (status === 'ready' && dismissed)) return { label: '等待下一轮' }
  if (status !== 'empty' && !stopped) return
  if (reason === 'retry-sent') return { label: '已提交重试' }
  const { lastDecision, seq } = snapshot
  if (status === 'empty' && lastDecision?.seq === seq && Number.isFinite(lastDecision?.sentAfterMs)) {
    return { label: '已提交建议' }
  }
  const detail = reasons[reason] ?? emptyKinds[kind]
  return { label: detail ? noSuggestion + ' · ' + detail : noSuggestion }
}
