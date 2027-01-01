import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_OFF, SESSION_INHERIT } from '../lib/shared.js'
import { host, assistant, human, project, plan, progressText, approved } from './support/host.js'

const current = [...project, human('继续'), assistant('正在排查。')]
const sendDelay = 5000
const turn = (h, text = progressText) => h.turn(current, plan('nudge', text), approved)

test('默认跟随全局，单独取消的会话不受全局关开或会话释放影响', async t => {
  const table = new Map()
  const h = await host(t, {}, table)
  const original = h.session.id
  assert.equal(h.route().sessionAutoSend, false)
  h.update({ autoSend: true })
  assert.equal(h.route().sessionAutoSend, true)
  assert.equal(h.route().sessionAutoWritable, true)
  const deadline = h.route().deadline
  await h.tick(1000)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 204)
  assert.deepEqual([...table], [[original, true]])
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(h.route().autoSend, true)
  assert.equal(h.route().deadline, deadline)
  h.dispose()
  h.update({ autoSend: false })
  assert.equal(await h.setSessionAuto(SESSION_INHERIT), 409)
  h.update({ autoSend: true })
  assert.equal(h.route().sessionAutoSend, false)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.route().text, progressText)
  assert.equal(h.sent.length, 0)
  h.session.id = 'other'
  assert.equal(h.route().sessionAutoSend, true)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 1)
  h.session.id = original
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_INHERIT), 204)
  assert.equal(table.size, 0)
  assert.equal(h.route().sessionAutoSend, true)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 1)
  await turn(h, '继续核对并补齐遗漏。')
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 2)
})

test('取消只撤销该会话已排队的消息，重新勾选也不补发', async t => {
  const h = await host(t, { autoSend: true })
  await turn(h)
  assert.equal(h.route().autoSendPending, true)
  await h.setSessionAuto(SESSION_OFF, 'other')
  assert.equal(h.route().autoSendPending, true)
  await h.setSessionAuto(SESSION_OFF)
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.route().text, progressText)
  await h.setSessionAuto(SESSION_INHERIT)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
})

test('模型运行期间快速取消再勾选，只留下手动建议', async t => {
  const h = await host(t, { autoSend: true })
  const deferred = Promise.withResolvers()
  await h.turn(current, deferred.promise, approved)
  await h.setSessionAuto(SESSION_OFF)
  await h.setSessionAuto(SESSION_INHERIT)
  deferred.resolve(plan('nudge'))
  await h.tick(1)
  await h.tick(sendDelay)
  assert.equal(h.route().text, progressText)
  assert.equal(h.sent.length, 0)
})

test('等待子任务期间取消会话自动发送，落盘前立即停止并拒绝并发修改', async t => {
  const table = new Map()
  const save = Promise.withResolvers()
  table.set = async (...args) => { await save.promise; Map.prototype.set.call(table, ...args) }
  const h = await host(t, { autoSend: true }, table)
  const idle = Promise.withResolvers()
  h.services.subagents = { waitForTreeWork: () => idle.promise }
  await turn(h)
  await h.tick(sendDelay)
  const pending = h.setSessionAuto(SESSION_OFF)
  assert.equal(h.route().sessionAutoWritable, false)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_INHERIT), 409)
  idle.resolve()
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
  save.resolve()
  assert.equal(await pending, 204)
  assert.equal(h.route().sessionAutoWritable, true)
  assert.equal(h.route().sessionAutoSend, false)
})

test('时限到期后重新勾选不能续期，关闭总开关也不能在会话里开启', async t => {
  const h = await host(t, { autoSend: true, autoFollowHours: 1 })
  const deadline = h.route().deadline
  await h.setSessionAuto(SESSION_OFF)
  t.mock.timers.setTime(deadline)
  await h.setSessionAuto(SESSION_INHERIT)
  assert.equal(h.route().deadline, deadline)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
  h.update({ enabled: false })
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_INHERIT), 409)
})

test('不接受无效会话、非所有者或强制开启；保存失败不返回成功', async t => {
  const table = new Map()
  const h = await host(t, { autoSend: true }, table)
  assert.equal(await h.setSessionAuto(SESSION_OFF, ''), 400)
  assert.equal(await h.setSessionAuto(SESSION_OFF, 'bad id'), 400)
  assert.equal(await h.setSessionAuto(SESSION_OFF, h.session.id, { principal: { kind: 'guest' } }), 403)
  assert.equal(await h.setSessionAuto('on'), 400)
  assert.equal(table.size, 0)
  await turn(h)
  table.set = () => { throw new Error('写入失败') }
  assert.equal(await h.setSessionAuto(SESSION_OFF), 503)
  assert.ok(h.warnings.some(w => w.includes('写入失败')))
  assert.equal(h.route().sessionAutoSend, true)
  assert.equal(h.route().autoSendPending, false)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
})
