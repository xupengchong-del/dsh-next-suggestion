import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPLETION_QUESTION } from '../lib/progress.js'
import { PLUGIN_NAME, SESSION_OFF } from '../lib/shared.js'
import { assistant, automatic, host, human, message, plan, progressText, tool, approved } from './support/host.js'

const checkpoint = message('user', '压缩摘要里的旧要求', 'compact-checkpoint')
const injections = ['agent-instructions', 'runtime-context', 'skill-catalog', 'plugin:dsh-infinite-gen-n', 'time-context']
  .map(kind => message('user', '注入内容 ' + kind, kind))
const reply = assistant('已完成本轮核查，仍有项目需要验证。')
const visible = Object.freeze([checkpoint, ...injections, reply])
const start = { type: 'turn/start' }
const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
const append = data => ({ type: 'user/message', surfaceOp: 'append', data })
const compressed = { type: 'user/message', data: checkpoint }
const options = { sessionAutoSend: true, autoFollowHours: 48 }
const delay = 5000

// 原始日志保留被替换的消息，deriveMessages 只返回压缩后的视图。
function log(session, before, after = [], checkpointEvent = {}) {
  const events = [
    ...before, { ...compressed, surfaceOp: { op: 'replace', startSeq: 1, endSeq: before.length - 1 }, ...checkpointEvent },
    ...injections.map(append), ...after, { type: 'assistant/message', data: reply }, end,
  ].map((event, seq) => ({ ...event, seq }))
  const reads = []
  session.seq = events.length
  session.readEvents = async (from, to) => {
    reads.push([from, to])
    return events.slice(from, to)
  }
  return reads
}

function toolEvents(pair) {
  return pair.map(message => ({
    type: message.role === 'tool' ? 'tool/result' : 'assistant/message', data: { message }, surfaceOp: 'append',
  }))
}

const original = '核对导出结果。'
const failure = '订单金额断言未通过\n[exit code: 1]'
const proof = '全部订单核对通过'
const failedPair = tool(failure, { id: 'before', args: { command: 'check-orders' } })
const passedPair = tool(proof, { id: 'after' })

test('压缩前失败和压缩后局部成功都参与判断，不能用局部成功确认整个项目', async t => {
  const h = await host(t)
  log(h.session, [start, append(human(original)), ...toolEvents(failedPair)], toolEvents(passedPair))
  await h.turn([checkpoint, ...passedPair, reply], plan('finish'), plan('nudge'))
  const data = JSON.parse(h.calls[0].text)
  assert.equal(data.本轮记录.failures, 1)
  assert.equal(data.本轮记录.results, 1)
  assert.deepEqual(data.本轮工具证据.map(row => row.result), [failure, proof])
  assert.equal(h.route().kind, 'nudge')
})

test('跨检查点的调用和结果仍能配对，生成和复核都能定位原始证据', async t => {
  const h = await host(t)
  const [call, result] = toolEvents(passedPair)
  log(h.session, [start, append(human(original)), call], [result])
  await h.turn([checkpoint, passedPair[1], reply], plan('finish'), approved)
  for (const call of h.calls) {
    const data = JSON.parse(call.text.split('\n待审内容\n')[0])
    assert.equal(data.本轮记录.missing, 0)
    assert.deepEqual(data.本轮工具证据.map(row => row.result), [proof])
  }
  assert.equal(h.route().text, COMPLETION_QUESTION)
})

test('连续压缩只恢复最新输入之后被检查点覆盖的工具，不引入旧结果或重复计数', async t => {
  const h = await host(t)
  const discarded = tool('已撤回的工具输出', { id: 'discarded' })
  const before = [
    start, append(human('旧要求')), ...toolEvents(failedPair), append(human(original)),
    ...toolEvents(passedPair), ...toolEvents(discarded),
    { ...compressed, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 8 }, sourceEventSeqs: [1, 2, 3, 4, 5, 6] },
  ]
  log(h.session, before, [], { sourceEventSeqs: [9] })
  await h.turn(visible, plan('finish'), approved)
  const data = JSON.parse(h.calls[0].text)
  assert.deepEqual(data.本轮工具证据.map(row => row.result), [proof])
  assert.equal(data.本轮记录.results, 1)
  assert.equal(data.本轮记录.failures, 0)
  assert.ok(!h.calls[0].text.includes('已撤回的工具输出'))
  assert.equal(h.route().text, COMPLETION_QUESTION)
})

