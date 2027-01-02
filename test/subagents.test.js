import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_OFF, SESSION_ON } from '../lib/shared.js'
import { host, human, message, project, assistant, plan, approved, progressText, pick, tool } from './support/host.js'

const current = [...project, human('继续核对'), assistant('主任务已完成。')]
const draft = plan('nudge')
const report = '子任务复测发现报表导出缺少最后一行。'
const suggestion = '请按已有导出要求核实报表末行是否完整。'
const child = { runId: 'job', id: 'worker', parentSessionId: 'local', local: true }
const nested = { runId: 'nested-job', id: 'reviewer', parentSessionId: child.id, local: false }
const end = (h, info = child, text = report, stopReason = 'completed') =>
  h.emit('subagent/end', { ...info, stopReason, lastAssistantMessage: assistant(text).content })
const notice = (text = report, stopReason = 'completed') => ({
  ...human(text), source: { kind: 'subagent-settled', senderSessionId: child.id, stopReason },
})
const context = call => JSON.parse(call.text.split('\n待审内容\n')[0])
const select = pick(JSON.stringify({ action: 'insight', message: suggestion, evidence: report, goal: 1 }))

for (const sessionAutoSend of [true, false]) {
  test('主任务空闲且整棵子任务树完成后才生成和复核，自动发送 ' + sessionAutoSend, async t => {
    const h = await host(t, { sessionAutoSend })
    const idle = Promise.withResolvers()
    const tree = Promise.withResolvers()
    let joined = 0
    h.agent.whenIdle = () => idle.promise
    h.services.subagents = { waitForTreeWork: agent => {
      assert.equal(agent, h.agent)
      joined++
      return joined === 1 ? tree.promise : Promise.resolve(false)
    } }
    h.fire('subagent/catalog', { childId: child.id, label: '检查报表' })
    h.emit('subagent/start', child)
    h.emit('subagent/start', nested)
    await h.turn(current, ...select, approved)
    assert.equal(h.calls.length, 0)
    assert.equal(h.route().stage, 'waiting-main')
    assert.equal(joined, 0)
    idle.resolve()
    await h.tick(0)
    assert.equal(joined, 1)
    assert.equal(h.route().stage, 'waiting-children')
    end(h, nested, '上游读取超时', 'error')
    end(h)
    await h.tick(10000)
    assert.equal(h.calls.length, 0)
    assert.equal(h.route().now - h.route().followupStartedAt, 10500)
    tree.resolve(true)
    await h.tick(0)
    assert.equal(h.calls.length, 3)
    for (const call of h.calls) {
      const input = context(call)
      const rows = input.子任务结果
      assert.equal(rows.length, 2)
      assert.equal(rows.find(r => r.id === child.id).task, '检查报表')
      assert.equal(rows.find(r => r.id === child.id).result, report)
      assert.equal(rows.find(r => r.id === nested.id).stopReason, 'error')
      assert.equal(rows.find(r => r.id === nested.id).result, '上游读取超时')
      assert.ok(!JSON.stringify(input.用户原话).includes(report))
    }
    assert.equal(h.route().text, suggestion)
    assert.equal(h.route().stage, undefined)
    await h.tick(4500)
    assert.equal(h.sent.length, sessionAutoSend ? 1 : 0)
    if (sessionAutoSend) assert.equal(h.sent[0].content[0].text, suggestion)
  })
}

test('生成期间收到新结果会取消旧请求，以新结果重算且只投递一次', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const old = Promise.withResolvers()
  await h.turn(current, old.promise, ...select, approved)
  assert.equal(h.calls.length, 1)
  const start = h.route().followupStartedAt
  h.emit('subagent/start', child)
  await h.tick(3000)
  assert.equal(h.calls.length, 1)
  assert.equal(h.route().stage, 'waiting-children')
  assert.equal(h.route().followupStartedAt, start)
  end(h)
  await h.tick(500)
  old.resolve(draft)
  await h.tick(5000)
  assert.equal(h.calls.length, 4)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [suggestion])
})

test('待发期间子任务更新撤销旧稿，不将旧稿记为已发，也不重复计算轮次', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(current, draft, approved, ...select, approved)
  const seq = h.route().seq
  end(h)
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.route().text, '')
  await h.tick(500)
  assert.ok(h.route().seq > seq)
  assert.equal(context(h.calls[2]).最近各轮.length, 1)
  assert.ok(!h.calls[2].text.includes(progressText))
  await h.tick(5000)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [suggestion])
  end(h, nested)
  await h.tick(5000)
  assert.equal(h.calls.length, 5)
})

