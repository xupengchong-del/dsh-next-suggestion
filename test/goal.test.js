import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_OFF } from '../lib/shared.js'
import { COMPLETION_QUESTION, READ_ONLY, isGenerated, taskProgress } from '../lib/intent.js'
import { assistant, automatic, host, human, message, plan, pick, tool, approved, manual, rejection } from './support/host.js'

const request = '导出全部订单，逐笔核对金额。'
const objective = '实现订单导出'
const evidence = '实际只导出了第一页订单'
const follow = '导出结果只覆盖第一页，请按原要求核对完整订单和金额。'
const proof = '实际导出全部订单且逐笔金额一致'
const insight = pick(JSON.stringify({ action: 'insight', goal: 1, evidence, message: follow }))
const classify = JSON.stringify({ goals: [1] })
const finish = JSON.stringify({ action: 'finish', goal: 1, checks: [{ goal: 1, requirement: request, evidence: proof }] })
const active = { id: 'current', revision: 1, objective, phase: 'active', maxGoalRounds: 20 }
const complete = { ...active, revision: 2, phase: 'complete' }
const blocked = { ...complete, phase: 'blocked', blockedReason: { code: 'model-reported', message: '发布仍需用户授权' } }
const lastRound = { ...active, maxGoalRounds: 1 }
const exhausted = { ...blocked, maxGoalRounds: 1, blockedReason: { code: 'round-limit', message: '达到原生上限' } }
const context = call => JSON.parse(call.text.split('\n待审内容\n')[0])
const delay = 5000

function timeline(h) {
  const events = []
  let visible = []
  let turn = 0
  const add = (type, data, surfaceOp) => {
    const event = { type, data, seq: events.length, surfaceOp }
    events.push(event)
    h.session.seq = events.length
    if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') visible.push(data.message ?? data)
    if (type === 'goal/change') h.values.goal = { goal: data.goal, roundsStarted: data.roundsStarted }
    h.emit('session/event', h.session, event)
  }
  const input = data => add('user/message', data, 'append')
  const begin = data => {
    add('turn/start', { turn: ++turn })
    input(data)
  }
  const change = (operation, goal) => add('goal/change', { operation, goal, roundsStarted: turn - 1 })
  const result = (name, text, error = false, args) => {
    const [call, reply] = tool(text, { name, id: String(events.length), error, args })
    add('assistant/message', { message: call }, 'append')
    add('tool/result', { message: reply }, 'append')
  }
  const end = (text, kind = 'completed') => {
    add('assistant/message', { message: assistant(text) }, 'append')
    add('turn/end', { turn, reason: { kind } })
  }
  const compact = () => {
    visible = []
    add('user/message', message('user', '摘要不得变成要求', 'compact-checkpoint'),
      { op: 'replace', startSeq: 1, endSeq: events.length - 1 })
  }
  const round = (revision = active.revision) => begin({ ...message('user', '自动继续目标', 'goal'), source: { kind: 'goal', goalId: active.id, revision, round: turn } })
  h.session.readEvents = async (from, to) => events.slice(from, to)
  h.session.deriveMessages = () => visible
  const generate = async (...answers) => {
    h.respond(...answers)
    await h.tick(500)
  }
  return { add, begin, change, result, end, compact, round, input, generate, events }
}

function closeGoal(log, goal = complete, output = evidence, afterCreate) {
  log.begin(human(request))
  log.change('create', { ...active, maxGoalRounds: goal.maxGoalRounds })
  afterCreate?.()
  if (output) log.result('bash', output)
  log.end('导出模块实现完毕。')
  log.round()
  log.result('get_goal', objective)
  log.change(goal.phase === 'blocked' ? 'block' : 'complete', goal)
  log.result('update_goal', '状态更新成功')
  log.input(message('user', '请结束本轮，不要再调用工具。', 'tool-goal'))
  log.end('已全部完成。')
}

const gapRequest = '查看这个项目的要求，看这个项目还有什么缺口'
const auditRequest = gapRequest + '。这次只列清单，不动代码。'
const readGoal = { ...complete, objective: '只读核对项目要求与实际交付' }
const edit = { goal: 1, evidence: '开发完整的导出功能' }
const withEdit = JSON.stringify({ goals: [1], edit })
const gap = JSON.stringify({ action: 'gap' })

