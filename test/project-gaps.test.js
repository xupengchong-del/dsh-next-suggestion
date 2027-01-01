import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPLETION_QUESTION } from '../lib/intent.js'
import { SESSION_OFF } from '../lib/shared.js'
import { approved, assistant, automatic, host, human, pick, plan, project, rejection } from './support/host.js'

const auto = { autoSend: true }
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

function assertGap(h) {
  const row = h.route()
  assert.equal(row.kind, 'nudge')
  assert.match(row.text, /整个项目.*缺口.*？/)
  assertRepair(row.text)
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
  test('固定提示要求核实后修复、复测再汇报 — ' + kind, async t => {
    const h = await host(t, { ...auto })
    const task = '修复报表导出失败'
    if (action === 'focus') h.values.todos = [{ status: 'in_progress', content: task }]
    const messages = action === 'focus' ? [human(task), assistant(reply)] : project
    await h.turn(messages, plan(action), ...(action === 'blocked' ? [] : [approved]))
    assert.equal(h.route().kind, kind)
    const { text } = h.route()
    assertRepair(text)
    if (action === 'focus') assert.equal(JSON.parse(h.calls.at(-1).text.split('\n待审内容\n')[1]).text, text)
    await h.tick(delay)
    assert.deepEqual(h.sent.map(row => row.content[0].text), [text])
  })
}

test('明确授权开发时，只有排查没有修复的建议经否决后带着原问题重写，再单独复核', async t => {
  const h = await host(t, { ...auto })
  const result = '导出只返回了第一页。'
  const initial = '请再查一遍分页并写一份排查报告。'
  const updated = '请直接修复导出只返回第一页的问题，用跨页数据回归验证，修完再汇报。'
  const draft = message => JSON.stringify({ action: 'insight', goal: 1, evidence: result, message })
  const reason = '已有复现结果，只要求报告，未要求修复和回归验证。'
  const messages = [human('开发完整的订单导出功能。'), assistant(result)]
  await h.turn(messages, ...pick(draft(initial)), rejection(reason, result), draft(updated), approved)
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
