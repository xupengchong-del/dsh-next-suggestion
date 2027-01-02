import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPLETION_QUESTION, READ_ONLY, RECHECK_SCOPE } from '../lib/intent.js'
import { SESSION_OFF } from '../lib/shared.js'
import { approved, assistant, automatic, host, human, pick, plan, project, rejection } from './support/host.js'

const auto = { sessionAutoSend: true }
const delay = 5000
const budget = 60000
const reply = '我已经核对完当前报告。'
const exchange = [...project, automatic('核对报告。'), assistant(reply)]
const candidate = '核实报告是否覆盖实际导出操作。'
const insight = pick(JSON.stringify({ action: 'insight', goal: 1, evidence: reply, message: candidate }))
const denied = rejection('缺少使用场景依据。', '导出操作是否覆盖完整。')
const gap = JSON.stringify({ action: 'gap' })
const pauses = ['user-stop', 'no-project'].map(stopReason => JSON.stringify({ action: 'idle', stopReason }))

function assertRepair(text) {
  assert.match(text, /原有授权.*直接修复.*回归验证.*修完再汇报/)
}

function assertReadOnly(text) {
  assert.ok(text.includes(READ_ONLY))
  assert.doesNotMatch(text, /修复/)
}

function assertGap(h, scope = RECHECK_SCOPE) {
  const row = h.route()
  assert.equal(row.kind, 'nudge')
  assert.match(row.text, /整个项目.*缺口.*？/)
  assert.ok(row.text.endsWith(scope), row.text)
  if (scope === READ_ONLY) assertReadOnly(row.text)
  assert.ok(!row.text.includes(candidate))
  return row.text
}

for (const [label, outputs] of [
  ['没有可靠疑点', [gap]],
  ['自动轮只返回 idle', [plan('idle')]],
  ['比较后无合适候选', [insight[0], gap]],
  ['复核后无法重写', [...insight, denied, gap]],
  ['综合后仍无可发内容', [...insight, denied, '{}', '{}', gap]],
  ['选择阶段把无发现误判为空闲', [insight[0], plan('idle')]],
  ['无文案的通用催促', ['{"action":"nudge"}']],
]) {
  test('无可靠具体建议时自动询问整个项目缺口 — ' + label, async t => {
    const h = await host(t, { ...auto })
    await h.turn(exchange, ...outputs)
    const text = assertGap(h)
    await h.tick(delay)
    assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
    assert.equal(h.calls.length, outputs.length)
  })
}

test('模型在普通用户轮明确没有建议也回看整个项目', async t => {
  const h = await host(t, { ...auto })
  await h.turn(project, gap)
  const text = assertGap(h)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
})

const projectCheck = '对照设计和实现，看看还有哪些地方没有做到位。'
const checkedGoal = { goal: 1, evidence: projectCheck }

test('首轮没有历史分类也能依据用户查缺口的原话返回修复提示', async t => {
  const h = await host(t, { ...auto })
  await h.turn([human(projectCheck), assistant(reply)], JSON.stringify({ action: 'gap', edit: checkedGoal }))
  const text = h.route().text
  assertRepair(text)
  assert.match(text, /查项目缺口/)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
})

test('用户明示不改时，首次判断的空授权只允许核查', async t => {
  const h = await host(t, { ...auto })
  const task = human('核对实现与要求的差距，只交给我一份清单，保持工作区原样。')
  await h.turn([task, assistant(reply)], JSON.stringify({ action: 'gap', edit: null }))
  assertReadOnly(h.route().text)
})

test('缺口任务只有早期许可，后面另有用户限制时，首轮不能按旧引文直接要求修改', async t => {
  const h = await host(t, { ...auto })
  const restriction = human('我得先看报告，等我确认再动。')
  await h.turn([human(projectCheck), restriction, assistant(reply)], JSON.stringify({ action: 'gap', edit: checkedGoal }))
  const text = assertGap(h, READ_ONLY)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
})

test('旧版带修复要求的自动追问被手动采纳时仍不能成为修改依据', async t => {
  const h = await host(t)
  const old = '对照我最初的目标和后续要求，整个项目还有哪些缺口？请逐项核对实际交付。在原有授权内，查实问题就直接修复并回归验证，修完再汇报改动和验证结果。仅限审查的任务保持只读。'
  await h.turn([human(projectCheck), human(old), assistant(reply)], gap)
  const input = JSON.parse(h.calls[0].text)
  assert.deepEqual(input.用户原话.map(row => row.text), [projectCheck])
  assert.deepEqual(input.近期建议, [old])
  assert.ok(!assertGap(h).startsWith('对照我最初'))
})

test('相邻两轮换角度检查整个项目，提问不变为新授权', async t => {
  const h = await host(t, { ...auto })
  await h.turn(exchange, gap)
  const first = assertGap(h)
  await h.tick(delay)
  await h.turn([...exchange, automatic(first), assistant('本轮暂未找到。')], gap)
  const second = assertGap(h)
  assert.notEqual(first, second)
  assert.deepEqual(JSON.parse(h.calls.at(-1).text).用户原话.map(x => x.text), [project[0].content[0].text])
  await h.tick(delay)
  assert.equal(h.sent.length, 2)
})