const resume = '接着做刚讨论的那项工作。'
const continuation = { goals: [], continuation: 1, edit: null }
const readOnlyChoice = JSON.stringify({ ...JSON.parse(insight[1]), edit: null })
function afterShortRequest(h, { author = resume, create = true, later } = {}) {
  const log = timeline(h)
  log.begin(human(author))
  if (create) log.change('create', active)
  log.change('complete', complete)
  log.end('已实现。')
  log.begin(later ? human(later) : automatic('请核对进展。'))
  log.compact()
  log.result('bash', evidence)
  log.end('导出检查已结束。')
  return log
}

test('新目标只留下指代性原话时，保留同一范围的工具疑点，独立复核只读全文，不把指代存成目标', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = afterShortRequest(h)
  await log.generate(JSON.stringify(continuation), insight[0], readOnlyChoice, approved)
  const [intent, planCall, select, review] = h.calls
  assert.equal(h.calls.length, 4)
  assert.deepEqual(Object.keys(context(intent)), ['用户原话'])
  assert.equal(context(intent).用户原话[0].text, resume)
  for (const call of [planCall, select, review]) {
    const data = context(call)
    assert.equal(data.已结束目标参考, objective)
    assert.equal(data.独立识别的项目目标.continuation, 1)
    assert.equal(data.独立识别的项目目标.editGoal, null)
    assert.deepEqual(data.独立识别的项目目标.goals, [])
  }
  const candidate = JSON.parse(review.text.split('\n待审内容\n')[1])
  assert.equal(candidate.source.excerpt, evidence)
  assert.equal(candidate.goal, resume)
  assert.ok(candidate.text.includes(follow) && candidate.text.endsWith(READ_ONLY))
  assert.deepEqual(h.projects.get(h.session.id).goals, [])
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [candidate.text])
})

for (const [label, fields, options] of [
  ['没有指代', { continuation: undefined }],
  ['编号越界', { continuation: 2 }],
  ['分类同时声称授权', { edit: { goal: 1, evidence: resume } }],
  ['还有限制', { limits: [1] }],
  ['没有同轮创建事件', {}, { create: false }],
  ['结案后用户另有输入', {}, { later: '先别改。' }],
]) {
  test('空目标不会进入无解的引用改写或扩展到全项目：' + label, async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = afterShortRequest(h, options)
    await log.generate(JSON.stringify({ ...continuation, ...fields }), insight[0])
    assert.equal(h.calls.length, 2)
    assert.equal(h.route().reason, 'uncertain-goal')
    assert.equal(h.route().text, taskProgress([]))
    assert.ok(h.route().text.endsWith(READ_ONLY))
    assert.equal(isGenerated('user', h.route().text), true)
    assert.notEqual(taskProgress([h.route().text]), h.route().text)
  })
}

test('空目标的延续核查不能只引助手自述或把未复核的建议自动送出', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = afterShortRequest(h)
  const answer = '导出检查已结束。'
  const invalid = JSON.stringify({ action: 'insight', issues: [{ goal: 1, evidence: answer, question: follow }] })
  await log.generate(JSON.stringify(continuation), invalid, readOnlyChoice, gap)
  assert.equal(context(h.calls[2]).候选校验[0].code, 'missing-evidence')
  assert.equal(context(h.calls[3]).复核反馈[0].code, 'missing-evidence')
  await h.tick(delay)
  assert.deepEqual(h.sent.map(item => item.content[0].text), [taskProgress([])])
})

test('延续关联不足时复核可以否决，不能按整项目扩大任务', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = afterShortRequest(h)
  await log.generate(JSON.stringify(continuation), insight[0], readOnlyChoice, rejection('引用与已结束目标无关。'), gap)
  assert.equal(context(h.calls[4]).复核反馈[0].reason, '引用与已结束目标无关。')
  await h.tick(delay)
  assert.deepEqual(h.sent.map(item => item.content[0].text), [taskProgress([])])
})

test('复核引用延续原话批准修改仍不生效，改写只能保持只读', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = afterShortRequest(h)
  const bad = JSON.stringify({ ...JSON.parse(approved), edit: { goal: 1, evidence: resume } })
  await log.generate(JSON.stringify(continuation), insight[0], readOnlyChoice, bad, gap)
  assert.equal(context(h.calls[4]).复核反馈[0].code, 'unverified-edit')
  assert.equal(h.route().text, taskProgress([]))
})

