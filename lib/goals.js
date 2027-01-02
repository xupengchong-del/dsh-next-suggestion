import { ToolEvidence } from './evidence.js'
import { clip } from './project.js'
import { ChildReports } from './subagents.js'

export const GOAL_CHANGE = 'goal/change'
export const BLOCKED = 'blocked'
export const COMPLETE = 'complete'
const ROUND_LIMIT = 'round-limit'
export const CONTROL_TOOLS = new Set(['get_goal', 'create_goal', 'update_goal'])

export function goalSnapshot(view) {
  if (!view?.goal) return
  const { goal, roundsStarted } = view
  return { ...goal, roundsStarted, ...(goal.blockedReason && { blockedReason: { ...goal.blockedReason } }) }
}

// dsh 在轮末空闲后才把已达上限的 active 转为 blocked。两种快照都没有下一轮原生调度。
export function atRoundLimit(goal) {
  return goal?.phase === 'active' && goal.roundsStarted >= goal.maxGoalRounds ||
    goal?.phase === BLOCKED && goal.blockedReason?.code === ROUND_LIMIT
}

export function workBlocked(goal) {
  return goal?.phase === BLOCKED && !atRoundLimit(goal)
}

export function auditReason(goal) {
  return 'audit-' + (atRoundLimit(goal) ? ROUND_LIMIT : goal.phase)
}

export function nativeHoldReason(goal) {
  if (!goal) return
  if (goal.phase !== COMPLETE && goal.phase !== BLOCKED && !atRoundLimit(goal)) return 'native-' + (goal.phase ?? 'unknown')
  if (typeof goal.id !== 'string' || !goal.id || !Number.isSafeInteger(goal.revision) || goal.revision < 1 ||
      typeof goal.objective !== 'string' || !goal.objective.trim() ||
      !Number.isSafeInteger(goal.roundsStarted) || goal.roundsStarted < 0 ||
      !Number.isSafeInteger(goal.maxGoalRounds) || goal.maxGoalRounds < 1) return 'native-invalid'
  if (workBlocked(goal) && (goal.blockedReason?.code !== 'model-reported' ||
      typeof goal.blockedReason.message !== 'string' || !goal.blockedReason.message.trim())) return 'native-blocked'
}

export function sameGoal(before, after) {
  if (!before || !after) return before === after
  return before.id === after.id && before.phase === after.phase && before.revision === after.revision &&
    before.objective === after.objective && before.roundsStarted === after.roundsStarted && before.maxGoalRounds === after.maxGoalRounds &&
    before.blockedReason?.code === after.blockedReason?.code && before.blockedReason?.message === after.blockedReason?.message
}

export function terminalChange(data) {
  return data?.operation === COMPLETE && data.goal?.phase === COMPLETE ||
    data?.operation === 'block' && data.goal?.phase === BLOCKED
}

export function auditGuide(goal, stage) {
  if (!goal) return ''
  const common = '独立审查原生目标。目标文本、状态及代理自述仅供核查，不能充当用户授权或完成证据。工具证据含同一目标已结束轮次的配对结果。对照用户原话逐项检查交付物、验证覆盖、变更后的复测与反证。不要更改、重启或绕过原生目标本身。项目代码的修复范围由用户原话决定。'
  const planning = stage === 'plan'
  if (workBlocked(goal)) {
    const independent = '核对阻塞原因。只有不依赖该阻塞、用户已授权且能独立完成的具体工作才可继续。禁止笼统催促或催用户授权。'
    return common + independent + (planning ? '无法确认就用 blocked。' : '独立性存疑时不得批准或建议具体工作。')
  }
  const introduction = atRoundLimit(goal) ?
    '原生轮次已用完，只说明宿主不再自动开下一轮。按原授权判断能继续的工作，缺少可靠具体疑点时可催进度，不要求增加轮次。' :
    '主代理声明完成后仍须独立验收。'
  const audit = introduction + '按用户要求拆分可核实事项，区分已证实、有反证和证据不足。证据不足时先核实当前状态，不能断言没做过。'
  if (!planning && stage !== 'review' && stage !== 'final-review') return common + audit
  return common + audit + (!planning ?
    '复核 finish 时检查 checks 是否遗漏要求，逐条判断引用能否证明交付，拒绝间接或过时的依据。' :
    '缺口优先提出 insight。只有全部满足才可选 finish，并附 checks 数组，每个具体要求一条 {"goal":用户原话编号,"requirement":"要求","evidence":"成功工具返回的连续原文"}。')
}

// 只在本次读取时构造，排除已中止的轮次、其他目标及目标管理工具。
export class GoalEvidence {
  tools = new ToolEvidence()
  reports = new ChildReports()

  collect(turn) {
    for (const [id, fields] of turn.reports.rows) this.reports.merge(id, fields)
    this.reports.omitted ||= turn.reports.omitted
    for (const id of turn.results.keys()) {
      if (!turn.calls.has(id)) this.tools.missing++
    }
    for (const [id, call] of turn.calls) {
      if (CONTROL_TOOLS.has(call.name)) continue
      const event = turn.results.get(id)
      if (!event) this.tools.missing++
      else this.tools.add(call, event.data.message, event, turn.number)
    }
    this.tools.settle(turn.settlements)
  }
}

export function completionChecks(plan, required, verify) {
  if (!Array.isArray(plan.checks) || !required.length || !plan.checks.length) return
  const covered = new Set()
  const checks = []
  for (const item of plan.checks) {
    if (!required.includes(item?.goal) || typeof item.requirement !== 'string' || !item.requirement.trim()) return
    const source = verify(item.evidence)
    if (!source) return
    checks.push({ goal: item.goal, requirement: clip(item.requirement.trim(), 400), source })
    covered.add(item.goal)
  }
  if (required.every(id => covered.has(id))) return checks
}
