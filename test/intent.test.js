import assert from 'node:assert/strict'
import test from 'node:test'
import { host, assistant, human, automatic, message, plan, pick, progressText, rejection, tool, approved, manual } from './support/host.js'
import { selectRequests } from '../lib/intent.js'
import { SESSION_OFF } from '../lib/shared.js'

const goal = '店长每晚能收到当天的报表。'
const correction = '只在隔离环境验证。'
const receipt = '结果只覆盖手动触发的报表'
const proposal = '当前只验证了手动触发。请在隔离环境核实按原定时间能否送达。'
const prompt = '往下做。'
const checkpoint = message('user', '压缩后的概括', 'compact-checkpoint')
const visible = [checkpoint, assistant(receipt)]
const idle = plan('idle')
const delivered = '手动发送已送达'
const ref = evidence => ({ goal: 1, evidence })
const verified = ref(delivered)
const record = {
  goals: [1, 3333], scenes: [1], limits: [2], corrections: [2],
  verified: [verified, ref(receipt), ref('伪造结果')], open: [ref(receipt)], risks: [ref(receipt)],
}
const classify = JSON.stringify({ goals: [{ goal: 1 }, 1, 9999], corrections: [2], limits: [2], scenes: [1] })
const insight = (project = record) => JSON.stringify({ action: 'insight', goal: 1, project, evidence: receipt, message: proposal })

function timeline(h) {
  const events = []
  const reads = []
  const add = (type, data, surfaceOp) => {
    events.push({ type, data, surfaceOp, seq: events.length })
    h.session.seq = events.length
  }
  const round = (turn, inputs, { compact = false, reason = 'completed', result } = {}) => {
    add('turn/start', { turn })
    for (const data of inputs) add('user/message', data, 'append')
    if (compact) add('user/message', checkpoint, { op: 'replace', startSeq: 1, endSeq: events.length - 1 })
    if (result) add('tool/result', { message: result }, 'append')
    add('assistant/message', { message: assistant(receipt) }, 'append')
    add('turn/end', { turn, reason: { kind: reason } })
  }
  h.session.readEvents = async (from, to) => {
    reads.push([from, to])
    return events.slice(from, to)
  }
  return { round, reads, add }
}

test('冷启动跨多次压缩找回原话与纠正，保留次序和重复输入，不带入中止、提醒或自动跟进', async t => {
  const h = await host(t, { autoSend: true })
  const { round, reads } = timeline(h)
  round(1, [human(goal), human(correction)])
  for (let i = 2; i <= 40; i++) round(i, [human(prompt)], { compact: i % 6 === 0 })
  round(41, [human('撤销的任务')], { reason: 'aborted' })
  round(42, [automatic(progressText), message('user', '过期的插件要求', 'plugin:other')])
  round(43, [human(prompt)], { compact: true })
  await h.turn(visible, classify, ...pick(insight()), approved)
  const context = JSON.parse(h.calls[0].text)
  assert.deepEqual(Object.keys(context), ['用户原话'])
  const planning = JSON.parse(h.calls[1].text)
  assert.deepEqual(planning.独立识别的项目目标.goals, [1])
  assert.deepEqual(planning.用户原话.map(row => row.id), [1, 2, 41, 42])
  assert.equal(context.用户原话.length, 42)
  assert.deepEqual(context.用户原话.slice(0, 2), [
    { id: 1, seq: 1, source: 'user', text: goal, turn: 1 },
    { id: 2, seq: 2, source: 'user', text: correction, turn: 1 },
  ])
  assert.deepEqual(planning.本轮原话编号, [42])
  assert.equal(context.用户原话.at(-1).turn, 43)
  assert.deepEqual(planning.近期建议, [progressText])
  assert.ok(!h.calls[0].text.includes('过期的插件要求') && !h.calls[0].text.includes('撤销的任务'))
  assert.deepEqual(JSON.parse(h.calls[3].text.split('\n待审内容')[0]).用户原话, context.用户原话)
  assert.equal(h.route().kind, 'insight')
  await h.tick(5000)
  assert.equal(h.sent[0].content[0].text, proposal)
  const next = h.session.seq
  reads.length = 0
  round(44, [automatic(proposal)], { compact: true })
  await h.turn(visible, idle)
  assert.deepEqual(reads, [[next, h.session.seq - 1]])
  const updated = JSON.parse(h.calls.at(-1).text)
  assert.equal(h.calls.length, 5, '没有新增用户要求时直接复用已核对的原话分类')
  assert.deepEqual(updated.用户原话, planning.用户原话)
  assert.deepEqual(updated.本轮原话编号, [])
  assert.equal(updated.上轮项目记录.goals[0].text, goal)
  assert.equal(updated.上轮项目记录.limits[0].text, correction)
})

