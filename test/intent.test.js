import assert from 'node:assert/strict'
import test from 'node:test'
import { host, assistant, human, automatic, message, plan, pick, progressText, rejection, tool, approved, manual } from './support/host.js'
import { READ_ONLY, selectRequests } from '../lib/intent.js'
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

const styleRefs = call => call.system.match(/表达参考仅限用户原话编号（最近在前）([\d、]+)/)?.[1]

for (const sessionAutoSend of [false, true]) {
  test('生成与选稿只参考近期本人输入，样本去重且不进入复核指令，自动发送=' + sessionAutoSend, async t => {
    const h = await host(t, { sessionAutoSend })
    const inputs = [
      human(goal), automatic(progressText), message('user', '外部提醒', 'plugin:other'),
      human(correction), human('粘贴资料'.repeat(100)), human('仅作线索「已有建议」。' + READ_ONLY),
      human(prompt), human(correction), assistant(receipt),
    ]
    await h.turn(inputs, ...pick(insight()), approved)
    const [discovery, choice, review] = h.calls
    for (const call of [discovery, choice]) {
      const rows = JSON.parse(call.text).用户原话
      const samples = styleRefs(call).split('、').map(id => rows.find(row => row.id === Number(id)).text)
      assert.deepEqual(samples, [correction, prompt, goal])
      assert.ok(!call.system.includes(correction))
    }
    assert.equal(styleRefs(review), undefined)
    assert.equal(h.route().text, proposal)
  })
}

test('冷启动跨多次压缩找回原话与纠正，保留次序和重复输入，不带入中止、提醒或自动跟进', async t => {
  const h = await host(t, { sessionAutoSend: true })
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
  assert.equal(styleRefs(h.calls[0]), undefined)
  assert.equal(styleRefs(h.calls[1]), '42、2、1')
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
  const h = await host(t, { sessionAutoSend: true })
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
  const h = await host(t, { sessionAutoSend: true })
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
  const h = await host(t, { sessionAutoSend: true })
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
  const h = await host(t, { sessionAutoSend: true })
  await h.turn([human(goal), assistant(receipt)], cut(idle), ...pick(insight()), cut(rejection('缺少依据。')), approved)
  assert.equal(h.calls.length, 5)
  assert.ok(h.calls.every(call => call.maxTokens === 16384))
  assert.deepEqual(h.calls[0], h.calls[1])
  assert.deepEqual(h.calls[3], h.calls[4])
  assert.notEqual(h.calls[0].system, h.calls[3].system)
  assert.equal(h.route().text, proposal)
})

test('复核连续截断不能当作批准，明确报告原因并只催进度', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const truncated = cut(approved)
  await h.turn([human(goal), assistant(receipt)], ...pick(insight()), truncated, truncated)
  assert.equal(h.route().kind, 'nudge')
  assert.ok(h.warnings.some(msg => msg.includes('followup/decision') && msg.includes('max-tokens')))
  await h.tick(5000)
  assert.notEqual(h.sent[0].content[0].text, proposal)
})

