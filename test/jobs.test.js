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
const spill = '\n\n(Omitted 8192 bytes. Full formatted result stored at: /tmp/long output.log. Use read with offset/limit, or grep this path to search within it.)'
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

test('宿主截断说明在状态行之后，轮询仍等待，成功只计一次并保留原始定位', () => {
  const tools = new ToolEvidence()
  add(tools, poll(verified + '\n' + running + spill))
  assert.equal(tools.snapshot().pending, 1)
  assert.equal(tools.snapshot().failures, 0)
  const padding = 'x'.repeat(2500)
  add(tools, poll(padding + '\n' + verified + spill), 2)
  add(tools, poll(verified + spill), 3)
  const snap = tools.snapshot()
  assert.equal(snap.pending, 0)
  assert.equal(snap.results, 1)
  assert.equal(snap.failures, 0)
  assert.equal(snap.evidence[0].truncated, true)
  assert.equal(snap.locate(receipt, true).offset, padding.length + 1)
  assert.equal(snap.locate(receipt, true).seq, 2)
  assert.equal(snap.locate('output.log', false), undefined)
  tools.settle([[job, { status: 'killed' }]])
  assert.equal(tools.snapshot().results, 0)
  assert.equal(tools.snapshot().failures, 1)
})

test('截断说明不能取代后台终态，也不能掩盖失败和未知尾注', () => {
  const tools = new ToolEvidence()
  add(tools, poll(verified + '\n[status: completed, exit code: 1]' + spill))
  tools.settle([[job, { status: 'completed', detail: 'exit code: 1' }]])
  assert.equal(tools.snapshot().failures, 1)
  assert.equal(tools.snapshot().results, 0)
  assert.ok(tools.snapshot().evidence[0].failed)
  for (const text of [receipt + spill, verified + spill + '\nmore', verified + spill.slice(0, -1), placeholder + '\n' + ok + spill]) {
    const unverified = new ToolEvidence()
    add(unverified, poll(text))
    assert.equal(unverified.snapshot().results, 0)
  }
})

test('限制模型输入长度时兼顾中段失败及其后的复测，不能把不同参数的成功直接当成修复', () => {
  const tools = new ToolEvidence()
  const padded = 'x'.repeat(1600)
  for (let i = 0; i < 46; i++) {
    if (i === 20) add(tools, tool('failed\n[exit code: 1]', { args: { command: 'check' } }), i)
    else if (i === 21) add(tools, tool('改动成功', { name: 'apply_patch' }), i)
    else if (i === 23) add(tools, tool(receipt, { args: { command: 'check --all' } }), i)
    else add(tools, tool(padded), i)
  }
  const snap = tools.snapshot()
  assert.ok(snap.omitted > 0)
  assert.equal(snap.failures, 1)
  assert.equal(snap.locate('failed', false).seq, 20)
  assert.equal(snap.locate(receipt, true)?.seq, 23)
  assert.equal(snap.locate('failed', true), undefined)
})

test('连续失败不能挤掉最近一次失败之后的成功返回', () => {
  const tools = new ToolEvidence()
  for (let seq = 1; seq <= 12; seq++) {
    add(tools, tool('错误'.repeat(800), { args: { command: 'test ' + seq }, error: true }), seq)
  }
  add(tools, tool(receipt), 13)
  for (let seq = 14; seq <= 25; seq++) add(tools, tool('其他检查'.repeat(400)), seq)
  const snap = tools.snapshot()
  assert.equal(snap.failures, 12)
  assert.ok(snap.evidence.some(row => row.seq === 12 && row.failed))
  assert.equal(snap.locate(receipt, true)?.seq, 13)
  assert.ok(snap.omitted > 0)
})

test('两组全量命令晚些时候才复跑，改显示说明和字段顺序不能让旧失败挤掉复测', () => {
  const tools = new ToolEvidence()
  const padding = 'x'.repeat(1800)
  const workdir = '/project'
  const commands = ['check --all', 'verify --all']
  for (let seq = 0; seq < 140; seq++) {
    const attempt = seq < 2
    const command = commands[attempt ? seq : seq - 44]
    const args = attempt ? { command, workdir, description: '初次运行' } : { description: '再次验证', workdir, command }
    const result = padding + (attempt ? '\n[exit code: 1]' : '\n' + command)
    add(tools, command ? tool(result, { args }) : tool(padding, { args: { command: 'inspect ' + seq } }), seq)
  }
  const snap = tools.snapshot()
  assert.equal(snap.failures, 0)
  assert.ok(snap.omitted > 100)
  assert.deepEqual(snap.evidence.filter(row => row.retryOf !== undefined).map(row => row.retryOf), [0, 1])
  for (const [i, command] of commands.entries()) {
    const ref = snap.locate(command, true)
    assert.equal(ref.seq, 44 + i)
    assert.equal(ref.offset, padding.length + 1)
  }
})