test('空目标仍先判断用户停止，不催进度', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = afterShortRequest(h, { later: '暂停一下。' })
  await log.generate(JSON.stringify({ goals: [] }), JSON.stringify({ action: 'idle', stopReason: 'user-stop' }))
  await h.tick(delay)
  assert.equal(h.route().text, '')
  assert.equal(h.sent.length, 0)
})

test('指代不能作为修改授权，改写和结案均不能绕过只读限制', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = afterShortRequest(h)
  const choice = JSON.stringify({ ...JSON.parse(insight[1]), edit: { goal: 1, evidence: resume } })
  await log.generate(JSON.stringify(continuation), insight[0], choice, gap)
  assert.equal(context(h.calls.at(-1)).复核反馈[0].code, 'unverified-edit')
  assert.equal(h.route().text, taskProgress([]))
  log.begin(automatic(h.route().text))
  log.result('bash', proof)
  log.end('全部完成了。')
  await log.generate(JSON.stringify(continuation), finish)
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, COMPLETION_QUESTION)
  assert.ok(h.route().text.endsWith(READ_ONLY))
})

function auditOnly(log, original = auditRequest) {
  log.begin(human(original))
  log.change('create', { ...active, objective: readGoal.objective })
  log.end('已列出缺口。')
  log.round()
  log.change('complete', readGoal)
  log.end('审查结束。')
}

test('只读目标结案后连续自动轮超时，保留原约束，不能由缺口问句引入修改指令', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  auditOnly(log)
  const late = Promise.withResolvers()
  await log.generate(classify, late.promise)
  await h.tick(60000)
  assert.equal(h.route().reason, 'decision-timeout')
  await h.tick(delay)
  const first = h.sent[0].content[0].text
  assert.match(first, /只读核查/)
  assert.doesNotMatch(first, /直接修复/)
  log.begin(automatic(first))
  log.compact()
  log.end('已做过修改。')
  await log.generate(gap)
  const data = context(h.calls.at(-1))
  assert.equal(data.已结束目标参考, readGoal.objective)
  assert.deepEqual(data.用户原话.map(row => row.text), [auditRequest])
  await h.tick(delay)
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1].content[0].text, /只读核查/)
  assert.notEqual(h.sent[1].content[0].text, first)
})

const gapEdit = { goal: 1, evidence: gapRequest }
const gapIntent = JSON.stringify({ goals: [1], edit: gapEdit })

test('UI 会话查项目缺口，即使助手创建只读目标，结案后仍按用户原话推进修复，用户随后可叫停修改', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  auditOnly(log, gapRequest)
  await log.generate(gapIntent, gap)
  const first = h.route().text
  assert.match(first, /查项目缺口.*修复.*回归验证/)
  assert.ok(!first.includes('仅限审查'))
  assert.deepEqual(context(h.calls[0]).用户原话.map(r => r.text), [gapRequest])
  assert.equal(context(h.calls[1]).原生目标.objective, readGoal.objective)
  assert.equal(context(h.calls[1]).独立识别的项目目标.editGoal, 1)
  await h.tick(delay)
  log.begin(automatic(first))
  log.compact()
  log.end(evidence)
  const repair = '导出结果缺页，请修复并用跨页订单验证。'
  const choice = JSON.stringify({ ...JSON.parse(insight[1]), message: repair, edit: gapEdit })
  await log.generate(insight[0], choice, JSON.stringify({ ...JSON.parse(approved), edit: gapEdit }))
  assert.equal(context(h.calls[2]).已结束目标参考, readGoal.objective)
  assert.equal(h.calls.length, 5)
  for (const call of h.calls) assert.match(call.system, /查项目缺口.*修复.*回归验证/)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [first, repair])
  log.begin(human('接下来只能汇报，保留代码原状。'))
  log.end('已停止改动。')
  await log.generate(JSON.stringify({ goals: [1], limits: [2], edit: null }), gap)
  assert.match(h.route().text, /只读核查/)
  assert.doesNotMatch(h.route().text, /修复/)
})