test('取消自动发送后只手动展示复核通过的追问，判断请求使用实际会话偏好', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.setSessionAuto(SESSION_OFF)
  await h.turn([human(goal), assistant(receipt)], ...pick(insight()), manual)
  assert.equal(JSON.parse(h.calls[0].text).无人值守, false)
  assert.equal(h.route().text, proposal)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('复核否决后重写不得改用未入选的目标，拒稿不写入压缩会话的项目记录', async t => {
  const h = await host(t, { sessionAutoSend: true })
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
  const h = await host(t, { sessionAutoSend: true })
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

const interruptedGoal = '请把离线时的报表交付要求写进需求文档。'
const disposed = { kind: 'aborted', reason: { kind: 'disposed' } }
const cancelled = { kind: 'aborted', reason: { kind: 'user' } }
const resume = human('继续')
const resumed = [resume, assistant(receipt)]

function interrupt(log, turn, reason = disposed, text = interruptedGoal) {
  log.add('turn/start', { turn })
  log.add('user/message', automatic('自动跟进的旧方向'), 'append')
  log.add('user/message', human(text), 'append')
  log.add('user/message', message('user', '内部提醒', 'plugin:other'), 'append')
  log.add('user/message', checkpoint, { op: 'replace', startSeq: 1, endSeq: 3 })
  const [call, result] = tool('未结束轮次的工具结果')
  log.add('assistant/message', { message: call }, 'append')
  log.add('tool/result', { message: result }, 'append')
  log.add('assistant/message', { message: assistant('中断前的进展说明') }, 'append')
  log.add('turn/end', { turn, reason })
}

test('会话释放后由用户继续，恢复压缩前的人工纠正，保留出处但不采纳中断轮的执行结果', async t => {
  const h = await host(t)
  const log = timeline(h)
  log.round(1, [human(goal)])
  interrupt(log, 2)
  log.round(3, [resume], { compact: true })
  const draft = JSON.stringify({ action: 'insight', goal: 2, evidence: receipt, message: proposal })
  await h.turn(visible, JSON.stringify({ goals: [2], corrections: [2], edit: null }), ...pick(draft), approved)
  const expected = [goal, interruptedGoal, '继续']
  assert.equal(h.calls.length, 4)
  for (const [index, { text }] of h.calls.entries()) {
    const input = JSON.parse(text.split('\n待审内容')[0])
    assert.deepEqual(input.用户原话.map(row => row.text), index === 1 ? expected.slice(1) : expected)
    assert.deepEqual(input.用户原话.find(row => row.id === 2), { id: 2, seq: 6, turn: 2, source: 'user', text: interruptedGoal, interrupted: true })
    assert.doesNotMatch(text, /内部提醒|自动跟进的旧方向|未结束轮次的工具结果|中断前的进展说明/)
  }
  const planInput = JSON.parse(h.calls[1].text)
  assert.deepEqual(planInput.本轮原话编号, [3])
  assert.equal(planInput.本轮记录.results, 0)
  assert.equal(h.route().text, proposal)
  assert.deepEqual(h.projects.get(h.session.id).goals, [6])
  assert.ok(!JSON.stringify(h.projects.get(h.session.id)).includes(interruptedGoal))
})

test('中断前的用户消息不会被自动轮、子任务或压缩摘要唤醒，待本人输入后只恢复一次', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  interrupt(log, 1)
  h.fire('turn/end', { turn: 1, reason: disposed }, h.session.seq - 1)
  await h.tick(5000)
  const notice = { ...human('子任务已结束'), source: { kind: 'subagent-settled', senderSessionId: 'other', stopReason: 'completed' } }
  log.round(2, [notice])
  await h.turn([notice, assistant(receipt)])
  log.round(3, [automatic(progressText)])
  await h.turn([automatic(progressText), assistant(receipt)])
  await h.tick(5000)
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
  log.round(4, [resume])
  await h.turn(resumed, classify, idle)
  assert.deepEqual(JSON.parse(h.calls[0].text).用户原话.map(row => row.text), [interruptedGoal, '继续'])
  log.round(5, [human(prompt)])
  await h.turn([human(prompt), assistant(receipt)], classify, idle)
  assert.deepEqual(JSON.parse(h.calls.at(-2).text).用户原话.map(row => row.text), [interruptedGoal, '继续', prompt])
})

for (const [label, boundary] of [
  ['用户取消', log => interrupt(log, 2, cancelled)],
  ['切换目标', log => log.add('goal/change', {})],
  ['切换工作区', log => log.add('workspace-root/change', { cwd: '/other' })],
]) {
  test(label + '后不再恢复待续的人工要求', async t => {
    const h = await host(t)
    const log = timeline(h)
    interrupt(log, 1)
    boundary(log)
    log.round(3, [resume])
    await h.turn(resumed, idle)
    assert.equal(h.calls.length, 1)
    assert.deepEqual(JSON.parse(h.calls[0].text).用户原话.map(row => row.text), ['继续'])
  })
}

for (const target of [1, 2, 3]) {
  test('恢复时只能依据中断后明确给出的新修改授权，引用编号 ' + target, async t => {
    const h = await host(t)
    const log = timeline(h)
    const tasks = ['开发报表。', interruptedGoal, '现在请修复报表筛选。']
    log.round(1, [human(tasks[0])])
    interrupt(log, 2)
    const latest = human(tasks[2])
    log.round(3, [latest])
    const edit = { goal: target, evidence: tasks[target - 1] }
    await h.turn([latest, assistant(receipt)], JSON.stringify({ goals: [target], edit }), plan('gap'))
    assert.equal(JSON.parse(h.calls[1].text).独立识别的项目目标.editGoal, target === 3 ? 3 : null)
    assert.match(h.route().text, target === 3 ? /直接修复/ : /只读核查/)
  })
}

test('连续释放重建和增量读取一致，后续用户纠正能覆盖中断目标，项目记录仍保留中断标记', async t => {
  const h = await host(t)
  const revision = '先只检查需求说明，不执行导出。'
  const build = log => {
    interrupt(log, 1)
    interrupt(log, 2, disposed, revision)
    log.round(3, [resume], { compact: true })
  }
  const classifyLatest = JSON.stringify({ goals: [2], limits: [2], edit: null })
  const log = timeline(h)
  build(log)
  await h.turn(visible, classifyLatest, plan('gap'))
  const inputs = JSON.parse(h.calls[0].text).用户原话
  assert.deepEqual(inputs.map(row => [row.turn, row.text, !!row.interrupted]), [
    [1, interruptedGoal, true], [2, revision, true], [3, '继续', false],
  ])
  log.round(4, [human(prompt)], { compact: true })
  await h.turn(visible, classifyLatest, plan('gap'))
  const warm = JSON.parse(h.calls.at(-2).text).用户原话
  assert.equal(JSON.parse(h.calls.at(-1).text).上轮项目记录.goals[0].interrupted, true)
  h.unload()
  t.mock.timers.reset()
  const fresh = await host(t, {}, new Map(), h.projects)
  const restored = timeline(fresh)
  build(restored)
  restored.round(4, [human(prompt)], { compact: true })
  restored.round(5, [human(prompt)], { compact: true })
  await fresh.turn(visible, classifyLatest, plan('gap'))
  assert.equal(restored.reads[0][0], 0)
  const cold = JSON.parse(fresh.calls.at(-2).text).用户原话
  assert.deepEqual(cold.slice(0, -1), warm)
  assert.equal(JSON.parse(fresh.calls.at(-1).text).上轮项目记录.goals[0].interrupted, true)
  assert.equal(fresh.sent.length, 0)
  assert.equal(h.sent.length, 0)
})

test('恢复轮的可见消息暂缺时不生成，下一轮仍能读到恢复时的人工纠正', async t => {
  const h = await host(t)
  const log = timeline(h)
  interrupt(log, 1)
  log.round(2, [human(correction)])
  await h.turn([])
  assert.equal(h.calls.length, 0)
  log.round(3, [resume])
  await h.turn(resumed, classify, idle)
  const rows = JSON.parse(h.calls[0].text).用户原话
  assert.deepEqual(rows.map(row => row.text), [interruptedGoal, correction, '继续'])
  assert.deepEqual(rows.filter(row => row.interrupted).map(row => row.turn), [1])
})

test('复核错误批准中断轮修改时，只许可重写为只读追问，不把修改指令交给会话', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  interrupt(log, 1)
  log.round(2, [resume])
  const edit = { goal: 1, evidence: interruptedGoal }
  const bad = '直接修改需求文档。'
  const draft = text => JSON.stringify({ action: 'insight', goal: 1, evidence: receipt, message: text })
  const follow = '核对当前需求文档是否已经覆盖离线交付，只读检查即可。'
  await h.turn(resumed, JSON.stringify({ goals: [1], edit }), ...pick(draft(bad)),
    JSON.stringify({ ...JSON.parse(approved), edit }), draft(follow), approved)
  const feedback = JSON.parse(h.calls[4].text).复核反馈
  assert.equal(feedback[0].code, 'unverified-edit')
  assert.equal(h.route().text, follow)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [follow])
})
