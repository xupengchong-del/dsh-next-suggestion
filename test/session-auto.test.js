import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../lib/index.js'
import { HOUR_MS, MINUTE_MS, SESSION_ON, SESSION_OFF, SESSION_INHERIT, SESSION_AUTO_HEADER, SESSION_HOURS_HEADER } from '../lib/shared.js'
import { host, assistant, human, project, plan, progressText, approved } from './support/host.js'

const current = [...project, human('继续'), assistant('正在排查。')]
const sendDelay = 5000
const turn = (h, text = progressText) => h.turn(current, plan('nudge', text), approved)
const interrupted = { reason: { kind: 'aborted', reason: { kind: 'user' } } }
const remaining = (h, id) => {
  const { deadline, now } = h.route(undefined, id)
  return deadline - now
}

test('各会话单独保存时长，早于默认时长的截止时间也能显示，恢复全局不重置起点', async t => {
  const hours = new Map()
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 24 }, undefined, undefined, hours)
  const { id } = h.session
  const start = Date.now()
  assert.equal(await h.setSessionAuto(SESSION_ON, 'other'), 204)
  await h.tick(17 * MINUTE_MS)
  assert.equal(h.route().sessionFollowHours, null)
  assert.equal(await h.setSessionHours('2'), 204)
  assert.equal(await h.setSessionHours('720', 'other'), 204)
  assert.deepEqual([...hours], [[id, 2], ['other', 720]])
  assert.equal(h.settings(id).sessionDeadline, start + 2 * HOUR_MS)
  assert.equal(h.route().deadline, h.settings(id).sessionDeadline)
  assert.equal(h.route().autoFollowHours, 24)
  assert.equal(h.route().sessionFollowHours, 2)
  assert.equal(h.settings('other').sessionDeadline, start + 720 * HOUR_MS)
  h.dispose()
  h.update({ autoFollowHours: 3 })
  assert.equal(remaining(h), 103 * MINUTE_MS)
  assert.equal(h.settings().autoFollowHours, 3)
  assert.equal(await h.setSessionHours(SESSION_INHERIT), 204)
  assert.equal(h.route().sessionFollowHours, null)
  assert.equal(h.route().deadline, start + 3 * HOUR_MS)
  assert.deepEqual([...hours], [['other', 720]])
})

test('人工中断每次只重置本会话，过期后也有效，不补发旧轮次，重复结束事件不续期', async t => {
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 8 })
  await h.setSessionHours('1')
  await h.setSessionAuto(SESSION_ON, 'other')
  const other = h.route(undefined, 'other').deadline
  await h.tick(HOUR_MS + MINUTE_MS)
  assert.ok(remaining(h) < 0)
  h.fire('turn/start')
  h.fire('turn/end', interrupted, 7)
  assert.equal(remaining(h), HOUR_MS)
  assert.equal(h.route().reason, 'turn-stopped')
  await h.tick(10 * MINUTE_MS)
  h.fire('turn/end', interrupted, 7)
  assert.equal(remaining(h), 50 * MINUTE_MS)
  h.fire('turn/start')
  h.fire('turn/end', interrupted, 9)
  assert.equal(remaining(h), HOUR_MS)
  assert.equal(h.route(undefined, 'other').deadline, other)
  assert.equal(h.settings('other').sessionDeadline, other)
  assert.equal(h.sent.length, 0)
  assert.equal(h.calls.length, 0)
  h.dispose()
  assert.equal(h.settings(h.session.id).sessionDeadline, Date.now() + HOUR_MS)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 1)
})

test('未勾选时中断不启动计时，后续勾选使用原会话时长，忽略旧配置', async t => {
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 2 })
  await h.setSessionAuto(SESSION_OFF)
  await h.tick(13 * MINUTE_MS)
  h.fire('turn/end', interrupted)
  assert.equal(h.route().autoSendSince, 0)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionHours('6'), 204)
  await h.tick(12 * MINUTE_MS)
  h.update({ autoSend: true })
  assert.equal(h.route().deadline, 0)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_ON), 204)
  h.update({ autoSend: false })
  assert.equal(h.route().sessionAutoSend, true)
  assert.equal(remaining(h), 6 * HOUR_MS)
})

test('自动结束、报错、非人工中断、子任务、取消单条建议均不延长跟进', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const deadline = h.route().deadline
  await turn(h)
  h.route(h.route().seq)
  for (const reason of [
    { kind: 'error' }, { kind: 'blocked' },
    ...['hook', 'legacy', 'parent', 'disposed'].map(kind => ({ kind: 'aborted', reason: { kind } })),
  ]) {
    await h.tick(MINUTE_MS)
    h.fire('turn/start')
    h.fire('turn/end', { reason })
    assert.equal(h.route().deadline, deadline)
  }
  const child = { id: 'child', header: { origin: 'subagent' } }
  h.emit('session/event', child, { type: 'turn/end', data: interrupted })
  assert.equal(h.route(undefined, child.id).deadline, 0)
  assert.equal(h.route().deadline, deadline)
  assert.equal(h.sent.length, 0)
})