test('发前再次等待，新通知已进入主会话队列时让主会话先处理', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const pending = Promise.withResolvers()
  let joins = 0
  h.services.subagents = { waitForTreeWork: async () => ++joins === 1 ? false : pending.promise }
  await h.turn(current, draft, approved)
  await h.tick(5000)
  assert.equal(joins, 2)
  h.agent.inbox.nextTurn.push(notice())
  h.fire('agent/inbox/spliced', { inserted: h.agent.inbox.nextTurn })
  pending.resolve(true)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().text, '')
  assert.equal(h.calls.length, 2)
})

test('子任务通知进入证据且不会被当作用户要求，失败的任务不能直接收尾', async t => {
  const h = await host(t)
  const failure = notice('权限校验失败，尚未执行导出', 'error')
  await h.turn([...current.slice(0, -1), ...tool('ok'), failure, current.at(-1)], plan('finish'), draft)
  assert.equal(h.route().kind, 'nudge')
  assert.equal(context(h.calls[0]).子任务结果[0].stopReason, 'error')
  assert.equal(context(h.calls[0]).用户原话.length, 2)
  assert.equal(context(h.calls[1]).复核反馈[0].code, 'unverified-completion')
})

test('其他根会话的结果不触发重算，手动取消后新结果不能恢复投递', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(current, draft, approved)
  const seq = h.route().seq
  end(h, { ...child, parentSessionId: 'other' })
  assert.equal(h.route().seq, seq)
  h.route(seq)
  end(h)
  await h.tick(10000)
  assert.equal(h.calls.length, 2)
  assert.equal(h.sent.length, 0)
})

test('通知单独唤醒主会话时只继承目标，压缩后仍有子任务报告和主会话新答复', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const events = []
  const append = (type, data, surfaceOp) => {
    events.push({ type, data, surfaceOp, seq: events.length })
    h.session.seq = events.length
  }
  h.session.readEvents = async (from, to) => events.slice(from, to)
  const completed = { reason: { kind: 'completed' } }
  const checkpoint = message('user', '摘要未经核实', 'compact-checkpoint')
  const answer = assistant('已收到审查结果。')
  const relay = { ...notice('仍需检查分页。'), source: { kind: 'agent-message', senderSessionId: child.id } }
  append('turn/start', { turn: 1 })
  append('user/message', project[0], 'append')
  append('assistant/message', { message: project[1] }, 'append')
  append('turn/end', completed)
  append('turn/start', { turn: 2 })
  append('user/message', relay, 'append')
  append('user/message', notice(), 'append')
  append('user/message', checkpoint, { op: 'replace', startSeq: 1, endSeq: 6 })
  append('assistant/message', { message: answer }, 'append')
  append('turn/end', completed)
  await h.turn([checkpoint, answer], JSON.stringify({ goals: [1] }), ...select, approved)
  assert.equal(h.calls.length, 4)
  const classification = context(h.calls[0])
  assert.equal(classification.用户原话.length, 1)
  assert.equal(classification.用户原话[0].text, project[0].content[0].text)
  for (const call of h.calls.slice(1)) {
    const input = context(call)
    assert.deepEqual(input.本轮原话编号, [])
    assert.equal(input.上下文经过压缩, true)
    assert.equal(input.本轮答复, answer.content[0].text)
    assert.equal(input.子任务结果[0].notice, report)
    assert.equal(input.子任务结果[0].relay, relay.content[0].text)
  }
  await h.tick(5000)
  assert.equal(h.sent[0].content[0].text, suggestion)
})

test('用户中止后，即使收到子任务通知也不能继承已停止的工作', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const event = notice()
  const entries = [
    ['turn/start', { turn: 1 }], ['user/message', project[0]], ['assistant/message', project[1]],
    ['turn/end', { reason: { kind: 'completed' } }], ['turn/start', { turn: 2 }],
    ['turn/end', { reason: { kind: 'aborted' } }], ['turn/start', { turn: 3 }],
    ['user/message', event], ['assistant/message', project[1]], ['turn/end', { reason: { kind: 'completed' } }],
  ].map(([type, data], seq) => ({ type, data, seq, surfaceOp: 'append' }))
  h.session.seq = entries.length
  h.session.readEvents = async (a, b) => entries.slice(a, b)
  await h.turn([...project, event, project[1]])
  assert.equal(h.route().kind, 'idle')
  assert.equal(h.calls.length, 0)
})

test('关闭自动发送再开启，子代理结束也不补发或重算旧稿', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(current, draft, approved)
  await h.setSessionAuto(SESSION_OFF)
  await h.setSessionAuto(SESSION_ON)
  end(h)
  await h.tick(10000)
  assert.equal(h.calls.length, 2)
  assert.equal(h.sent.length, 0)
})