for (const stage of ['classify', 'plan']) {
  test('UI 自动轮在 ' + stage + ' 超时时交回主会话核对原话，查缺口仍可修复，保留用户禁改条件', async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = timeline(h)
    auditOnly(log, gapRequest)
    const late = Promise.withResolvers()
    await log.generate(...(stage === 'classify' ? [] : [gapIntent]), late.promise)
    await h.tick(60000)
    assert.equal(h.route().reason, 'decision-timeout')
    late.resolve(gap)
    await h.tick(delay)
    const sent = h.sent[0].content[0].text
    assert.match(sent, /核对我本人的原话.*查项目缺口.*修复.*回归验证/)
    assert.match(sent, /明确.*限制/)
    assert.match(sent, /只读核查/)
    assert.equal(h.sent.length, 1)
  })
}

test('用户明示不改，选择与复核都误将修改文案标成只读时，不把原始指令直接交给会话', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  auditOnly(log)
  log.begin(automatic('继续核查。'))
  log.end(evidence)
  const wrong = '请修改导出分页并验证。'
  const selection = JSON.stringify({ ...JSON.parse(insight[1]), message: wrong, edit: null })
  await log.generate(JSON.stringify({ goals: [1], limits: [1], edit: null }), insight[0], selection, approved)
  const reviewed = JSON.parse(h.calls.at(-1).text.split('\n待审内容\n')[1])
  assert.ok(reviewed.text.includes('「' + wrong + '」'))
  assert.match(reviewed.text, /只读核查.*不修改/)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [reviewed.text])
})

test('明确开发授权可随原话复用，真实用户收窄范围后取消，不在磁盘存储授权', async t => {
  const h = await host(t)
  const log = timeline(h)
  log.begin(human(edit.evidence))
  log.change('create', active)
  log.end('已检查。')
  log.round()
  log.change('complete', complete)
  log.end('声明完成。')
  await log.generate(withEdit, gap)
  assert.match(h.route().text, /直接修复/)
  assert.equal(h.projects.get(h.session.id).editSeq, undefined)
  log.begin(automatic(h.route().text))
  log.end('已复测。')
  await log.generate(gap)
  assert.match(h.route().text, /直接修复/)
  log.begin(human('接下来只看报告。'))
  log.end('看过了。')
  await log.generate(JSON.stringify({ goals: [2], limits: [2], edit: null }), gap)
  assert.equal(context(h.calls.at(-1)).已结束目标参考, undefined)
  assert.match(h.route().text, /只读核查/)
})

test('复核即使批准，不能用自动提示、助手或复核自述补充修改授权', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  auditOnly(log)
  log.begin(automatic('请开发完整的导出功能。'))
  log.end(evidence)
  const badReview = JSON.stringify({ ...JSON.parse(approved), edit })
  const proposed = pick(JSON.stringify({ action: 'insight', goal: 1, evidence, message: '修复导出分页问题。' }))
  await log.generate(withEdit, ...proposed, badReview, gap)
  assert.equal(context(h.calls.at(-1)).复核反馈[0].code, 'unverified-edit')
  await h.tick(delay)
  assert.match(h.sent[0].content[0].text, /只读核查/)
})

test('主会话自报完成后独立核查，跨轮恢复原话、执行结果和子任务，不让目标工具充当证据', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  const run = { id: 'child', parentSessionId: h.session.id, runId: 'inspection' }
  closeGoal(log, complete, evidence, () => {
    h.emit('subagent/start', run)
    h.emit('subagent/end', { ...run, stopReason: 'completed', lastAssistantMessage: assistant('复核发现分页遗漏。').content })
  })
  await log.generate(classify, ...insight, approved)
  assert.equal(h.calls.length, 4)
  assert.deepEqual(context(h.calls[0]).用户原话.map(row => row.text), [request])
  for (const call of h.calls.slice(1)) {
    const data = context(call)
    assert.equal(data.原生目标.phase, 'complete')
    assert.equal(data.原生目标.objective, objective)
    assert.equal(data.本轮答复, '已全部完成。')
    assert.deepEqual(data.本轮工具证据.map(e => e.result), [evidence])
    assert.equal(data.子任务结果[0].result, '复核发现分页遗漏。')
    assert.ok(!call.text.includes('请结束本轮'))
    assert.deepEqual(data.本轮原话编号, [])
  }
  assert.equal(h.route().text, follow)
  assert.equal(h.route().reason, 'audit-complete')
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [follow])
  h.emit('session/event', h.session, log.events.at(-1))
  await h.tick(delay)
  assert.equal(h.sent.length, 1)
})