test('缩短时限立即撤销已过期的自动发送，调长不复活已撤销的建议', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.tick(HOUR_MS)
  await turn(h)
  assert.equal(h.route().autoSendPending, true)
  await h.setSessionHours('1')
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.route().text, progressText)
  await h.setSessionHours('4')
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
})

test('缩短至投递时刻刚好到期时，后台不依赖页面轮询也能阻止投递', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.setSessionHours('1')
  await h.tick(HOUR_MS - 4100)
  await turn(h)
  assert.equal(h.route().autoSendPending, true)
  await h.tick(3600)
  assert.equal(remaining(h), 0)
  assert.equal(h.sent.length, 0)
})

test('时长校验、会话权限、并发写入及保存失败不会丢失原设置', async t => {
  const hours = new Map([['local', 5]])
  const h = await host(t, { sessionAutoSend: true }, undefined, undefined, hours)
  for (const raw of ['0', '-1', '1.5', 'NaN', '721', '1e2', '01', '', 'off', ['1']]) {
    assert.equal(await h.setSessionHours(raw), 400)
  }
  assert.equal(await h.setSessionHours('1', ''), 400)
  assert.equal(await h.setSessionHours('1', 'local', { principal: { kind: 'guest' } }), 403)
  assert.equal(await h.saveSession({ [SESSION_HOURS_HEADER]: '1', [SESSION_AUTO_HEADER]: SESSION_OFF }), 400)
  const gate = Promise.withResolvers()
  hours.set = () => gate.promise
  const saving = h.setSessionHours('2')
  assert.equal(await h.setSessionAuto(SESSION_OFF), 409)
  assert.equal(await h.setSessionHours('3'), 409)
  gate.reject(new Error('会话时限写入失败'))
  assert.equal(await saving, 503)
  assert.equal(h.route().sessionFollowHours, 5)
  assert.equal(h.route().sessionAutoWritable, true)
  assert.equal(h.route().sessionAutoSend, true)
})

test('新会话默认关闭，旧的全局开关无效，明确开启的会话才可续发', async t => {
  const table = new Map()
  const h = await host(t, {}, table)
  const original = h.session.id
  h.update({ autoSend: true })
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal('autoSend' in h.route(), false)
  assert.equal(h.route().sessionAutoWritable, true)
  assert.equal(await h.setSessionAuto(SESSION_ON), 204)
  assert.deepEqual([...table], [[original, true]])
  const deadline = h.route().deadline
  await h.tick(1000)
  h.dispose()
  assert.equal(h.route().sessionAutoSend, true)
  assert.equal(h.route().deadline, deadline)
  h.session.id = 'other'
  assert.equal(h.route().sessionAutoSend, false)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.route().text, progressText)
  assert.equal(h.sent.length, 0)
  h.session.id = original
  h.update({ autoSend: false })
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 1)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 204)
  assert.equal(table.size, 0)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(h.route().deadline, 0)
  h.dispose()
  assert.equal(h.route().sessionAutoSend, false)
})

test('升级时忽略旧版开启配置，重新加载后只恢复按会话明确保存的选择和时长', async t => {
  assert.equal('autoSend' in Config({}), false)
  const table = new Map()
  const hours = new Map([['local', 4]])
  const h = await host(t, Config({ autoSend: true }), table, undefined, hours)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(h.route().sessionFollowHours, 4)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
  assert.equal(await h.setSessionAuto(SESSION_ON), 204)
  assert.equal(await h.setSessionAuto(SESSION_ON, 'other'), 204)
  assert.equal(await h.setSessionAuto(SESSION_OFF, 'other'), 204)
  h.unload()
  t.mock.timers.reset()
  const fresh = await host(t, Config({ autoSend: false }), table, undefined, hours)
  assert.equal(fresh.route().sessionAutoSend, true)
  assert.equal(remaining(fresh), 4 * HOUR_MS)
  assert.equal(fresh.route(undefined, 'other').sessionAutoSend, false)
  assert.equal(fresh.route(undefined, 'new').sessionAutoSend, false)
  await turn(fresh)
  await fresh.tick(sendDelay)
  assert.equal(fresh.sent.length, 1)
})

