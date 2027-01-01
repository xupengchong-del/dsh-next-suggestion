import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolEvidence } from '../lib/evidence.js'
import { COMPLETION_QUESTION } from '../lib/progress.js'
import { approved, assistant, host, human, plan, request, tool } from './support/host.js'

const job = 'bash-a'
const output = 'job_output'
const launch = 'started background job ' + job
const promoted = '[still running after 120000ms; moved to background job ' + job + ']'
const running = '[status: running]'
const ok = '[status: completed, exit code: 0]'
const placeholder = '(no new output)'
const receipt = 'export tests passed'
const args = { job_id: job }
const poll = (text, id = job) => tool(text, { name: output, args: { job_id: id } })
const add = (tools, [call, message], seq = 1) => tools.add(call.content[0], message, { seq }, 1)
const verified = receipt + '\n' + ok
const run = steps => [human(request), ...steps.flat(), assistant('已完成。')]

for (const status of [running, '[status: stopping]', '[status: killed, signal: SIGTERM]', '[status: completed, exit code: 1]', '[status: failed]', '[status: completed]', '']) {
  test('后台读取成功也不能把未通过的执行当作验收依据 ' + status, async t => {
    const h = await host(t)
    const steps = [tool(launch), poll(receipt + '\n' + status), tool('其他检查成功', { args: { command: 'other' } })]
    await h.turn(run(steps), plan('finish'), plan('nudge'))
    const context = JSON.parse(h.calls[0].text)
    assert.equal(context.本轮记录.results, 1)
    assert.equal(h.route().kind, 'nudge')
    assert.equal(context.本轮工具证据.some(row => !row.failed && row.result.includes(receipt)), false)
  })
}

test('转入后台后同任务成功解除等待，轮询、管理、空结果均不能充当额外凭据', async t => {
  const h = await host(t)
  const steps = [
    tool(promoted), poll(running), poll(running), tool('listed', { name: 'job_list' }),
    poll(verified), poll(placeholder + '\n' + ok), tool('already finished', { name: 'job_kill' }),
  ]
  await h.turn(run(steps), plan('finish'), approved)
  const data = JSON.parse(h.calls[0].text)
  assert.equal(h.route().text, COMPLETION_QUESTION)
  assert.equal(data.本轮记录.results, 1)
  assert.equal(data.本轮记录.failures, 0)
  assert.equal(data.本轮工具证据.length, 1)
  assert.ok(data.本轮工具证据[0].result.includes(receipt))
})

test('轮询按任务编号合并，其他任务成功不能代替它，只有输出正文可以证明交付', () => {
  const tools = new ToolEvidence()
  add(tools, tool(launch))
  add(tools, poll(running))
  add(tools, poll(verified, 'bash-b'), 3)
  add(tools, poll(verified, 'bash-b'), 4)
  const snap = tools.snapshot()
  assert.equal(snap.pending, 1)
  assert.equal(snap.results, 1)
  assert.equal(snap.locate(receipt, true).seq, 3)
  assert.equal(snap.locate(ok, true), undefined)
  assert.equal(snap.locate(running, false), undefined)
  add(tools, poll(placeholder + '\n' + ok))
  assert.equal(tools.snapshot().pending, 0)
  assert.equal(tools.snapshot().results, 1)
})

test('失败保留作反证，参数缺失、格式错误和工具异常不能产生成功凭据', () => {
  const malformed = poll(verified)
  malformed[0].content[0].arguments = '{'
  for (const pair of [malformed, tool(verified, { name: output, args: {} }), tool(verified, { name: output, args, error: true })]) {
    const tools = new ToolEvidence()
    add(tools, pair)
    assert.equal(tools.snapshot().results, 0)
    assert.equal(tools.snapshot().locate(receipt, true), undefined)
  }
  const tools = new ToolEvidence()
  const reason = 'job interrupted'
  add(tools, poll(reason + '\n[status: killed]'))
  add(tools, poll(verified))
  const snap = tools.snapshot()
  assert.equal(snap.failures, 1)
  assert.ok(snap.locate(reason, false))
  assert.equal(snap.locate(reason, true), undefined)
  assert.equal(snap.locate(receipt, true), undefined)
})

test('普通会话核对宿主事件，后台被终止时拒绝看似成功的返回', async t => {
  const h = await host(t)
  const messages = run([tool(launch, { id: 'start' }), poll(verified)])
  const events = [
    ['turn/start', { turn: 1 }], ['user/message', messages[0]],
    ['assistant/message', { message: messages[1] }], ['tool/result', { message: messages[2] }],
    ['assistant/message', { message: messages[3] }], ['job/settled', { jobId: job, status: 'killed' }],
    ['tool/result', { message: messages[4] }], ['assistant/message', { message: messages[5] }],
    ['turn/end', { reason: { kind: 'completed' } }],
  ].map(([type, data], seq) => ({ type, data, seq, surfaceOp: 'append' }))
  h.session.readEvents = async (from, to) => events.slice(from, to)
  h.session.seq = events.length
  await h.turn(messages, plan('finish'), plan('nudge'))
  const data = JSON.parse(h.calls[0].text)
  assert.equal(data.本轮记录.results, 0)
  assert.equal(data.本轮记录.failures, 1)
  assert.equal(data.本轮工具证据[0].failed, true)
  assert.equal(h.route().kind, 'nudge')
})

test('长历史中保留后台终态原文和准确事件位置，正文中的状态行不能冒充末行', () => {
  const tools = new ToolEvidence()
  const padding = 'x'.repeat(2500)
  for (let seq = 1; seq <= 120; seq++) {
    if (seq === 52) add(tools, poll(padding + '\n' + verified), seq)
    else if (seq === 53) add(tools, poll(verified + '\n' + running, 'bash-b'), seq)
    else add(tools, tool(padding), seq)
  }
  const snap = tools.snapshot()
  assert.equal(snap.pending, 1)
  assert.ok(snap.omitted > 0)
  assert.equal(snap.locate(receipt, true).seq, 52)
  assert.equal(snap.locate(receipt, true).offset, padding.length + 1)
})
