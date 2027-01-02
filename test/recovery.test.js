import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../lib/index.js'
import { PLUGIN_NAME, SESSION_OFF, SESSION_ON } from '../lib/shared.js'
import { isGenerated } from '../lib/intent.js'
import { assistant, automatic, host, human, plan } from './support/host.js'

const minute = 60_000
const delay = 2 * minute
const retryText = '继续'
const original = '核对交付，已有改动不要重复执行。'
const failure = { code: 'PI_AI_ERROR', message: 'Our servers are currently overloaded. Please try again later.' }
const ended = { kind: 'error', error: failure }
const emit = (h, type, data, seq, surfaceOp) => h.emit('session/event', h.session, { type, data, seq, surfaceOp })

function interrupt(h, { inputs = [automatic(original)], reason = ended, attempt = true, turn = 1, beforeEnd } = {}) {
  const base = turn * 20
  emit(h, 'turn/start', { turn }, base)
  inputs.forEach((input, i) => emit(h, 'user/message', input, base + i + 1, 'append'))
  beforeEnd?.(h)
  if (attempt) emit(h, 'assistant/attempt', { turn, step: 2 }, base + 8)
  emit(h, 'turn/end', { turn, reason }, base + 9)
}

async function expectRetry(h, interval, attempt, limit) {
  const sent = h.sent.length
  const snapshot = h.route()
  assert.equal(snapshot.autoSendPending, true)
  assert.equal(snapshot.retryAttempt, attempt)
  assert.equal(snapshot.retryLimit, limit)
  assert.equal(snapshot.retryAt - snapshot.now, interval)
  await h.tick(interval - 1)
  assert.equal(h.sent.length, sent)
  await h.tick(1)
  assert.equal(h.sent.length, sent + 1)
  const message = h.sent.at(-1)
  assert.deepEqual(message.source, { kind: PLUGIN_NAME, retryAttempt: attempt })
  assert.deepEqual(message.content, [{ type: 'text', text: retryText }])
  return message
}

test('旧全局配置和其他会话开关不能启动或取消本会话的错误重试', async t => {
  const h = await host(t, { autoSend: true })
  await h.setSessionAuto(SESSION_ON, 'other')
  interrupt(h)
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().autoSendPending, false)
  await h.setSessionAuto(SESSION_ON)
  interrupt(h, { turn: 2 })
  await h.tick(minute)
  await h.setSessionAuto(SESSION_OFF, 'other')
  h.update({ autoSend: false })
  await expectRetry(h, delay - minute, 1, 5)
  assert.equal(h.calls.length, 0)
})

test('后台错误重试按会话时限执行，缩短到重试前即撤销，调长后不会补发', async t => {
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 1 })
  await h.tick(59 * minute)
  await h.setSessionHours('2')
  interrupt(h)
  assert.equal(h.route().retryAt, Date.now() + delay)
  await h.setSessionHours('1')
  assert.equal(h.route().reason, 'retry-expired')
  assert.equal(h.route().autoSendPending, false)
  await h.setSessionHours('2')
  await h.tick(delay)
  assert.equal(h.sent.length, 0)
  interrupt(h, { turn: 2 })
  await expectRetry(h, delay, 1, 5)
})

test('默认每次错误等待两分钟，只发“继续”，连败五次停止，新一组重新计算', async t => {
  const h = await host(t, { sessionAutoSend: true })
  assert.equal(h.settings().modelRetryMinutes, 2)
  assert.equal(h.settings().modelRetryCount, 5)
  let turn = 1
  for (let group = 0; group < 2; group++) {
    let input = automatic(original)
    for (let i = 1; i <= 5; i++) {
      interrupt(h, { turn, inputs: [input] })
      emit(h, 'turn/end', { turn, reason: ended }, turn * 20 + 9)
      input = await expectRetry(h, delay, i, 5)
      turn++
    }
    interrupt(h, { turn: turn++, inputs: [input] })
    assert.equal(h.route().reason, 'retry-exhausted')
    assert.equal(h.route().autoSendPending, false)
    await h.tick(delay * 2)
    assert.equal(h.sent.length, 5 * (group + 1))
  }
  assert.equal(h.calls.length, 0)
  assert.equal(h.projects.size, 0)
  assert.equal(isGenerated('user', retryText, [retryText]), false)
  assert.ok(isGenerated(PLUGIN_NAME, retryText))
})