test('完成证据逐项可定位且通过复核才进入固定确认，下一轮明确完成后不循环', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log, complete, proof)
  await log.generate(classify, finish, approved)
  const proposal = JSON.parse(h.calls.at(-1).text.split('\n待审内容\n')[1])
  const { source } = proposal.checks[0]
  assert.equal(source.excerpt, proof)
  assert.equal(log.events[source.seq].data.message.content[0].text.slice(source.offset), proof)
  assert.equal(h.route().text, COMPLETION_QUESTION)
  await h.tick(delay)
  log.begin(automatic(COMPLETION_QUESTION))
  log.end('完成')
  await log.generate()
  assert.equal(h.route().kind, 'complete')
  await h.tick(delay)
  assert.equal(h.sent.length, 1)
})

for (const [title, candidate, output] of [
  ['没有映射', plan('finish'), proof],
  ['编造证据', finish, evidence],
  ['只引用目标工具', JSON.stringify({ ...JSON.parse(finish), checks: [{ goal: 1, requirement: request, evidence: '状态更新成功' }] }), null],
]) {
  test('原生目标不得凭声明收尾 — ' + title, async t => {
    const h = await host(t)
    const log = timeline(h)
    closeGoal(log, complete, output)
    await log.generate(classify, candidate, plan('nudge'))
    assert.equal(context(h.calls[2]).复核反馈[0].code, 'unverified-completion')
    assert.equal(h.route().kind, 'nudge')
    assert.notEqual(h.route().text, COMPLETION_QUESTION)
  })
}

test('模型报告阻塞时，只续发经独立复核的其他可做事项', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log, blocked)
  await log.generate(classify, ...insight, approved)
  assert.deepEqual(context(h.calls[1]).原生目标.blockedReason, blocked.blockedReason)
  await h.tick(delay)
  assert.equal(h.sent[0].content[0].text, follow)
})

for (const [label, answers] of [
  ['没有独立工作', [plan('blocked'), approved]],
  ['仅有宽泛催促', [plan('nudge')]],
  ['复核否决且未能重写', [...insight, rejection('依赖未获批准的发布。'), plan('nudge')]],
]) {
  test('阻塞后不得绕过授权 — ' + label, async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = timeline(h)
    closeGoal(log, blocked)
    await log.generate(classify, ...answers)
    assert.equal(h.route().kind, 'blocked')
    await h.tick(delay)
    assert.equal(h.sent.length, 0)
  })
}

for (const goal of [active, { ...active, phase: 'paused' }, { ...blocked, blockedReason: { code: 'other', message: '其他阻塞' } }]) {
  test('保留原生接管 — ' + (goal.blockedReason?.code ?? goal.phase), async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = timeline(h)
    log.begin(human(request))
    log.change('create', goal)
    log.end('正在推进。')
    await log.generate()
    assert.equal(h.route().kind, 'native')
    assert.equal(h.route().reason, 'native-' + goal.phase)
    assert.equal(h.calls.length, 0)
    assert.equal(h.sent.length, 0)
  })
}

test('发送前目标版本变化且事件未到达时也撤销', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log)
  await log.generate(classify, ...insight, approved)
  assert.equal(h.route().autoSendPending, true)
  h.values.goal.goal = { ...complete, revision: complete.revision + 1 }
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().text, '')
})

test('原生目标暂停再恢复，自动轮压缩仍能核对原始用户需求和跨轮证据', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  log.begin(human(request))
  log.change('create', active)
  log.result('bash', evidence)
  log.end('导出进行中。')
  log.change('pause', { ...active, phase: 'paused', revision: 2 })
  await log.generate()
  assert.equal(h.calls.length, 0)
  log.change('resume', { ...active, revision: 3 })
  log.round(3)
  log.compact()
  log.change('complete', { ...complete, revision: 4 })
  log.end('已完成。')
  await log.generate(classify, ...insight, approved)
  const data = context(h.calls[1])
  assert.equal(data.上下文经过压缩, true)
  assert.deepEqual(data.用户原话.map(row => row.text), [request])
  assert.deepEqual(data.本轮工具证据.map(row => row.result), [evidence])
  assert.equal(h.route().text, follow)
})