test('存储只记原文位置，重载后验证用户和工具证据，助手自述不算已验证', async t => {
  const h = await host(t)
  const { round } = timeline(h)
  const pair = tool(delivered)
  round(1, [human(goal), human(correction)], { compact: true, result: pair[1] })
  await h.turn([checkpoint, ...pair, assistant(receipt)], ...pick(insight()), approved)
  const saved = h.projects.get(h.session.id)
  assert.deepEqual(saved.goals, [1])
  assert.deepEqual(saved.limits, [2])
  assert.deepEqual(saved.verified, [{ goal: 1, seq: 4, offset: 0, length: delivered.length }])
  assert.deepEqual(saved.open, saved.risks)
  assert.equal(saved.open[0].seq, 5)
  assert.ok(!JSON.stringify(saved).includes(goal) && !JSON.stringify(saved).includes(delivered))
  h.dispose()
  const second = timeline(h)
  second.round(1, [human(goal), human(correction)], { compact: true, result: pair[1] })
  second.round(2, [human(prompt)], { compact: true })
  await h.turn(visible, classify, idle)
  const restored = JSON.parse(h.calls.at(-1).text).上轮项目记录
  assert.equal(restored.scenes[0].text, goal)
  assert.equal(restored.corrections[0].text, correction)
  assert.equal(restored.verified[0].source.excerpt, delivered)
  assert.equal(restored.risks[0].source.excerpt, receipt)
})

for (const scope of ['goal/change', 'workspace-root/change']) {
  test(scope + ' 后不回收旧项目的目标、对话和证据', async t => {
    const h = await host(t)
    const { round, add } = timeline(h)
    round(1, [human(goal), human(correction)], { compact: true })
    await h.turn(visible, ...pick(insight()), approved)
    add(scope, {})
    h.fire(scope)
    round(2, [human(prompt)])
    await h.turn([human(goal), assistant(receipt), human(prompt), assistant('收到。')], idle)
    const input = JSON.parse(h.calls.at(-1).text)
    assert.deepEqual(input.用户原话.map(row => row.text), [prompt])
    assert.equal(input.上轮项目记录, undefined)
    assert.ok(!h.calls.at(-1).text.includes(goal))
  })
}

test('压缩后误选场景编号，反馈有效目标并允许只修正编号，再交给独立复核', async t => {
  const h = await host(t, { autoSend: true })
  const { round } = timeline(h)
  round(1, [human(goal), human(correction)])
  round(2, [human(prompt)], { compact: true })
  const scene = JSON.stringify({ ...JSON.parse(insight()), goal: 2 })
  await h.turn(visible, JSON.stringify({ goals: [1], scenes: [2] }), ...pick(scene), insight(), approved)
  const revision = JSON.parse(h.calls[3].text)
  const [failure] = revision.复核反馈
  assert.equal(failure.code, 'uncertain-goal')
  assert.equal(failure.candidate.goalId, 2)
  assert.deepEqual(revision.独立识别的项目目标.goals, [1])
  assert.ok(failure.reason.includes('[1]'))
  const [facts, candidate] = h.calls[4].text.split('\n待审内容\n').map(part => JSON.parse(part))
  assert.equal(facts.复核反馈, undefined)
  assert.equal(facts.候选疑点, undefined)
  assert.equal(candidate.goalId, 1)
  assert.equal(candidate.goal, goal)
  assert.equal(candidate.text, proposal)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [proposal])
})

test('只有历史目标且模型没有确认仍有效，不能自动执行具体提示', async t => {
  const h = await host(t, { autoSend: true })
  const { round } = timeline(h)
  round(1, [human(goal), human(correction)])
  round(2, [human(prompt)], { compact: true })
  await h.turn(visible, JSON.stringify({goals:[2]}), ...pick(insight()), plan('nudge'))
  assert.equal(h.route().kind, 'nudge')
  assert.ok(h.warnings.some(s => s.includes('uncertain-goal')))
  await h.tick(5000)
  assert.notEqual(h.sent[0].content[0].text, proposal)
})