test('第三次重试成功后恢复正常建议，下一次报错仍有完整次数', async t => {
  const h = await host(t, { sessionAutoSend: true })
  let input = automatic(original)
  for (let i = 1; i <= 3; i++) {
    interrupt(h, { turn: i, inputs: [input] })
    input = await expectRetry(h, delay, i, 5)
  }
  assert.equal(h.calls.length, 0)
  await h.turn([human('检查项目缺口'), input, assistant('已经恢复。')], plan('gap'))
  await h.tick(5000)
  assert.equal(h.calls.length, 1)
  assert.equal(h.sent.at(-1).source.retryAttempt, undefined)
  interrupt(h, { turn: 5, inputs: [h.sent.at(-1)] })
  await expectRetry(h, delay, 1, 5)
  assert.equal(h.calls.length, 1)
})

test('按配置固定间隔重试，等待期间不会定时重复唤醒运行中的会话', async t => {
  const h = await host(t, { sessionAutoSend: true, modelRetryMinutes: 3, modelRetryCount: 7 })
  let input = automatic(original)
  for (let turn = 1; turn <= 7; turn++) {
    interrupt(h, { turn, inputs: [input] })
    input = await expectRetry(h, 3 * minute, turn, 7)
    await h.tick(6 * minute)
    assert.equal(h.sent.length, turn)
  }
  interrupt(h, { turn: 8, inputs: [input] })
  await h.tick(5 * minute)
  assert.equal(h.route().reason, 'retry-exhausted')
  assert.equal(h.sent.length, 7)
  assert.equal(h.calls.length, 0)
})

test('间隔和次数可实时调整，从错误发生时重算，旧定时器不再触发', async t => {
  const h = await host(t, { sessionAutoSend: true })
  interrupt(h)
  await h.tick(minute)
  h.update({ modelRetryMinutes: 4, modelRetryCount: 8 })
  const message = await expectRetry(h, 3 * minute, 1, 8)
  interrupt(h, { turn: 2, inputs: [message] })
  h.update({ modelRetryMinutes: 1 })
  await expectRetry(h, minute, 2, 8)
  await h.tick(5 * minute)
  assert.equal(h.sent.length, 2)
  assert.equal(h.calls.length, 0)
})

test('读取实际配置引用，非法间隔和低于五次的配置不能生效', async t => {
  const defaults = Config({})
  assert.equal(defaults.modelRetryMinutes.get(), 2)
  assert.equal(defaults.modelRetryCount.get(), 5)
  assert.throws(() => Config({ modelRetryCount: 4 }))
  assert.throws(() => Config({ modelRetryMinutes: 1.5 }))
  const h = await host(t, Config({ modelRetryMinutes: 10, modelRetryCount: 9 }))
  assert.equal(h.settings().modelRetryMinutes, 10)
  assert.equal(h.settings().modelRetryCount, 9)
  h.update({ modelRetryMinutes: 0, modelRetryCount: 4 })
  assert.equal(h.settings().modelRetryMinutes, 2)
  assert.equal(h.settings().modelRetryCount, 5)
})

test('降低次数后撤销超出上限的等待，后续独立错误仍可开始重试', async t => {
  const h = await host(t, { sessionAutoSend: true, modelRetryCount: 6 })
  const last = { ...automatic(retryText), source: { kind: PLUGIN_NAME, retryAttempt: 5 } }
  interrupt(h, { inputs: [last] })
  assert.equal(h.route().retryAttempt, 6)
  h.update({ modelRetryCount: 5 })
  await h.tick(delay)
  assert.equal(h.route().reason, 'retry-exhausted')
  assert.equal(h.sent.length, 0)
  interrupt(h, { turn: 2 })
  await expectRetry(h, delay, 1, 5)
  assert.equal(h.calls.length, 0)
})

test('重试时间到达跟进时限时不安排发送', async t => {
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 1, modelRetryMinutes: 60 })
  interrupt(h)
  assert.equal(h.route().reason, 'retry-expired')
  assert.equal(h.route().autoSendPending, false)
  await h.tick(60 * minute)
  assert.equal(h.sent.length, 0)
  assert.equal(h.calls.length, 0)
})