test('创建新目标不带入旧授权、子任务及交付证据', async t => {
  const h = await host(t)
  const log = timeline(h)
  const old = { ...active, id: 'old', objective: '旧工作' }
  log.begin(human('旧任务的授权'))
  log.change('create', old)
  log.input({ ...human('旧报告'), source: { kind: 'subagent-settled', senderSessionId: 'old-child', stopReason: 'completed' } })
  log.result('bash', proof)
  log.change('complete', { ...old, phase: complete.phase, revision: 2 })
  log.end('旧结论')
  log.change('clear', undefined)
  closeGoal(log)
  await log.generate(classify, ...insight, approved)
  const data = context(h.calls[1])
  assert.deepEqual(data.用户原话.map(row => row.text), [request])
  assert.equal(data.子任务结果, undefined)
  assert.deepEqual(data.本轮工具证据.map(row => row.result), [evidence])
  assert.equal(data.最近各轮.some(row => row.reply.includes('旧结论')), false)
})

test('原生目标跨过中止轮不能凭后续自动输入恢复已中断的工作', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  log.begin(human(request))
  log.change('create', active)
  log.result('bash', proof)
  log.end('已中止。', 'aborted')
  log.round()
  log.change('complete', complete)
  log.end('完成。')
  await h.tick(delay)
  assert.equal(h.route().kind, 'idle')
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('项目有两项独立目标时，遗漏第二项须带原因重写，再独立复核', async t => {
  const h = await host(t)
  const log = timeline(h)
  closeGoal(log, complete, proof, () => log.input(human('另外核对退款额。')))
  const rewrite = JSON.stringify({ action: 'insight', goal: 2, evidence: proof, message: '请核对退款额是否也逐笔经过验证。' })
  await log.generate(JSON.stringify({ goals: [1, 2] }), finish, rewrite, approved)
  assert.equal(context(h.calls[2]).复核反馈[0].code, 'unverified-completion')
  assert.equal(h.route().text, JSON.parse(rewrite).message)
  assert.equal(context(h.calls[3]).复核反馈, undefined)
})

test('引用裁剪后的末尾证据仍指向真实事件，持久记录不包含工具原文', async t => {
  const h = await host(t)
  const log = timeline(h)
  const prefix = '甲👩'.repeat(1200)
  closeGoal(log, complete, prefix + proof)
  const candidate = JSON.parse(finish)
  candidate.project = { verified: [{ goal: 1, evidence: proof }] }
  await log.generate(classify, JSON.stringify(candidate), approved)
  const saved = h.projects.get(h.session.id)
  assert.equal(saved.verified.length, 1)
  const { seq, offset, length } = saved.verified[0]
  assert.equal(offset, prefix.length)
  assert.equal(log.events[seq].data.message.content[0].text.slice(offset, offset + length), proof)
  assert.equal(JSON.stringify(saved).includes(proof), false)
})

test('完成复核否决时不能靠自述收尾，保留疑点交给重写', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log, complete, proof)
  const keep = '检查验证是否只覆盖了部分订单。'
  const rewrite = JSON.stringify({ action: 'insight', goal: 1, evidence: proof, message: keep })
  await log.generate(classify, finish, rejection('验证缺少范围说明。', keep), rewrite, approved)
  assert.equal(context(h.calls[3]).保留疑点, keep)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [keep])
})

test('关闭单会话自动发送时，完成审查仍保留手动建议', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 204)
  closeGoal(log)
  await log.generate(classify, ...insight, approved)
  await h.tick(delay)
  assert.equal(h.route().text, follow)
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.sent.length, 0)
})

test('达到原生轮次上限仍审查完成声明，不改目标且允许复核后续发', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log, { ...complete, maxGoalRounds: 1 })
  await log.generate(classify, ...insight, approved)
  assert.equal(h.route().reason, 'audit-complete')
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [follow])
  assert.equal(h.values.goal.goal.maxGoalRounds, 1)
})

function reachLimit(h) {
  const log = timeline(h)
  log.begin(human(request))
  log.change('create', lastRound)
  log.result('bash', evidence)
  log.end('导出模块正在开发。')
  log.round()
  h.values.goal.roundsStarted = lastRound.maxGoalRounds
  log.end('还有工作要核实。')
  return log
}