test('两次项目复查之间穿插具体跟进，第二次仍要换角度', async t => {
  const h = await host(t)
  await h.turn(exchange, gap)
  const first = assertGap(h)
  const next = [...exchange, automatic(first), assistant(reply), automatic(candidate), assistant(reply)]
  await h.turn(next, gap)
  assert.notEqual(assertGap(h), first)
})

test('真实停止、非项目对话和明确完成都不会被兜底覆盖', async t => {
  const h = await host(t, { ...auto })
  for (const output of pauses) {
    await h.turn(exchange, output)
    assert.equal(h.route().kind, 'idle')
    assert.equal(h.route().reason, JSON.parse(output).stopReason)
    await h.tick(delay)
  }
  await h.turn([...project, human('Please pause here.'), assistant('OK')], plan('idle'))
  assert.equal(h.route().kind, 'idle')
  await h.turn([...project, automatic(COMPLETION_QUESTION), assistant('完成')])
  assert.equal(h.route().kind, 'complete')
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

test('重现第14轮等待，60秒时只出缺口问句，迟到的草稿不会再投递', async t => {
  const h = await host(t, { ...auto })
  const late = Promise.withResolvers()
  await h.turn(exchange, late.promise)
  await h.tick(budget - 1)
  assert.equal(h.route().status, 'thinking')
  await h.tick(1)
  const text = assertGap(h)
  assert.equal(h.route().reason, 'decision-timeout')
  assert.equal(h.sent.length, 0)
  await h.tick(delay)
  await h.tick(92590 - budget - delay)
  late.resolve(insight[0])
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
  assert.equal(h.calls.length, 1)
})

test('选择与复核共享剩余时间，迟到的批准不得放行具体建议', async t => {
  const h = await host(t, { ...auto })
  const choice = Promise.withResolvers()
  const approval = Promise.withResolvers()
  await h.turn(exchange, insight[0], choice.promise, approval.promise)
  await h.tick(budget - 2000)
  choice.resolve(insight[1])
  await h.tick(0)
  assert.equal(h.calls.length, 3)
  await h.tick(2000)
  const text = assertGap(h)
  approval.resolve(approved)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
})

test('新用户的消息需要单独判断，不能用自动跟进超时跳过叫停', async t => {
  const h = await host(t, { ...auto })
  const late = Promise.withResolvers()
  await h.turn([...exchange, human('先等等。'), assistant('收到。')], late.promise)
  await h.tick(budget + delay)
  assert.equal(h.route().status, 'thinking')
  late.resolve(pauses[0])
  await h.tick(0)
  await h.tick(delay)
  assert.equal(h.route().kind, 'idle')
  assert.equal(h.sent.length, 0)
})

test('等待子树的时间不计入模型判断时限', async t => {
  const h = await host(t, { ...auto })
  const ready = Promise.withResolvers()
  h.services.subagents = { waitForTreeWork: () => ready.promise }
  await h.turn(exchange, ...insight, approved)
  await h.tick(budget + delay)
  assert.equal(h.calls.length, 0)
  ready.resolve(false)
  await h.tick(0)
  assert.equal(h.route().text, candidate)
  await h.tick(delay)
  assert.equal(h.sent[0].content[0].text, candidate)
})

test('新一轮接管后取消上一轮的超时问句', async t => {
  const h = await host(t, { ...auto })
  const late = Promise.withResolvers()
  await h.turn(exchange, late.promise)
  await h.tick(budget - 10)
  h.fire('turn/start')
  await h.tick(delay)
  late.resolve(gap)
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().text, '')
})

test('超时后仍可关闭会话自动发送，手动建议保留', async t => {
  const h = await host(t, { ...auto })
  const late = Promise.withResolvers()
  await h.turn(exchange, late.promise)
  await h.tick(budget)
  const text = assertGap(h)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 204)
  late.resolve(gap)
  await h.tick(delay)
  assert.equal(h.route().text, text)
  assert.equal(h.sent.length, 0)
})