test('复跑仅忽略命令的展示说明，工具、工作目录和实际参数必须一致，后续失败重新阻止完成', () => {
  const tools = new ToolEvidence()
  const name = 'pwsh'
  const args = { command: 'check', description: '首次核对', workdir: 'a', timeoutMs: 1000 }
  const failure = tool('检查未通过', { name, args, error: true })
  add(tools, failure)
  for (const change of [{ workdir: 'b' }, { command: 'check --subset' }, { timeoutMs: 2000 }]) {
    add(tools, tool(receipt, { name, args: { ...args, ...change } }))
  }
  add(tools, tool(receipt, { name: 'bash', args }))
  assert.equal(tools.snapshot().failures, 1)
  add(tools, tool(receipt, { name, args: { ...args, description: '再次核对' } }))
  assert.equal(tools.snapshot().failures, 0)
  add(tools, failure)
  assert.equal(tools.snapshot().failures, 1)
  const other = new ToolEvidence()
  for (const error of [true, false]) {
    add(other, tool(receipt, { name: 'custom', args: { ...args, description: String(error) }, error }))
  }
  assert.equal(other.snapshot().failures, 1)
})

test('复测多于证据预算时，不单独展示已经被复测覆盖的旧失败', () => {
  const tools = new ToolEvidence()
  for (const error of [true, false]) {
    for (let i = 0; i < 15; i++) {
      add(tools, tool('x'.repeat(1800), { args: { command: 'test ' + i }, error }))
    }
  }
  const { evidence, failures, omitted } = tools.snapshot()
  assert.equal(failures, 0)
  assert.ok(omitted > 0)
  for (const row of evidence.filter(row => row.failed)) {
    assert.ok(evidence.some(retry => retry.retryOf === row.index))
  }
  assert.equal(evidence.at(-1).retryOf, 14)
})

test('后台任务中途报告了失败对象，终态仅汇总时仍能定位原文，但中间输出不能成为成功验收依据', () => {
  const tools = new ToolEvidence()
  const detail = '导出行数与订单数不符'
  const summary = '结束，失败一项'
  const failed = '[status: completed, exit code: 1]'
  add(tools, tool(launch))
  add(tools, poll('执行第一组检查\n' + running), 2)
  add(tools, poll('检查项：' + detail + '\n' + running + spill), 3)
  add(tools, poll(placeholder + '\n' + running), 4)
  for (let seq = 5; seq < 19; seq++) add(tools, poll('执行第 ' + seq + ' 组检查\n' + running), seq)
  const pending = tools.snapshot()
  assert.equal(pending.locate(detail, false), undefined)
  assert.equal(pending.pending, 1)
  add(tools, poll(summary + '\n' + failed), 19)
  const snap = tools.snapshot()
  assert.equal(snap.results, 0)
  assert.equal(snap.failures, 1)
  assert.equal(snap.pending, 0)
  assert.equal(snap.evidence.length, 1)
  assert.equal(snap.locate(summary, false).seq, 19)
  assert.equal(snap.locate(detail, true), undefined)
  assert.deepEqual(snap.locate(detail, false), { resultIndex: 0, seq: 3, offset: 4, excerpt: detail })
  assert.deepEqual(snap.evidence[0].diagnostics.map(row => row.seq), [2, 3, 17, 18])
  assert.equal(snap.locate('output.log', false), undefined)
  assert.equal(snap.locate(running, false), undefined)
})

test('中间输出按后台任务隔离，成功任务和已截去的正文不能作为其他失败的证据', () => {
  const tools = new ToolEvidence()
  const other = 'bash-other'
  const interim = '另一任务的中间输出'
  add(tools, poll(interim + '\n' + running, other), 1)
  add(tools, poll('本任务的中间输出' + 'x'.repeat(2000) + '已截去\n' + running), 2)
  add(tools, poll(verified, other), 3)
  add(tools, poll('[status: killed, signal: SIGTERM]'), 4)
  const snap = tools.snapshot()
  assert.equal(snap.results, 1)
  assert.equal(snap.failures, 1)
  assert.equal(snap.locate(interim, false), undefined)
  assert.equal(snap.locate('已截去', false), undefined)
  assert.equal(snap.locate('本任务的中间输出', false)?.seq, 2)
  assert.equal(snap.locate(receipt, true).seq, 3)
})

test('证据额度紧张时，增量诊断不得挤掉终态、同一轮复测或扩大总预算', () => {
  const snapshot = withOutput => {
    const tools = new ToolEvidence()
    for (let n = 1; n <= 28; n++) {
      if (n === 13) {
        if (withOutput) {
          for (let i = 0; i < 5; i++) add(tools, poll('诊断'.repeat(150) + '\n' + running), i + 100)
        }
        add(tools, poll('单项失败\n[status: completed, exit code: 1]'), n)
      } else if (n === 14) add(tools, poll(verified, 'rerun'), n)
      else add(tools, tool(String(n).repeat(1400)), n)
    }
    return tools.snapshot()
  }
  const plain = snapshot(false)
  const detailed = snapshot(true)
  assert.deepEqual(detailed.evidence.map(r => r.index), plain.evidence.map(r => r.index))
  assert.equal(detailed.locate(receipt, true).seq, 14)
  assert.equal(detailed.locate('单项失败', false).seq, 13)
  assert.ok(detailed.evidence.reduce((n, row) => n + JSON.stringify(row).length, 0) <= 12000)
})