for (const timing of ['仍是 active', '轮末事件之后', '待发送期间']) {
  test('原生轮次用完后继续核对，整轮只发送一次 — ' + timing, async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = reachLimit(h)
    if (timing === '轮末事件之后') log.change('block', exhausted)
    await log.generate(classify, ...insight, approved)
    assert.equal(h.route().autoSendPending, true)
    if (timing === '待发送期间') {
      log.change('block', exhausted)
      assert.equal(h.route().autoSendPending, false)
      await log.generate(classify, ...insight, approved)
    }
    assert.equal(h.route().reason, 'audit-round-limit')
    const data = context(h.calls.at(-1))
    assert.deepEqual(data.用户原话.map(row => row.text), [request])
    assert.deepEqual(data.本轮工具证据.map(row => row.result), [evidence])
    assert.equal(data.原生目标.roundsStarted, 1)
    await h.tick(delay)
    assert.deepEqual(h.sent.map(row => row.content[0].text), [follow])
    assert.equal(h.values.goal.goal.maxGoalRounds, 1)
  })
}

test('原生轮次用完可催进度，后续完成确认回复正常停止', async t => {
  const h = await host(t, { sessionAutoSend: true, progressOnly: true })
  const log = reachLimit(h)
  log.change('block', exhausted)
  await log.generate(classify, plan('nudge'), approved)
  assert.equal(h.route().kind, 'nudge')
  await h.tick(delay)
  assert.equal(h.sent.length, 1)
  log.begin(automatic(COMPLETION_QUESTION))
  log.end('完成')
  await log.generate()
  assert.equal(h.route().kind, 'complete')
  await h.tick(delay)
  assert.equal(h.sent.length, 1)
})

test('最后一轮仍尊重暂停', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = reachLimit(h)
  log.change('pause', { ...lastRound, phase: 'paused', revision: 2 })
  await h.tick(delay)
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('最后一轮的授权阻塞不能降级为普通催进度', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log, { ...blocked, maxGoalRounds: 1 })
  await log.generate(classify, plan('nudge'))
  assert.equal(h.route().kind, 'blocked')
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

for (const off of [false, true]) {
  test('已' + (off ? '撤销' : '投递') + '后补到的原生轮次限制不会补发', async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = reachLimit(h)
    await log.generate(classify, ...insight, approved)
    if (off) h.route(h.route().seq)
    await h.tick(delay)
    log.change('block', exhausted)
    await h.tick(delay)
    assert.equal(h.sent.length, off ? 0 : 1)
    assert.equal(h.calls.length, 4)
  })
}

test('模型报告阻塞后只允许手动的建议不能自动降级成催促', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  closeGoal(log, blocked)
  await log.generate(classify, ...insight, manual)
  await h.tick(delay)
  assert.equal(h.route().text, follow)
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.sent.length, 0)
})

for (const [title, change] of [
  ['只催进度', h => h.update({ progressOnly: true })],
  ['待办变化', h => { h.values.todos = [{ status: 'pending', content: '核对发布条件' }] }],
  ['阻塞原因变化', h => { h.values.goal.goal = { ...blocked, blockedReason: { ...blocked.blockedReason, message: '无法取得订单' } } }],
]) {
  test('阻塞期间投递前取消 — ' + title, async t => {
    const h = await host(t, { sessionAutoSend: true })
    const log = timeline(h)
    closeGoal(log, blocked)
    await log.generate(classify, ...insight, approved)
    change(h)
    await h.tick(delay)
    assert.equal(h.sent.length, 0)
    assert.equal(h.route().text, '')
  })
}

test('长目标保留中段未解决的失败原文，恢复的失败不再阻止复核', async t => {
  const h = await host(t)
  const log = timeline(h)
  const error = '金额核对失败，导出少了部分订单。'
  const repeated = { command: 'validate' }
  closeGoal(log, complete, proof, () => {
    for (let i = 0; i < 100; i++) {
      if (i === 50) {
        log.result('bash', error, true, { command: 'export' })
        log.result('bash', '连接超时', true, repeated)
        log.result('bash', '已重新连接', false, repeated)
      }
      log.result('bash', '中间检查'.repeat(400))
    }
  })
  await log.generate(classify, finish, plan('nudge'))
  const data = context(h.calls[1])
  assert.equal(data.本轮记录.failures, 1)
  assert.ok(data.本轮记录.omitted > 0)
  assert.ok(data.本轮工具证据.some(row => row.failed && row.result === error))
  assert.equal(context(h.calls[2]).复核反馈[0].code, 'unverified-completion')
})