test('只从本轮判断能否启动。当前没有输入，历史目标不能触发建议', async t => {
  const h = await host(t, { autoSend: true })
  const { round } = timeline(h)
  round(1, [human(goal)])
  round(2, [message('user', '定时注入', 'time-context')], { compact: true })
  await h.turn(visible)
  assert.equal(h.calls.length, 0)
  assert.equal(h.route().kind, 'idle')
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('原话超预算时模型只选择给定编号，末尾纠正与选出的早期目标同时保留', async () => {
  const rows = [goal, ...Array.from({ length: 40 }, (_, i) => '条目' + i + '文'.repeat(900)), correction].map((text, seq) => ({ text, seq }))
  const seen = new Set()
  const select = async (_, text, stage) => {
    assert.equal(stage, 'intent')
    for (const row of JSON.parse(text).用户原话) seen.add(row.seq)
    return JSON.stringify({ keep: [1, 1, 8888, '虚构任务'] })
  }
  const cache = {}
  const signal = new AbortController().signal
  const { requests, reduced } = await selectRequests(rows, select, signal, cache)
  assert.equal(reduced, true)
  assert.equal(requests[0].text, goal)
  assert.equal(requests.at(-1).text, correction)
  assert.equal(new Set(requests.map(r => r.id)).size, requests.length)
  for (const row of requests) {
    assert.equal(row.text, rows[row.seq].text)
    seen.add(row.seq)
  }
  assert.equal(seen.size, rows.length)
  const more = [...rows, { text: prompt, seq: rows.length }]
  const next = await selectRequests(more, () => assert.fail('已经筛选过的事件不应重跑'), signal, cache)
  assert.deepEqual(next.requests.slice(0, -1), requests)
  assert.equal(next.requests.at(-1).text, prompt)
})

const cut = text => ({ text, finish: 'max-tokens' })
test('判断和复核分别以 16384 预算运行，截断时仅重试当前请求，丢弃貌似完整的残片', async t => {
  const h = await host(t, { autoSend: true })
  await h.turn([human(goal), assistant(receipt)], cut(idle), ...pick(insight()), cut(rejection('缺少依据。')), approved)
  assert.equal(h.calls.length, 5)
  assert.ok(h.calls.every(call => call.maxTokens === 16384))
  assert.deepEqual(h.calls[0], h.calls[1])
  assert.deepEqual(h.calls[3], h.calls[4])
  assert.notEqual(h.calls[0].system, h.calls[3].system)
  assert.equal(h.route().text, proposal)
})

test('复核连续截断不能当作批准，明确报告原因并只催进度', async t => {
  const h = await host(t, { autoSend: true })
  const truncated = cut(approved)
  await h.turn([human(goal), assistant(receipt)], ...pick(insight()), truncated, truncated)
  assert.equal(h.route().kind, 'nudge')
  assert.ok(h.warnings.some(msg => msg.includes('followup/decision') && msg.includes('max-tokens')))
  await h.tick(5000)
  assert.notEqual(h.sent[0].content[0].text, proposal)
})

test('取消自动发送后只手动展示复核通过的追问，判断请求使用实际会话偏好', async t => {
  const h = await host(t, { autoSend: true })
  await h.setSessionAuto(SESSION_OFF)
  await h.turn([human(goal), assistant(receipt)], ...pick(insight()), manual)
  assert.equal(JSON.parse(h.calls[0].text).无人值守, false)
  assert.equal(h.route().text, proposal)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('复核否决后重写不得改用未入选的目标，拒稿不写入压缩会话的项目记录', async t => {
  const h = await host(t, { autoSend: true })
  const { round } = timeline(h)
  round(1, [human(goal), human(correction)])
  round(2, [human(prompt)], { compact: true })
  const invalid = JSON.stringify({ ...JSON.parse(insight()), goal: 2 })
  await h.turn(visible, classify, ...pick(insight()), rejection('不应把未展示的验证推断为未做。'), invalid, plan('nudge'))
  assert.equal(h.calls.length, 6)
  const revised = JSON.parse(h.calls[5].text)
  assert.deepEqual(revised.用户原话, JSON.parse(h.calls[0].text).用户原话)
  assert.deepEqual(revised.独立识别的项目目标.goals, [1])
  assert.equal(revised.复核反馈[1].candidate.goalId, 2)
  assert.deepEqual(h.projects.get(h.session.id).goals, [1])
  assert.deepEqual(h.projects.get(h.session.id).risks, [])
  assert.ok(h.warnings.some(w => w.includes('uncertain-goal')))
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, proposal)
})

test('新纠正触发重新识别，模型不能用自己另选的旧目标覆盖独立分类', async t => {
  const h = await host(t, { autoSend: true })
  const { round } = timeline(h)
  round(1, [human(goal), human(correction)], { compact: true })
  await h.turn(visible, ...pick(insight()), approved)
  const revision = '取消定时发送，只留查询。'
  round(2, [human(revision)], { compact: true })
  await h.turn(visible, JSON.stringify({ goals: [3], corrections: [3] }), ...pick(insight()), plan('nudge'))
  assert.equal(JSON.parse(h.calls[3].text).用户原话.at(-1).text, revision)
  assert.deepEqual(JSON.parse(h.calls[4].text).独立识别的项目目标.goals, [3])
  assert.deepEqual(h.projects.get(h.session.id).goals, [7])
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.ok(!h.sent.some(m => m.content[0].text === proposal))
})

test('目标分类被截断只重试分类，不能拿截断的编号做判断', async t => {
  const h = await host(t)
  const { round } = timeline(h)
  round(1, [human(goal), human(correction)])
  round(2, [human(prompt)], { compact: true })
  await h.turn(visible, cut('{"goals":[2]}'), classify, ...pick(insight()), approved)
  assert.equal(h.calls.length, 5)
  assert.deepEqual(h.calls[0], h.calls[1])
  assert.deepEqual(JSON.parse(h.calls[2].text).独立识别的项目目标.goals, [1])
  assert.equal(h.route().text, proposal)
})