test('保存开启前不得投递，失败后保持关闭，之后开启不补发', async t => {
  const table = new Map()
  const h = await host(t, {}, table)
  const save = Promise.withResolvers()
  table.set = () => save.promise
  const pending = h.setSessionAuto(SESSION_ON)
  assert.equal(h.route().sessionAutoWritable, false)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 409)
  await turn(h)
  save.reject(new Error('写入失败'))
  assert.equal(await pending, 503)
  assert.equal(h.route().deadline, 0)
  delete table.set
  assert.equal(await h.setSessionAuto(SESSION_ON), 204)
  await h.tick(sendDelay)
  assert.equal(h.route().text, progressText)
  assert.equal(h.sent.length, 0)
})

test('取消只撤销该会话已排队的消息，重新勾选也不补发', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await turn(h)
  assert.equal(h.route().autoSendPending, true)
  await h.setSessionAuto(SESSION_OFF, 'other')
  assert.equal(h.route().autoSendPending, true)
  await h.setSessionAuto(SESSION_OFF)
  assert.equal(h.route().autoSendPending, false)
  assert.equal(h.route().text, progressText)
  await h.setSessionAuto(SESSION_ON)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
})

test('模型运行期间快速取消再勾选，只留下手动建议', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const deferred = Promise.withResolvers()
  await h.turn(current, deferred.promise, approved)
  await h.setSessionAuto(SESSION_OFF)
  await h.setSessionAuto(SESSION_ON)
  deferred.resolve(plan('nudge'))
  await h.tick(1)
  await h.tick(sendDelay)
  assert.equal(h.route().text, progressText)
  assert.equal(h.sent.length, 0)
})

test('等待子任务期间取消会话自动发送，落盘前立即停止并拒绝并发修改', async t => {
  const table = new Map()
  const save = Promise.withResolvers()
  table.delete = async id => { await save.promise; return Map.prototype.delete.call(table, id) }
  const h = await host(t, { sessionAutoSend: true }, table)
  const idle = Promise.withResolvers()
  h.services.subagents = { waitForTreeWork: () => idle.promise }
  await turn(h)
  await h.tick(sendDelay)
  const pending = h.setSessionAuto(SESSION_OFF)
  assert.equal(h.route().sessionAutoWritable, false)
  assert.equal(h.route().sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_ON), 409)
  idle.resolve()
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
  save.resolve()
  assert.equal(await pending, 204)
  assert.equal(h.route().sessionAutoWritable, true)
  assert.equal(h.route().sessionAutoSend, false)
})

test('重复开启不能延期，关开后单独重置，停用插件保留会话偏好并禁止开启', async t => {
  const h = await host(t, { sessionAutoSend: true, autoFollowHours: 1 })
  const deadline = h.route().deadline
  t.mock.timers.setTime(deadline)
  assert.equal(await h.setSessionAuto(SESSION_ON), 204)
  assert.equal(h.route().deadline, deadline)
  await turn(h)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
  await h.setSessionAuto(SESSION_OFF)
  await h.setSessionAuto(SESSION_ON)
  assert.equal(remaining(h), HOUR_MS)
  h.update({ enabled: false })
  assert.equal(h.route().sessionAutoSend, true)
  assert.equal(await h.setSessionAuto(SESSION_ON, 'other'), 409)
  assert.equal(h.route(undefined, 'other').sessionAutoSend, false)
  assert.equal(await h.setSessionAuto(SESSION_OFF), 204)
  h.update({ enabled: true })
  assert.equal(h.route().sessionAutoSend, false)
})

test('拒绝无效会话、非所有者和旧的继承模式，保存失败不返回成功', async t => {
  const table = new Map()
  const h = await host(t, { sessionAutoSend: true }, table)
  assert.equal(await h.setSessionAuto(SESSION_OFF, ''), 400)
  assert.equal(await h.setSessionAuto(SESSION_OFF, 'bad id'), 400)
  assert.equal(await h.setSessionAuto(SESSION_OFF, h.session.id, { principal: { kind: 'guest' } }), 403)
  assert.equal(await h.setSessionAuto(SESSION_ON, 'other', { principal: { kind: 'guest' } }), 403)
  assert.equal(await h.setSessionAuto(SESSION_INHERIT), 400)
  assert.deepEqual([...table], [[h.session.id, true]])
  await turn(h)
  table.delete = () => { throw new Error('写入失败') }
  assert.equal(await h.setSessionAuto(SESSION_OFF), 503)
  assert.ok(h.warnings.some(w => w.includes('写入失败')))
  assert.equal(h.route().sessionAutoSend, true)
  assert.equal(h.route().autoSendPending, false)
  await h.tick(sendDelay)
  assert.equal(h.sent.length, 0)
})
