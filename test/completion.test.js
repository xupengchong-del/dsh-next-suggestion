import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPLETION_QUESTION as question } from '../lib/progress.js'
import { host, assistant, automatic, human, project, plan, tool } from './support/host.js'

const shortQuestion = question.split('？')[0] + '？'
const answerTurn = (text, prompt = question) => [...project, automatic(prompt), assistant(text)]
const verified = [...project, human('再验证。'), ...tool('tests passed'), assistant('已完成。')]

test('确认协议只对准确的完成答复直接停止，不再请求模型', async t => {
  const h = host(t)
  await h.turn(answerTurn('完成'))
  assert.equal(h.route().kind, 'complete')
  assert.equal(h.calls.length, 0)
})

test('“未完成”不能被模型改成完成', async t => {
  const h = host(t)
  await h.turn(answerTurn('未完成'), plan('finish'))
  assert.equal(h.route().kind, 'nudge')
})

test('非标准回答由模型判断，二次复核保留完整答复，否决后继续', async t => {
  const h = host(t)
  const response = '是的，' + '完成了一部分。'.repeat(25) + '其余还需验证。'
  await h.turn(answerTurn(response, shortQuestion), plan('finish'), '不可以')
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, question)
  assert.equal(JSON.parse(h.calls[0].text).正在回答完成确认, true)
  assert.ok(h.calls[1].text.includes(response))
})

test('不同措辞的明确回答经两次判断一致可以结束', async t => {
  const h = host(t)
  await h.turn(answerTurn('所有约定的工作均已交付。'), plan('finish'), '可以')
  assert.equal(h.route().kind, 'complete')
  assert.equal(h.route().text, '')
})

for (const verdict of ['可以', '不可以', '可以？', '可以...', '可以，但尚未验证']) {
  test('有验证结果时严格检查复核协议 ' + verdict, async t => {
    const h = host(t)
    await h.turn(verified, plan('finish'), verdict)
    assert.equal(h.route().status, 'ready')
    assert.equal(h.route().text === question, verdict === '可以')
    assert.equal(h.calls.length, 2)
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
    const h = host(t)
    await h.turn([...project, human('继续。'), ...evidence, assistant('已完成')], plan('finish'))
    assert.equal(h.route().kind, 'nudge')
    assert.equal(h.calls.length, 1)
  })
}

test('相同调用修复后成功，可带两次结果复核', async t => {
  const h = host(t)
  await h.turn([...project, human('继续。'), ...tool('failed', { error: true }), ...tool('passed'), assistant('完成')], plan('finish'), '可以')
  assert.equal(h.route().text, question)
  assert.match(h.calls[1].text, /failed.*passed/)
})

test('未关闭待办优先于助手声称完成', async t => {
  const h = host(t)
  h.values.todos = [{ content: '补验收', status: 'pending' }]
  await h.turn(answerTurn('完成'), plan('finish'))
  assert.equal(h.route().kind, 'nudge')
})

test('尚未确认完成时，模型误判闲聊也要继续推进', async t => {
  const h = host(t)
  await h.turn(answerTurn('还有一点没做完。'), plan('idle'))
  assert.equal(h.route().kind, 'nudge')
  assert.ok(h.route().text)
})