test('手动模式不抢占长时间复核，不自动投递缺口问题', async t => {
  const h = await host(t)
  const late = Promise.withResolvers()
  await h.turn(exchange, late.promise)
  await h.tick(budget + delay)
  assert.equal(h.route().status, 'thinking')
  late.resolve(gap)
  await h.tick(0)
  assertGap(h)
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

for (const [kind, action] of [['review', 'nudge'], ['independent', 'blocked'], ['focus', 'focus']]) {
  test('没有修改授权的固定提示只要求核查 — ' + kind, async t => {
    const h = await host(t, { ...auto })
    const task = '检查报表导出失败原因'
    if (action === 'focus') h.values.todos = [{ status: 'in_progress', content: task }]
    const messages = action === 'focus' ? [human(task), assistant(reply)] : project
    await h.turn(messages, plan(action), ...(action === 'blocked' ? [] : [approved]))
    assert.equal(h.route().kind, kind)
    const { text } = h.route()
    assertReadOnly(text)
    if (action !== 'blocked') assert.equal(JSON.parse(h.calls.at(-1).text.split('\n待审内容\n')[1]).text, text)
    await h.tick(delay)
    assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
  })
}

for (const action of ['focus', 'nudge']) {
  test('用户原话明确授权，复核确认实际投递的固定提示后继续修复 — ' + action, async t => {
    const h = await host(t, { ...auto })
    const task = '修复报表导出失败'
    const edit = { goal: 1, evidence: task }
    if (action === 'focus') h.values.todos = [{ status: 'in_progress', content: task }]
    await h.turn([human(task), assistant(reply)], JSON.stringify({ ...JSON.parse(plan(action)), edit }),
      JSON.stringify({ ...JSON.parse(approved), edit }))
    const proposal = JSON.parse(h.calls.at(-1).text.split('\n待审内容\n')[1])
    assertRepair(proposal.text)
    await h.tick(delay)
    assert.deepEqual(h.sent.map(row => row.content[0].text), [proposal.text])
  })
}

test('旧复核协议缺少修改范围时不能自动采用具体指令', async t => {
  const h = await host(t, { ...auto })
  const legacy = JSON.stringify({ allowAutoSend: true, reason: '可继续', keep: '' })
  await h.turn(exchange, ...insight, legacy)
  const text = assertGap(h, READ_ONLY)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
})

for (const [label, original, reviewed] of [
  ['仅复核单方认定', null, 1], ['仅选择模型认定', 1, null],
  ['复核引用其他目标', 1, 2], ['生成引用无法定位', 0, 1],
]) {
  test('具体修改须绑定同一条用户授权 — ' + label, async t => {
    const h = await host(t, { ...auto })
    const tasks = ['修复报表导出。', '修复打印界面。']
    const grant = id => id === null ? null : { goal: id || 1, evidence: tasks[id - 1] ?? '不是用户原话' }
    const choice = { ...JSON.parse(insight[1]), edit: grant(original), message: '修复导出分页。' }
    const verdict = { ...JSON.parse(approved), edit: grant(reviewed) }
    await h.turn([...tasks.map(human), assistant(reply)], insight[0], JSON.stringify(choice), JSON.stringify(verdict), gap)
    assert.equal(JSON.parse(h.calls.at(-1).text).复核反馈[0].code, 'unverified-edit')
    const text = assertGap(h, READ_ONLY)
    await h.tick(delay)
    assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
  })
}

test('明确授权开发时，只有排查没有修复的建议经否决后带着原问题重写，再单独复核', async t => {
  const h = await host(t, { ...auto })
  const result = '导出只返回了第一页。'
  const initial = '请再查一遍分页并写一份排查报告。'
  const updated = '请直接修复导出只返回第一页的问题，用跨页数据回归验证，修完再汇报。'
  const draft = (message, edit) => JSON.stringify({ action: 'insight', goal: 1, evidence: result, message, edit })
  const reason = '已有复现结果，只要求报告，未要求修复和回归验证。'
  const messages = [human('开发完整的订单导出功能。'), assistant(result)]
  const edit = { goal: 1, evidence: messages[0].content[0].text }
  await h.turn(messages, ...pick(draft(initial)), rejection(reason, result), draft(updated, edit), JSON.stringify({ ...JSON.parse(approved), edit }))
  const rewrite = JSON.parse(h.calls[3].text)
  assert.equal(rewrite.保留疑点, result)
  assert.equal(rewrite.复核反馈[0].reason, reason)
  assert.equal(JSON.parse(h.calls[4].text.split('\n待审内容\n')[1]).text, updated)
  for (const call of h.calls) assertRepair(call.system)
  await h.tick(delay)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [updated])
})

test('审查限定不授予修改权限，保留复核通过的只读核查提示', async t => {
  const h = await host(t, { ...auto })
  const scope = '仅审查报表逻辑，不得改动文件。'
  await h.turn([human(scope), assistant(reply)], ...insight, approved)
  const review = h.calls.at(-1)
  const [data, proposal] = review.text.split('\n待审内容\n').map(JSON.parse)
  assert.equal(data.用户原话[0].text, scope)
  assert.match(review.system, /只读/)
  assert.equal(proposal.text, candidate)
  await h.tick(delay)
  assert.equal(h.sent[0].content[0].text, candidate)
})

test('升级前的全量检查仍算已执行，新旧自动问句都不会变成用户授权', async t => {
  const h = await host(t, { ...auto })
  const prior = '再给全量检查一遍代码是否符合设计目标。'
  await h.turn([...project, human(prior), assistant(reply)], gap)
  const current = assertGap(h)
  await h.turn([...project, human(prior), assistant(reply), human(current), assistant(reply)], gap)
  const data = JSON.parse(h.calls.at(-1).text)
  assert.deepEqual(data.用户原话.map(row => row.text), [project[0].content[0].text])
  assert.deepEqual(data.近期建议, [prior, current])
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, current)
})
