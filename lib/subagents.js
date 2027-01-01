import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { clip, MAX_MESSAGE, OMISSION } from './project.js'

const SETTLED = 'subagent-settled'
const RELAY = 'agent-message'
const LIMIT = 32
const MAX_TASK = 300

export function isChild(session) {
  return session.header?.origin === 'subagent' || session.header?.delegationDepth > 0
}

export function isReport(message) {
  const source = message?.source
  return message?.role === 'user' && Boolean(source?.senderSessionId) &&
    (source.kind === SETTLED || source.kind === RELAY)
}

// 只传任务标签和文字结果，不读取子会话私有历史、推理块或附件。
function excerpt(content) {
  return clip(extractTextContent(content ?? [], { trim: true }), MAX_MESSAGE)
}

// 同一个子会话可能既有结束事件，又有通知及补充消息。保留各来源的最新内容。
export class ChildReports {
  rows = new Map()
  omitted = false

  merge(id, fields) {
    const entry = { id, ...this.rows.get(id), ...fields }
    this.rows.delete(id)
    this.rows.set(id, entry)
    if (this.rows.size > LIMIT) {
      this.rows.delete(this.rows.keys().next().value)
      this.omitted = true
    }
  }

  add(message) {
    const { senderSessionId, kind, stopReason } = message.source
    const text = excerpt(message.content)
    this.merge(senderSessionId, kind === SETTLED ? { stopReason, notice: text } : { relay: text })
  }
}

// 结束事件包含本地和外部子代理的最终输出；主会话通知还可能包含诊断或单独发回的消息。
export function createSubagentTracker(ctx, changed) {
  const trees = new WeakMap()
  const running = new Map()
  const labels = new WeakMap()

  function tree(session) {
    if (!trees.has(session)) trees.set(session, { active: new Set(), reports: new ChildReports() })
    return trees.get(session)
  }

  function rootFor(parentId) {
    const parentRun = running.get(parentId)
    if (parentRun) return parentRun.root
    const agent = ctx.get?.('agents')?.get(parentId)
    if (!agent) return
    if (!isChild(agent.session)) return agent.session
    const root = ctx.get?.('subagents')?.rootOf?.(agent)
    if (root?.session && !isChild(root.session)) return root.session
  }

  function identify(info) {
    const root = rootFor(info.parentSessionId)
    if (!root) return
    const session = ctx.get?.('agents')?.get(info.parentSessionId)?.session ?? root
    const task = labels.get(session)?.get(info.id)
    return { root, runId: info.runId, task }
  }

  ctx.on('subagent/start', info => {
    const run = identify(info)
    if (!run) return
    running.set(info.id, run)
    const state = tree(run.root)
    state.active.add(info.id)
    state.reports.rows.delete(info.id)
    changed(run.root)
  })

  ctx.on('subagent/end', info => {
    const run = running.get(info.id) ?? identify(info)
    if (!run || run.runId !== info.runId) return
    running.delete(info.id)
    const state = tree(run.root)
    state.active.delete(info.id)
    if (!run.discard) {
      const { id, parentSessionId, stopReason } = info
      state.reports.merge(id, { parentSessionId, task: run.task, stopReason, result: excerpt(info.lastAssistantMessage) })
    }
    changed(run.root)
  })

  function observe(session, event) {
    const { type, data } = event
    if (type === 'subagent/catalog') {
      if (!labels.has(session)) labels.set(session, new Map())
      const task = (data.label || data.name || '').slice(0, MAX_TASK)
      const catalog = labels.get(session)
      catalog.set(data.childId, task)
      if (catalog.size > LIMIT) catalog.delete(catalog.keys().next().value)
      const run = running.get(data.childId)
      if (run && task) run.task = task
    }
    if (type !== 'user/message' || !isReport(data)) return
    if (isChild(session)) {
      const run = running.get(session.id)
      if (!run || run.discard) return
      if (data.source.kind === SETTLED) {
        tree(run.root).reports.add(data)
        changed(run.root)
      } else if (!run.task && data.source.senderSessionId === session.header.parentSession) {
        run.task = excerpt(data.content).slice(0, MAX_TASK)
      }
      return
    }
    tree(session).reports.add(data)
    changed(session)
  }

  function snapshot(session, reports) {
    const live = trees.get(session)?.reports
    for (const [id, row] of live?.rows ?? []) reports.merge(id, row)
    const rows = [...reports.rows.values()]
    const clipped = rows.some(row => [row.result, row.notice, row.relay].some(text => text?.includes(OMISSION)))
    return { rows, omitted: reports.omitted || Boolean(live?.omitted) || clipped }
  }

  function reset(session, discard = false) {
    const state = trees.get(session)
    if (!state) return
    state.reports = new ChildReports()
    if (discard) {
      for (const id of state.active) running.get(id).discard = true
    }
  }

  return { observe, snapshot, reset, busy: session => Boolean(trees.get(session)?.active.size) }
}
