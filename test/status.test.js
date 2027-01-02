import assert from 'node:assert/strict'
import test from 'node:test'
import { followClockTime, remainingTime, suggestionStatus } from '../src/client/status.js'
import { HOUR_MS, MAX_AUTO_FOLLOW_HOURS, MINUTE_MS } from '../lib/shared.js'
import { host, project, human, assistant, approved, plan, pick, rejection } from './support/host.js'

const none = '无下一步提示'
const waiting = '等待下一轮'
const ended = { reason: { kind: 'completed' } }
const idle = plan('idle')
const stageOf = h => suggestionStatus(h.route())

test('会话栏只显示剩余小时和分钟，跨天不折算，未到期时至少显示一分钟', () => {
  assert.equal(followClockTime(MAX_AUTO_FOLLOW_HOURS * HOUR_MS), '720:00')
  assert.equal(followClockTime(48 * HOUR_MS - 1), '48:00')
  assert.equal(followClockTime(48 * HOUR_MS - 65 * MINUTE_MS), '46:55')
  assert.equal(followClockTime(65 * MINUTE_MS), '01:05')
  assert.equal(followClockTime(59 * MINUTE_MS), '00:59')
  assert.equal(followClockTime(1), '00:01')
  assert.equal(followClockTime(0), '00:00')
  assert.equal(followClockTime(-1), '00:00')
  assert.equal(followClockTime(undefined), '--:--')
})

test('设置和悬停提示保留详细时长，最后一分钟与到期明确区分', () => {
  assert.equal(remainingTime(1440 * MINUTE_MS - 1), '还剩 24 小时 00 分钟')
  assert.equal(remainingTime(65 * MINUTE_MS), '还剩 1 小时 05 分钟')
  assert.equal(remainingTime(59 * MINUTE_MS), '还剩 59 分钟')
  assert.equal(remainingTime(MINUTE_MS), '还剩 1 分钟')
  assert.equal(remainingTime(1), '还剩不到 1 分钟')
  assert.equal(remainingTime(0), '已到期')
})

test('插件中途加载时，读取正在执行的主会话状态，不写快照、不发消息，轮末仍正常判断', async t => {
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 48 })
  const initial = h.route()
  h.agent.status = 'running'
  const running = h.route()
  assert.equal(running.stage, 'main')
  assert.equal(running.status, 'thinking')
  assert.equal(running.seq, initial.seq)
  assert.equal(running.updatedAt, initial.updatedAt)
  assert.equal(running.followupStartedAt, undefined)
  assert.equal(followClockTime(running.deadline - running.now), '48:00')
  assert.equal(stageOf(h).label, '主会话执行中')
  assert.equal(stageOf(h).title, '主会话执行中，结束后再判断下一步')
  assert.equal(h.route(undefined, 'other').stage, undefined)
  h.session.header.origin = 'subagent'
  assert.equal(h.route().stage, undefined)
  delete h.session.header.origin
  await h.tick(5000)
  h.agent.status = 'idle'
  assert.equal(stageOf(h).label, waiting)
  assert.equal(h.calls.length, 0)
  h.session.messages = project
  h.respond(idle)
  h.fire('turn/end', ended, 22)
  assert.equal(h.route().stage, 'queued')
  await h.tick(500)
  assert.equal(stageOf(h).label, none)
  assert.equal(h.calls.length, 1)
  assert.equal(h.sent.length, 0)
})

test('从主会话执行到本轮无建议，等待时间从轮末开始，没收到快照时不显示空结论', async t => {
  const h = await host(t)
  assert.equal(suggestionStatus({ enabled: true, status: 'loading' }), undefined)
  assert.equal(stageOf(h).label, waiting)
  h.fire('turn/start')
  assert.match(stageOf(h).label, /主会话执行中/)
  h.fire('goal/change', { operation: 'create' })
  assert.equal(h.route().stage, 'main')
  h.fire('goal/change', { operation: 'complete', goal: { phase: 'complete' } })
  assert.equal(h.route().stage, 'main')
  assert.equal(h.route().followupStartedAt, undefined)
  await h.tick(90000)
  h.session.messages = project
  const draft = Promise.withResolvers()
  h.respond(draft.promise)
  h.fire('turn/end', ended)
  assert.equal(h.route().stage, 'queued')
  assert.equal(stageOf(h).elapsed, undefined)
  await h.tick(122837)
  assert.equal(stageOf(h).label, '正在生成建议')
  assert.equal(stageOf(h).elapsed, '已用 2 分 2 秒')
  draft.resolve(idle)
  await h.tick(0)
  assert.deepEqual(stageOf(h), { label: none })
  assert.equal(h.route().text, '')
  assert.equal(h.route().stage, undefined)
  assert.equal(h.route().followupStartedAt, undefined)
  assert.equal(h.sent.length, 0)
  h.fire('turn/start')
  assert.equal(h.route().stage, 'main')
  assert.equal(suggestionStatus(h.route(undefined, 'another')).label, waiting)
  h.dispose()
  assert.equal(stageOf(h).label, waiting)
})