test('压缩前同一调用重试成功，可以复核，项目引用指向重试的原始事件', async t => {
  const h = await host(t)
  const retry = tool(proof, { id: 'retry', args: { command: 'check-orders' } })
  log(h.session, [start, append(human(original)), ...toolEvents(failedPair), ...toolEvents(retry)])
  const finish = JSON.stringify({ action: 'finish', goal: 1, project: { goals: [1], verified: [{ goal: 1, evidence: proof }] } })
  await h.turn(visible, finish, approved)
  const data = JSON.parse(h.calls[0].text)
  assert.equal(data.本轮记录.failures, 0)
  assert.deepEqual(data.本轮工具证据.map(row => row.failed), [true, false])
  assert.equal(h.route().text, COMPLETION_QUESTION)
  assert.deepEqual(h.projects.get(h.session.id).verified, [{ goal: 1, seq: 5, offset: 0, length: proof.length }])
})

test('长轮次中途压缩后，恢复本轮最后的原话，保留压缩标志、工具证据和复核流程', async t => {
  const h = await host(t, options)
  const original = '继续'
  const reads = log(h.session, [
    start, append(automatic('之前的催促')), { ...end, data: { reason: { kind: 'aborted' } } },
    start, append(human('早先的要求')), append(human(original)), ...Array(250).fill({ type: 'assistant/attempt' }),
  ])
  const result = '执行检查通过'
  await h.turn(Object.freeze([checkpoint, ...injections, ...tool(result), reply]), plan('nudge'), approved)
  assert.ok(reads.length > 1)
  assert.equal(reads[0][0], 0)
  assert.equal(reads.at(-1)[1], h.session.seq - 1)
  assert.equal(reads[0][1], reads[1][0])
  assert.equal(h.calls.length, 2)
  const input = JSON.parse(h.calls[0].text)
  assert.deepEqual(input.用户原话, [
    { id: 1, seq: 4, source: 'user', text: '早先的要求' },
    { id: 2, seq: 5, source: 'user', text: original },
  ])
  assert.deepEqual(input.最近对话, [{ role: 'user', text: original }])
  assert.equal(input.上下文经过压缩, true)
  assert.equal(input.本轮工具证据[0].result, result)
  assert.equal(input.本轮答复, reply.content[0].text)
  assert.equal(h.route().kind, 'nudge')
  assert.equal(h.route().autoSendPending, true)
  await h.tick(delay)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, PLUGIN_NAME)
  assert.equal(h.sent[0].content[0].text, progressText)
})

test('已取消会话自动发送，恢复任意原话后只提供可编辑建议', async t => {
  const h = await host(t, options)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 204)
  const text = '核对一下导出的报表。'
  log(h.session, [start, append(human(text)), append(injections.at(-1))])
  await h.turn(visible, plan('nudge'), approved)
  assert.deepEqual(JSON.parse(h.calls[0].text).用户原话, [{ id: 1, source: 'user', seq: 1, text }])
  assert.equal(h.route().autoSendPending, false)
  await h.tick(delay)
  assert.equal(h.route().text, progressText)
  assert.equal(h.sent.length, 0)
})

test('本插件发起的轮次在压缩后仍标为自动跟进，不新增用户授权', async t => {
  const h = await host(t)
  log(h.session, [start, append(automatic(progressText))])
  await h.turn(visible, plan('idle'))
  const input = JSON.parse(h.calls[0].text)
  assert.deepEqual(input.用户原话, [])
  assert.deepEqual(input.最近对话, [{ role: '自动跟进', text: progressText }])
  assert.equal(h.route().kind, 'idle')
})

