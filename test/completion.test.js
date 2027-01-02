import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPLETION_QUESTION as question } from '../lib/progress.js'
import { host, assistant, automatic, human, project, plan, tool, approved, rejection } from './support/host.js'

const shortQuestion = question.split('？')[0] + '？'
const answerTurn = (text, prompt = question) => [...project, automatic(prompt), assistant(text)]
const verified = [...project, human('再验证。'), ...tool('tests passed'), assistant('已完成。')]

test('确认协议只对准确的完成答复直接停止，不再请求模型', async t => {
  const h = await host(t)
  await h.turn(answerTurn('完成'))
  assert.equal(h.route().kind, 'complete')
  assert.equal(h.calls.length, 0)
})

test('“未完成”不能被模型改成完成', async t => {
  const h = await host(t)
  await h.turn(answerTurn('未完成'), plan('finish'))
  assert.equal(h.route().kind, 'nudge')
})

test('非标准回答由模型判断，二次复核保留完整答复，否决后继续', async t => {
  const h = await host(t)
  const response = '是的，' + '完成了一部分。'.repeat(25) + '其余还需验证。'
  await h.turn(answerTurn(response, shortQuestion), plan('finish'), rejection('只完成了一部分。'))
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, question)
  assert.equal(JSON.parse(h.calls[0].text).正在回答完成确认, true)
  assert.ok(h.calls[1].text.includes(response))
})

test('不同措辞的明确回答经两次判断一致可以结束', async t => {
  const h = await host(t)
  await h.turn(answerTurn('所有约定的工作均已交付。'), plan('finish'), approved)
  assert.equal(h.route().kind, 'complete')
  assert.equal(h.route().text, '')
})

for (const [name, replies, confirm] of [
  ['布尔值批准', [approved], true],
  ['布尔值否决', [rejection('不符合完成条件。'), plan('nudge')], false],
  ['旧式批准词', ['可以'], false],
  ['非布尔值', [JSON.stringify({ ...JSON.parse(approved), allowAutoSend: 'true' })], false],
]) {
  test('有验证结果时严格检查复核协议 — ' + name, async t => {
    const h = await host(t)
    await h.turn(verified, plan('finish'), ...replies)
    assert.equal(h.route().status, 'ready')
    assert.equal(h.route().text === question, confirm)
    assert.equal(h.calls.length, 1 + replies.length)
    assert.ok(h.calls[1].text.includes('tests passed'))
  })
}

for (const [reason, evidence] of [
  ['缺少验证', []], ['调用缺少返回', tool('ok').slice(0, 1)], ['未配对的结果', tool('ok').slice(1)],
  ['只有待办写入', tool('updated', { name: 'todo_write' })], ['失败', tool('fail', { error: true })],
  ['命令退出失败', tool('failure\n[exit code: 1]')], ['超时', tool('[timed out after 100ms]')],
  ['仍在后台', tool('[still running after 100ms; moved to background job 1]')],
]) {
  test('禁止无凭据收尾 ' + reason, async t => {
    const h = await host(t)
    await h.turn([...project, human('继续。'), ...evidence, assistant('已完成')], plan('finish'), plan('nudge'))
    assert.equal(h.route().kind, 'nudge')
    assert.equal(h.calls.length, 2)
  })
}

test('相同调用修复后成功，可带两次结果复核', async t => {
  const h = await host(t)
  const check = (result, description) => tool(result, { id: description, args: { description, command: 'test --all' } })
  const failure = 'failed\n[exit code: 1]'
  await h.turn([...project, human('继续。'), ...check(failure, '验证'), ...check('passed', '复测'), assistant('完成')], plan('finish'), approved)
  assert.equal(h.route().text, question)
  assert.equal(h.calls.length, 2)
  for (const call of h.calls) {
    const input = JSON.parse(call.text.split('\n待审内容')[0])
    const rows = input.本轮工具证据
    assert.equal(input.本轮记录.failures, 0)
    assert.deepEqual(rows.map(row => row.result), [failure, 'passed'])
    assert.equal(rows[1].retryOf, rows[0].index)
  }
})

test('启动、轮询、列举和联络子代理成功不能用作项目完成证据', async t => {
  const h = await host(t)
  const controls = ['subagent', 'subagent_fork', 'wait_agent', 'list_agents', 'send_message', 'interrupt_agent', 'list_subagent_models']
  const messages = controls.flatMap(name => tool('ack', { name, id: name }))
  await h.turn([human('请核对项目交付。'), ...messages, assistant('完成')], plan('finish'), plan('nudge'))
  const data = JSON.parse(h.calls[0].text)
  assert.equal(data.本轮记录.results, 0)
  assert.equal(data.本轮工具证据.length, 0)
  assert.equal(h.route().kind, 'nudge')
})

test('未关闭待办优先于助手声称完成', async t => {
  const h = await host(t)
  h.values.todos = [{ content: '补验收', status: 'pending' }]
  await h.turn(answerTurn('完成'), plan('finish'))
  assert.equal(h.route().kind, 'nudge')
})

test('尚未确认完成时，模型误判闲聊也要继续推进', async t => {
  const h = await host(t)
  await h.turn(answerTurn('还有一点没做完。'), plan('idle'))
  assert.equal(h.route().kind, 'nudge')
  assert.ok(h.route().text)
})