test('重写、综合和终审的阶段来自真实请求，重试序号不带入下一阶段', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const evidence = '只验证了手动导出流程。'
  const messages = [...project, human('继续'), assistant(evidence)]
  const draft = message => JSON.stringify({ action: 'insight', goal: 1, evidence, message })
  const denied = rejection('请核实实际流程。')
  const last = '核对定时导出能否按时交付。'
  const outputs = [...pick(draft('核实手动导出。')), denied, draft('核实导出结果。'), denied, draft('核对定时任务。'), denied, draft(last), approved]
  const stages = ['plan', 'select', 'review', 'rewrite', 'review', 'rewrite', 'review', 'synthesize', 'final-review']
  const waits = outputs.map(() => Promise.withResolvers())
  await h.turn(messages, new Error('暂不可用'), ...waits.map(w => w.promise))
  assert.match(stageOf(h).label, /第 2 次尝试/)
  const since = h.route().followupStartedAt
  for (const [i, answer] of outputs.entries()) {
    const row = h.route()
    assert.equal(row.stage, stages[i])
    assert.equal(row.followupStartedAt, since)
    if (i) assert.equal(row.modelAttempt, undefined)
    assert.equal(stageOf(h).active, true)
    assert.equal(row.text, '')
    waits[i].resolve(answer)
    await h.tick(1000)
  }
  assert.equal(h.route().text, last)
  assert.equal(stageOf(h), undefined)
  const trace = h.route().lastDecision
  const requests = trace.stages.filter(item => item.attempts)
  assert.deepEqual(requests.map(item => item.stage), stages)
  assert.deepEqual(requests.map(item => item.attempts), stages.map((_, i) => i === 0 ? 2 : 1))
  assert.deepEqual(requests.filter(item => item.rejection).map(item => item.stage), ['review', 'review', 'review'])
  assert.equal(requests.find(item => item.rejection).rejection, 'review-rejected')
  assert.equal(trace.sentAfterMs, undefined)
  assert.ok(!JSON.stringify(trace).includes(evidence))
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.equal(stageOf(h).label, '已提交建议')
  h.fire('turn/start')
  assert.deepEqual(h.route().lastDecision, { ...trace, sentAfterMs: trace.elapsedMs + 5000 })
})

test('用户接管后，上一轮迟到的模型响应不能改写当前进度', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const late = Promise.withResolvers()
  await h.turn(project, late.promise)
  assert.equal(h.route().stage, 'plan')
  h.fire('turn/start')
  late.resolve(idle)
  await h.tick(5000)
  assert.equal(h.route().stage, 'main')
  assert.equal(h.route().lastDecision, undefined)
  assert.equal(h.sent.length, 0)
  h.fire('turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.match(stageOf(h).label, /无下一步提示.*已停止/)
})

test('故障、完成、暂停、阻塞、等待重试和已发送分别显示，断线时不保留旧状态', () => {
  const row = { enabled: true, status: 'empty' }
  assert.match(suggestionStatus({ ...row, kind: 'blocked' }).label, /需要人工处理/)
  assert.match(suggestionStatus({ ...row, kind: 'complete' }).label, /已完成/)
  assert.match(suggestionStatus({ ...row, reason: 'native-paused' }).label, /已暂停/)
  assert.match(suggestionStatus({ ...row, reason: 'retry-exhausted' }).label, /重试次数/)
  assert.equal(suggestionStatus({ ...row, status: 'ready', kind: 'retry' }), undefined)
  assert.equal(suggestionStatus({ ...row, status: 'ready' }, false, true).label, waiting)
  assert.equal(suggestionStatus({ ...row, reason: 'retry-sent' }).label, '已提交重试')
  assert.equal(suggestionStatus({ ...row, seq: 2, lastDecision: { seq: 1, sentAfterMs: 5000 } }).label, none)
  assert.equal(suggestionStatus({ ...row, enabled: false }), undefined)
  assert.equal(suggestionStatus({ ...row, status: 'error' }).error, true)
  assert.match(suggestionStatus({ ...row, status: 'idle', reason: 'turn-error' }).label, /会话出错/)
  assert.match(suggestionStatus(row, true).label, /正在重连/)
  assert.equal(suggestionStatus(row).label, none)
})
