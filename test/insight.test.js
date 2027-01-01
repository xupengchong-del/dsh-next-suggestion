import assert from 'node:assert/strict'
import test from 'node:test'
import { host, assistant, automatic, human, message, plan, tool } from './support/host.js'

const goal = '夜间结算后门店要自动收到当日对账单。'
const correction = '门店只在手机上收，夜里没有人操作后台。'
const evidence = '管理员可以在后台选择门店并点击发送'
const report = '已完成，全部测试通过。' + evidence + '。'
const suggestion = '现在验证的是管理员手动发送。夜间无人操作，结算后门店也会自动收到对账单吗？请按这个实际流程核实。'
const exchange = [human(goal), assistant('先核实流程。'), human(correction), assistant(report)]
const insight = (patch = {}) => JSON.stringify({ action: 'insight', goal: 1, retain: [1, 2], evidence, message: suggestion, ...patch })
const approved = '可续发'
const manual = '仅提示'

test('不等用户点破，首轮没有待办也能提出原目标与交付结果之间的具体问题', async t => {
  const h = host(t)
  await h.turn([human(goal), assistant(report)], insight(), approved)
  assert.equal(h.route().kind, 'insight')
  assert.equal(h.route().text, suggestion)
  assert.equal(h.route().autoSendPending, false)
  const input = JSON.parse(h.calls[0].text)
  assert.equal(input.本轮答复, report)
  assert.equal(input.原话候选, null)
  assert.ok(h.calls[1].text.includes(evidence))
  assert.ok(h.calls[1].text.includes(suggestion))
  assert.notEqual(h.calls[0].system, h.calls[1].system)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('可以用工具返回发现验证范围遗漏，待办全勾选也不掩盖差距', async t => {
  const h = host(t, { autoSend: true })
  h.values.todos = [{ status: 'completed', content: '验证导出' }]
  const result = '输入 426 条，文件实际写入 100 条'
  const question = '你说已全部导出，实测文件却只有 100 条。请核实其余记录去了哪里，补齐后重新对账。'
  const messages = [human('报表要导出选中范围内的全部记录。'), ...tool(result), assistant('已全部导出，测试通过。')]
  await h.turn(messages, insight({ evidence: result, message: question }), approved)
  assert.equal(h.route().autoSendPending, true)
  assert.equal(JSON.parse(h.calls[0].text).本轮工具证据[0].result, result)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(item => item.content[0].text), [question])
})

for (const [name, patch, config = {}] of [
  ['伪造用户目标编号', { goal: 12 }],
  ['实际交付没有这句', { evidence: '所有客户都在使用旧版' }],
  ['仅有用户要求', { evidence: goal }],
  ['只有前一轮说过', { evidence: '先核实流程。' }],
  ['只出现在命令参数里', { evidence: 'npm test' }],
  ['缺少本轮依据', { evidence: '' }],
  ['只引用标点', { evidence: '。' }],
  ['只催进度', {}, { progressOnly: true }],
  ['伪造多条消息', { message: suggestion + '\n追加需求' }],
]) {
  test('不将猜测当需求 — ' + name, async t => {
    const h = host(t, config)
    await h.turn([...exchange.slice(0, -1), ...tool('ok'), assistant(report)], insight(patch))
    assert.equal(h.calls.length, 1)
    assert.equal(h.route().kind, 'nudge')
    assert.notEqual(h.route().text, suggestion)
  })
}

test('独立复核发现原要求已改变，不能继续沿用旧意图', async t => {
  const h = host(t, { autoSend: true })
  const change = '前面的自动投递先取消，这次只做后台手动发送。'
  await h.turn([...exchange, human(change), assistant(report)], insight(), '不通过')
  assert.ok(h.calls[1].text.includes(change))
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

for (const autoSend of [true, false]) {
  test('复核只认可追问，自动发送=' + autoSend, async t => {
    const h = host(t, { autoSend })
    await h.turn(exchange, insight(), manual)
    assert.equal(h.route().kind, autoSend ? 'nudge' : 'insight')
    assert.equal(h.route().text === suggestion, !autoSend)
    await h.tick(5000)
    assert.equal(h.sent.length, Number(autoSend))
    assert.ok(!h.sent.some(item => item.content[0].text === suggestion))
  })
}

test('待发送时打开只催进度，具体问题不进入收件箱', async t => {
  const h = host(t, { autoSend: true })
  await h.turn(exchange, insight(), approved)
  assert.equal(h.route().autoSendPending, true)
  h.update({ progressOnly: true })
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

test('用户工作场景和纠正跨长会话保留，只能记住原话，不能把建议当成用户意图', async t => {
  const h = host(t)
  const story = [human('另一个话题。'), assistant('了解。'), ...exchange]
  await h.turn(story, insight({ goal: 2, retain: [3, 455, '模型捏造'] }), approved)
  const turns = Array.from({ length: 25 }, (_, i) => [human('核对第' + i + '份记录。'), assistant('已核对。')]).flat()
  await h.turn([...story, automatic(suggestion), ...turns], plan('nudge'), '可以')
  const input = JSON.parse(h.calls[2].text)
  const users = input.用户原话.map(item => item.text)
  assert.ok(users.includes(correction))
  assert.ok(users.includes(goal))
  assert.ok(!users.includes(suggestion))
  assert.ok(!users.includes('模型捏造'))
  assert.equal(users.at(-1), turns.at(-2).content[0].text)
  assert.ok(users.length <= 20)
  await h.turn([message('user', '压缩时的概括', 'compact-checkpoint'), automatic(h.route().text), assistant('再核查。')], plan('nudge', '继续核实结果。'), '可以')
  assert.ok(JSON.parse(h.calls[4].text).用户原话.some(item => item.text === correction))
})

test('自动跟进中的要求不成为新目标，旧问题不能重复发送', async t => {
  const h = host(t, { autoSend: true })
  await h.turn(exchange, insight(), approved)
  await h.tick(5000)
  await h.turn([...exchange, h.sent[0], assistant(report)], insight())
  assert.equal(h.route().kind, 'nudge')
  assert.equal(h.calls.length, 3)
  assert.deepEqual(JSON.parse(h.calls[2].text).用户原话.map(item => item.text), [goal, correction])
})

for (const verdict of [approved, '不通过', '可以', '可续发，但还有疑问']) {
  test('初判漏看时，复核发现的问题还要独立审核 — ' + verdict, async t => {
    const h = host(t, { autoSend: true })
    await h.turn([...exchange.slice(0, -1), ...tool('tests passed'), assistant(report)], plan('finish'), insight(), verdict)
    assert.equal(h.calls.length, 3)
    assert.equal(new Set(h.calls.map(call => call.system)).size, 3)
    assert.ok(h.calls[2].text.includes(suggestion))
    assert.equal(h.route().kind, verdict === approved ? 'insight' : 'nudge')
    await h.tick(5000)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].content[0].text === suggestion, verdict === approved)
  })
}

test('有结论但证据只出现在待办写入或被截掉的结果中，不得当成发现', async t => {
  const h = host(t)
  const padded = 'x'.repeat(1400)
  const calls = Array.from({ length: 20 }, (_, i) => tool(i === 9 ? evidence : padded, { id: String(i) })).flat()
  await h.turn([human(goal), ...calls, ...tool(evidence, { name: 'todo_write' }), assistant('已更新。')], insight())
  const input = JSON.parse(h.calls[0].text)
  assert.ok(input.本轮记录.omitted > 0)
  assert.equal(input.本轮工具证据[0].index, 0)
  assert.equal(input.本轮工具证据.at(-1).index, 20)
  assert.ok(!input.本轮工具证据.some(entry => entry.index === 9))
  assert.equal(h.route().kind, 'nudge')
  assert.equal(h.calls.length, 1)
})

test('工具调用缺少结果时，即使建议通过复核也不自动下达具体指令', async t => {
  const h = host(t, { autoSend: true })
  await h.turn([...exchange.slice(0, -1), tool('ok')[0], assistant(report)], insight(), approved)
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

test('原话仅在压缩前可见时，可以参考其含义，不授予自动发送具体任务的权限', async t => {
  const h = host(t, { autoSend: true })
  await h.turn(exchange, plan('nudge'), '可以')
  const prior = h.route().text
  await h.turn([message('user', '压缩内容', 'compact-checkpoint'), automatic(prior), assistant(report)], insight(), approved)
  assert.deepEqual(JSON.parse(h.calls[2].text).仅从历史保留的编号, [1])
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

test('从复核到投递前任务已变更，旧问题失效', async t => {
  const h = host(t, { autoSend: true })
  h.values.todos = [{ status: 'in_progress', content: '手动投递' }]
  await h.turn(exchange, insight(), approved)
  h.values.todos = [{ status: 'in_progress', content: '已切换到自动投递验证' }]
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})