for (const [label, options] of [
  ['用户中止', { reason: { kind: 'aborted', reason: { kind: 'user' } } }],
  ['人工轮', { inputs: [human(original)] }],
  ['用户在后面接管', { inputs: [automatic(original), human('停下')] }],
  ['同轮有人类要求', { inputs: [human('暂停'), automatic(original)] }],
  ['缺少输入', { inputs: [] }],
  ['缺少失败的模型尝试', { attempt: false }],
  ['授权失败', { reason: { kind: 'error', error: { ...failure, code: 'AUTH' } } }],
  ['用量不足', { reason: { kind: 'error', error: { ...failure, code: 'QUOTA' } } }],
  ['内容被拒绝', { reason: { kind: 'error', error: { ...failure, code: 'CONTENT_REFUSED' } } }],
  ['不可识别错误', { reason: { kind: 'error', error: { ...failure, code: 'UNKNOWN' } } }],
  ['无效重试序号', { inputs: [{ ...automatic(retryText), source: { kind: PLUGIN_NAME, retryAttempt: -1 } }] }],
  ['切换工作目录', { beforeEnd: h => h.fire('workspace-root/change') }],
  ['原生目标接管', { beforeEnd: h => { h.values.goal = { goal: { phase: 'active' } } } }],
  ['子代理', { beforeEnd: h => { h.session.header.origin = 'subagent' } }],
  ['手动模式', { sessionAutoSend: false }],
  ['轮中关开插件', { beforeEnd: h => { h.update({ enabled: false }); h.update({ enabled: true }) } }],
]) {
  test('中断后不唤起主会话 — ' + label, async t => {
    const h = await host(t, { sessionAutoSend: options.sessionAutoSend ?? true })
    interrupt(h, options)
    await h.tick(delay * 2)
    assert.equal(h.calls.length, 0)
    assert.equal(h.sent.length, 0)
    assert.equal(h.route().autoSendPending, false)
  })
}

for (const code of ['SERVER', 'RATE_LIMIT', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'PI_AI_ERROR']) {
  test('按结构化模型错误重试，不读取错误正文也不请求复核 — ' + code, async t => {
    const h = await host(t, { sessionAutoSend: true })
    const error = { code, get message() { throw new Error('不应访问错误正文') } }
    interrupt(h, { reason: { kind: 'error', error } })
    await expectRetry(h, delay, 1, 5)
    assert.equal(h.calls.length, 0)
  })
}

for (const [label, cancel] of [
  ['用户接管', h => h.route(h.route().seq)],
  ['有新消息排队', h => h.agent.inbox.nextTurn.push(human('改需求'))],
  ['无来源的用户引导', h => h.agent.inbox.nextStep.push({ role: 'user', content: [] })],
  ['时限已到', (h, t) => t.mock.timers.setTime(h.route().deadline)],
  ['新一轮开始', h => h.fire('turn/start', { turn: 2 })],
  ['会话关开', async h => { await h.setSessionAuto(SESSION_OFF); await h.setSessionAuto(SESSION_ON) }],
  ['配置停用', h => { h.update({ enabled: false }); h.update({ enabled: true }) }],
  ['新子任务', h => h.emit('subagent/start', { parentSessionId: h.session.id, id: 'child', runId: 'run' })],
]) {
  test('恢复投递仍可取消 — ' + label, async t => {
    const h = await host(t, { sessionAutoSend: true })
    interrupt(h)
    await h.tick(minute)
    assert.equal(h.route().autoSendPending, true)
    await cancel(h, t)
    await h.tick(delay * 2)
    assert.equal(h.sent.length, 0)
    assert.equal(h.route().autoSendPending, false)
    assert.equal(h.calls.length, 0)
  })
}

test('退避期间关闭会话或过期，不再请求模型', async t => {
  const h = await host(t, { sessionAutoSend: true })
  interrupt(h)
  await h.setSessionAuto(SESSION_OFF)
  await h.setSessionAuto(SESSION_ON)
  await h.tick(delay)
  assert.equal(h.route().text, '')
  interrupt(h, { turn: 2 })
  t.mock.timers.setTime(h.route().deadline)
  await h.tick(delay)
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('用户已关闭会话、切换目标或被新一轮接管时，不补发旧错误的恢复消息', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.setSessionAuto(SESSION_OFF)
  interrupt(h)
  await h.setSessionAuto(SESSION_ON)
  await h.tick(delay)
  interrupt(h, { turn: 2 })
  h.fire('goal/change', { operation: 'block', goal: { phase: 'blocked', blockedReason: { code: 'round-limit' } } })
  await h.tick(delay)
  interrupt(h, { turn: 3 })
  await h.tick(minute)
  h.fire('turn/start', { turn: 4 })
  await h.tick(delay)
  assert.equal(h.calls.length, 0)
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.sent.length, 0)
})

test('恢复前等待整棵子任务树，等待期间已有下一轮则让主会话接管', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const tree = Promise.withResolvers()
  let joined = 0
  h.services.subagents = { waitForTreeWork: () => { joined++; return tree.promise } }
  interrupt(h)
  await h.tick(delay)
  assert.equal(joined, 1)
  assert.equal(h.calls.length, 0)
  h.agent.inbox.nextTurn.push(human('任务已结束'))
  tree.resolve(true)
  await h.tick(5000)
  assert.equal(h.route().status, 'idle')
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})