test('压缩掉完成确认问句后，明确完成仍能停止续发', async t => {
  const h = await host(t, options)
  log(h.session, [start, append(automatic(COMPLETION_QUESTION))])
  await h.turn([checkpoint, assistant('完成')])
  assert.equal(h.route().kind, 'complete')
  assert.equal(h.calls.length, 0)
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

for (const boundary of [start, end, { type: 'goal/change' }, { type: 'workspace-root/change' }]) {
  test('无本轮输入时不跨越 ' + boundary.type + ' 取旧任务，也不采纳注入内容', async t => {
    const h = await host(t, options)
    log(h.session, [start, append(human('旧任务')), boundary, ...injections.map(append)])
    await h.turn(visible)
    assert.equal(h.route().kind, 'idle')
    assert.equal(h.calls.length, 0)
    await h.tick(delay)
    assert.equal(h.sent.length, 0)
  })
}

test('不恢复分叉前的输入和替换生成的消息', async t => {
  const h = await host(t)
  h.session.inheritedEventCount = 2
  const reads = log(h.session, [start, append(human('父会话')), {
    ...append(human('替换副本')), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
  }])
  await h.turn(visible)
  assert.equal(reads.at(-1)[0], h.session.inheritedEventCount)
  assert.equal(h.calls.length, 0)
  assert.equal(h.route().kind, 'idle')
})

test('连续压缩时按各检查点实际覆盖的原消息恢复，模型仍可判断停止', async t => {
  const h = await host(t, options)
  const text = '先等我看完结果。'
  log(h.session, [
    start, append(human(text)),
    { ...compressed, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] },
    append(injections[0]),
  ], [], { sourceEventSeqs: [2, 3], surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 } })
  await h.turn(visible, plan('idle'))
  assert.deepEqual(JSON.parse(h.calls[0].text).用户原话, [{ id: 1, source: 'user', seq: 1, text }])
  assert.equal(h.route().kind, 'idle')
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

test('连续压缩以实际覆盖的事件为准，保留编号早于前一检查点的用户限制与失败证据', async t => {
  const h = await host(t, options)
  const latest = '先只核查，等我确认。'
  const before = [
    start, append(human('更早的目标')), append(human(latest)), ...toolEvents(failedPair),
    { ...compressed, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] },
    append(injections[0]),
  ]
  // 第一次替换后，消息顺序为检查点 5、输入 2、调用 3、返回 4、提醒 6。
  log(h.session, before, [], {
    surfaceOp: { op: 'replace', startSeq: 5, endSeq: 6 }, sourceEventSeqs: [5, 2, 3, 4, 6],
  })
  await h.turn(visible, JSON.stringify({ action: 'idle', stopReason: 'user-stop' }))
  assert.equal(h.calls.length, 1)
  const data = JSON.parse(h.calls[0].text)
  assert.equal(data.最近对话.at(-1).text, latest)
  assert.equal(data.本轮记录.failures, 1)
  assert.deepEqual(data.本轮工具证据.map(row => row.result), [failure])
  assert.equal(h.route().reason, 'user-stop')
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

for (const [reason, checkpointEvent] of [
  ['在压缩区间外', { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } }],
  ['被其他操作替换', { sourceEventSeqs: [2] }],
]) {
  test('不恢复' + reason + '的原话', async t => {
    const h = await host(t)
    log(h.session, [start, append(human('已撤销任务')), append(injections[0])], [], checkpointEvent)
    await h.turn(visible)
    assert.equal(h.calls.length, 0)
    assert.equal(h.route().kind, 'idle')
  })
}

test('回读失败时报告错误，不能擅自催促', async t => {
  const h = await host(t, options)
  log(h.session, [start, append(human('旧任务'))])
  h.session.readEvents = async () => { throw new Error('读取失败') }
  await h.turn(visible)
  assert.equal(h.route().status, 'error')
  assert.equal(h.calls.length, 0)
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
})

test('压缩后有新输入时同时保留上下文及时间顺序，旧任务不能覆盖最新的停止要求', async t => {
  const h = await host(t)
  const latest = '等我的新消息。'
  const reads = log(h.session, [start, append(human('旧任务'))], [append(human(latest))])
  await h.turn([checkpoint, human(latest), reply], plan('idle'))
  const input = JSON.parse(h.calls[0].text)
  assert.deepEqual(input.用户原话.map(row => row.text), ['旧任务', latest])
  assert.deepEqual(input.最近对话, [{ role: 'user', text: latest }])
  assert.equal(h.route().kind, 'idle')
  assert.deepEqual(reads, [[0, h.session.seq - 1]])
})

test('恢复期间新一轮开始，旧判断取消，不请求模型或发送', async t => {
  const h = await host(t, options)
  const reads = log(h.session, [start, append(human('旧任务'))])
  const read = h.session.readEvents
  const pending = Promise.withResolvers()
  h.session.readEvents = async (...args) => {
    const events = await read(...args)
    await pending.promise
    return events
  }
  await h.turn(visible)
  assert.equal(reads.length, 1)
  h.fire('turn/start')
  pending.resolve()
  await h.tick(delay)
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().status, 'thinking')
})