test('缺少配对的返回不能作为完成证据', async t => {
  const h = await host(t)
  const log = timeline(h)
  closeGoal(log, complete, proof, () => {
    const [, reply] = tool('无法匹配的工具返回')
    log.add('tool/result', { message: reply }, 'append')
  })
  await log.generate(classify, finish, plan('nudge'))
  const data = context(h.calls[1])
  assert.equal(data.本轮记录.missing, 1)
  assert.equal(context(h.calls[2]).复核反馈[0].code, 'unverified-completion')
})

const jobId = 'bash-goal'
const started = 'started background job ' + jobId
const settled = 'job/settled'
const success = { jobId, status: 'completed', detail: 'exit code: 0' }
const nonzero = { ...success, detail: 'exit code: 1' }
const readJob = log => log.result('job_output', proof + '\n[status: completed, exit code: 0]', false, { job_id: jobId })

for (const [name, event, output, failures, pending] of [
  ['无输出的成功只解除等待', success, false, 0, 0],
  ['后台失败即使没有再读取也不能遗漏', nonzero, false, 1, 0],
  ['非零退出优先于矛盾的成功文本', nonzero, true, 1, 0],
  ['其他任务的结束事件不能代为解除等待', { ...success, jobId: 'bash-else' }, false, 0, 1],
]) {
  test('目标审查核对宿主结束事件 ' + name, async t => {
    const h = await host(t)
    const log = timeline(h)
    closeGoal(log, complete, null, () => {
      log.result('bash', started)
      log.add(settled, event)
      if (output) readJob(log)
    })
    await log.generate(classify, finish, plan('nudge'))
    const data = context(h.calls[1])
    assert.equal(data.本轮记录.results, 0)
    assert.equal(data.本轮记录.pending, pending)
    assert.equal(data.本轮记录.failures, failures)
    assert.equal(data.本轮工具证据.some(row => !row.failed), false)
    assert.equal(context(h.calls[2]).复核反馈[0].code, 'unverified-completion')
  })
}

test('同一目标跨轮取回后台执行结果，用原始输出事件定位验收证据', async t => {
  const h = await host(t)
  const log = timeline(h)
  log.begin(human(request))
  log.change('create', active)
  const command = { command: 'check-export', run_in_background: true }
  log.result('bash', started, false, command)
  log.end('等待核对。')
  log.add(settled, success)
  log.round()
  readJob(log)
  log.change('complete', complete)
  log.end('已核对。')
  await log.generate(classify, finish, approved)
  for (const call of h.calls.slice(1)) {
    const data = context(call)
    assert.equal(data.本轮记录.pending, 0)
    assert.equal(data.本轮记录.results, 1)
    const [row] = data.本轮工具证据
    assert.deepEqual(JSON.parse(row.launch), command)
    assert.equal(row.result, proof)
    assert.equal(row.turn, 2)
    assert.ok(log.events[row.seq].data.message.content[0].text.startsWith(proof))
  }
  assert.equal(h.route().text, COMPLETION_QUESTION)
})

test('意图模型误把审查原话标为修改授权，判断超时只催进度，下一轮重新识别授权', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const log = timeline(h)
  auditOnly(log)
  // 引文位置真实但语义分类错误，不能在后续判断未完成时直接要求改动。
  const mistaken = JSON.stringify({ goals: [1], edit: { goal: 1, evidence: auditRequest } })
  const pending = Promise.withResolvers()
  await log.generate(mistaken, pending.promise)
  await h.tick(60000)
  assert.equal(h.route().reason, 'decision-timeout')
  pending.resolve(gap)
  await h.tick(delay)
  const sent = h.sent[0].content[0].text
  assert.match(sent, /只读核查/)
  assert.doesNotMatch(sent, /直接修复/)
  log.begin(automatic(sent))
  log.end('已复核。')
  await log.generate(classify, gap)
  assert.deepEqual(Object.keys(context(h.calls.at(-2))), ['用户原话'])
  assert.equal(context(h.calls.at(-1)).独立识别的项目目标.editGoal, null)
  assert.match(h.route().text, /只读核查/)
})