test('仅从子任务收到的内容可以核查，但不能作为工具成功或用户授权', async t => {
  const h = await host(t)
  h.emit('subagent/start', child)
  h.emit('session/event', { id: child.id, header: { origin: 'subagent', parentSession: h.session.id } }, {
    type: 'user/message',
    data: { ...human('核对行数'), source: { kind: 'agent-message', senderSessionId: h.session.id } },
  })
  h.emit('subagent/end', { ...child, stopReason: 'completed', lastAssistantMessage: [
    { type: 'thinking', text: '隐藏思考内容' }, ...assistant(report).content,
  ] })
  await h.turn(current, plan('finish'), draft)
  const input = context(h.calls[0])
  assert.equal(input.子任务结果[0].task, '核对行数')
  assert.ok(!h.calls[0].text.includes('隐藏思考内容'))
  assert.equal(input.本轮记录.results, 0)
  assert.equal(h.route().kind, 'nudge')
  assert.ok(!JSON.stringify(input.用户原话).includes(report))
})

test('在复核阶段收到结果时，放弃旧复核且子任务新信息进入每个重写请求', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const done = Promise.withResolvers()
  const bad = JSON.stringify({ action: 'insight', message: suggestion, goal: 1, evidence: '错误引用' })
  await h.turn(current, draft, done.promise, ...pick(bad), JSON.stringify({
    action: 'insight', goal: 1, message: suggestion, evidence: report,
  }), approved)
  end(h)
  done.resolve(approved)
  await h.tick(500)
  await h.tick(5000)
  assert.equal(h.calls.length, 6)
  assert.equal(context(h.calls[4]).复核反馈[0].code, 'missing-evidence')
  for (const call of h.calls.slice(2)) assert.equal(context(call).子任务结果[0].result, report)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [suggestion])
})

test('发送前才等到新任务，旧稿不会送出，重新读取主会话结果并复核', async t => {
  const h = await host(t, { sessionAutoSend: true })
  let count = 0
  h.services.subagents = { waitForTreeWork: async () => {
    if (++count !== 2) return false
    h.session.messages = [...current, notice()]
    return true
  } }
  await h.turn(current, draft, approved, ...select, approved)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().text, '')
  await h.tick(500)
  assert.equal(context(h.calls[2]).子任务结果[0].notice, report)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(row => row.content[0].text), [suggestion])
})

test('等待子任务时范围切换，丢弃旧结果且不会阻塞新任务', async t => {
  const h = await host(t, { sessionAutoSend: true })
  h.emit('subagent/start', child)
  await h.turn(current)
  h.fire('workspace-root/change')
  await h.turn([human('新项目'), assistant('已有进展')], plan('idle'))
  end(h)
  await h.tick(500)
  assert.equal(h.calls.length, 1)
  assert.equal(context(h.calls[0]).子任务结果, undefined)
  assert.equal(h.sent.length, 0)
})

test('子代理等待服务报错时明确失败，不得绕过等待生成或投递', async t => {
  const h = await host(t, { sessionAutoSend: true })
  h.services.subagents = { waitForTreeWork: async () => { throw new Error('无法确认子任务状态') } }
  await h.turn(current)
  await h.tick(5000)
  assert.equal(h.route().status, 'error')
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('超长及超量子任务结果标明省略，禁止误判全部完成', async t => {
  const h = await host(t)
  for (let i = 0; i < 34; i++) end(h, { ...child, id: 'job-' + i, runId: String(i) }, '开头' + 'a'.repeat(2100) + '收尾')
  await h.turn([...current.slice(0, -1), ...tool('passed'), current.at(-1)], plan('finish'), draft)
  const input = context(h.calls[0])
  assert.equal(input.子任务结果有省略, true)
  assert.equal(input.子任务结果.length, 32)
  assert.equal(input.子任务结果[0].id, 'job-2')
  assert.ok(input.子任务结果.every(row => row.result.startsWith('开头') && row.result.endsWith('收尾') && row.result.length < 1700))
  assert.equal(h.route().kind, 'nudge')
})

test('子任务结束事件与通知合并诊断，停用自动发送时只更新手工建议', async t => {
  const h = await host(t)
  await h.turn(current, draft, approved, ...select, approved)
  h.emit('subagent/start', child)
  end(h, child, report, 'error')
  h.fire('user/message', notice('最终诊断为数据源超时。', 'error'))
  await h.tick(500)
  assert.equal(h.route().text, suggestion)
  const rows = context(h.calls[2]).子任务结果
  assert.equal(rows.length, 1)
  assert.equal(rows[0].result, report)
  assert.equal(rows[0].notice, '最终诊断为数据源超时。')
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})
