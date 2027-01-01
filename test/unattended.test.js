import assert from 'node:assert/strict'
import test from 'node:test'
import { host, assistant, human, project, plan, progressText, tool, approved } from './support/host.js'
import { PLUGIN_NAME } from '../lib/shared.js'
import { COMPLETION_QUESTION } from '../lib/progress.js'

const current = [...project, human('继续'), assistant('正在排查。')]

test('无页面、无轮询的三轮自动跟进，最后核对完成并停止', async t => {
  const h = await host(t, { autoSend: true })
  await h.turn(current, plan('nudge'), approved)
  await h.tick(10000)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].source.kind, PLUGIN_NAME)
  assert.equal(h.sent[0].content[0].text, progressText)
  const finished = [...current, h.sent[0], ...tool('passed'), assistant('逐项验证通过。')]
  await h.turn(finished, plan('finish'), approved)
  await h.tick(10000)
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].content[0].text, COMPLETION_QUESTION)
  await h.turn([...finished, h.sent[1], assistant('完成')])
  await h.tick(20000)
  assert.equal(h.sent.length, 2)
  assert.equal(h.route().kind, 'complete')
})

for (const [scenario, interrupt] of [
  ['用户接管', h => h.route(h.route().seq)],
  ['新回合', h => h.fire('turn/start')],
  ['用户取消', h => h.fire('turn/end', { reason: { kind: 'aborted' } })],
  ['关闭总开关', h => { h.config.enabled = false }],
  ['关闭自动发送', h => { h.config.autoSend = false }],
  ['已有下一轮', h => { h.agent.inbox.nextTurn.push(human('新任务')) }],
  ['已有用户引导', h => { h.agent.inbox.nextStep.push(human('我先补充')) }],
  ['运行中', h => { h.agent.status = 'running' }],
  ['原生目标接管', h => { h.values.goal = { goal: { phase: 'active' } } }],
  ['更换根目录', h => h.fire('workspace-root/change')],
  ['原生目标切换', h => h.fire('goal/change')],
  ['会话释放', h => h.dispose()],
  ['插件卸载', h => h.unload()],
]) {
  test('续发前撤销 — ' + scenario, async t => {
    const h = await host(t, { autoSend: true })
    await h.turn(current, plan('nudge'), approved)
    assert.equal(h.route().autoSendPending, true)
    interrupt(h)
    await h.tick(10000)
    assert.equal(h.sent.length, 0)
  })
}

test('跟进时限到期后仅提示', async t => {
  const h = await host(t, { autoSend: true, autoFollowHours: 1 })
  await h.turn(current, plan('nudge'), approved)
  t.mock.timers.setTime(h.route().deadline)
  await h.tick(10000)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().autoSendPending, false)
})

test('等待子任务结束期间用户输入使待发送建议失效', async t => {
  const h = await host(t, { autoSend: true })
  const deferred = Promise.withResolvers()
  h.services.subagents = { waitForTreeWork: () => deferred.promise }
  await h.turn(current)
  await h.tick(10000)
  assert.equal(h.calls.length, 0)
  h.fire('turn/start')
  deferred.resolve()
  await h.tick(10000)
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('前一轮的模型回复不能覆盖当前会话的建议', async t => {
  const h = await host(t, { autoSend: true })
  const deferred = Promise.withResolvers()
  await h.turn(current, deferred.promise)
  await h.turn([...current, human('新要求'), assistant('明白')], plan('nudge'), approved)
  deferred.resolve(plan('focus'))
  await h.tick(10000)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].content[0].text, progressText)
})

test('多次页面轮询仍只发一次，旧客户端不再拥有发送权', async t => {
  const h = await host(t, { autoSend: true })
  await h.turn(current, plan('nudge'), approved)
  for (let i = 0; i < 5; i++) assert.equal(h.route().autoSendAllowed, false)
  await h.tick(10000)
  await h.tick(10000)
  assert.equal(h.sent.length, 1)
  assert.equal(h.route().text, '')
})

test('失败后保留未投递建议，不重复发送', async t => {
  const h = await host(t, { autoSend: true })
  h.agent.followup = () => { throw new Error('收件箱不可用') }
  await h.turn(current, plan('nudge'), approved)
  await h.tick(10000)
  assert.equal(h.route().kind, 'deliveryError')
  assert.equal(h.route().text, progressText)
  assert.equal(h.route().autoSendPending, false)
})

test('不接管子代理、活动或暂停的原生目标，以及缺少有效身份的终态', async t => {
  const h = await host(t, { autoSend: true })
  h.session.header.delegationDepth = 1
  await h.turn(current)
  h.session.header.delegationDepth = 0
  for (const phase of ['active', 'paused', 'blocked', 'complete']) {
    h.values.goal = { goal: { phase } }
    await h.turn(current)
    assert.equal(h.route().kind, 'native')
  }
  assert.equal(h.calls.length, 0)
  assert.equal(h.sent.length, 0)
})

test('待发期间当前任务改变，取消点名但自动催促不停', async t => {
  const h = await host(t, { autoSend: true })
  const task = '核对数据'
  h.values.todos = [{ content: task, status: 'in_progress' }]
  await h.turn([...project, human(task), assistant('处理中。')], plan('focus'), approved)
  assert.equal(h.route().kind, 'focus')
  h.values.todos = [{ content: task, status: 'completed' }]
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.ok(!h.sent[0].content[0].text.includes(task))
})

test('未经复核的建议不会带入后台，模型故障后也能自动催进度', async t => {
  const h = await host(t, { autoSend: true })
  await h.turn(current, '自行开发未经用户确认的模块', plan('nudge'))
  assert.equal(JSON.parse(h.calls[1].text).复核反馈[0].code, 'invalid-plan')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.ok(!h.sent[0].content[0].text.includes('模块'))
})

test('用户开启只催进度后，待发送的任务名随即撤下', async t => {
  const h = await host(t, { autoSend: true })
  const task = '核查遗漏'
  h.values.todos = [{ content: task, status: 'in_progress' }]
  await h.turn([...project, human(task), assistant('在看。')], plan('focus'), approved)
  h.config.progressOnly = true
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.ok(!h.sent[0].content[0].text.includes(task))
})

test('新出现待办后，待发完成确认改为继续跟进', async t => {
  const h = await host(t, { autoSend: true })
  await h.turn([...current, ...tool('passed'), assistant('验证通过。')], plan('finish'), approved)
  assert.equal(h.route().text, COMPLETION_QUESTION)
  h.values.todos = [{ content: '核查遗漏', status: 'pending' }]
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, COMPLETION_QUESTION)
})

const hour = 3600_000

test('开启时即起算，读设置、读建议和修改时长都不会重置起点', async t => {
  const h = await host(t, { autoSend: true, autoFollowHours: 72 })
  const since = Date.now()
  await h.tick(hour)
  const active = h.settings()
  assert.equal(active.autoSend, true)
  assert.equal(active.autoFollowHours, 72)
  assert.equal(active.autoSendSince, since)
  assert.equal(active.deadline - active.now, 71 * hour)
  assert.equal(h.route().deadline, active.deadline)
  h.update({ autoFollowHours: 2, progressOnly: true })
  assert.equal(h.settings().deadline, since + 2 * hour)
  h.update({ enabled: false })
  await h.tick(hour)
  h.update({ enabled: true })
  assert.equal(h.settings().autoSendSince, since)
  assert.equal(h.settings().now, h.settings().deadline)
  await h.turn(current, plan('nudge'), approved)
  assert.equal(h.route().text, progressText)
  assert.equal(h.route().autoSendPending, false)
  await h.tick(hour)
  assert.equal(h.sent.length, 0)
  assert.equal(h.settings().deadline, since + 2 * hour)
})

test('时限届满后快速关开，无需轮询或打开会话即可重新获得完整时长', async t => {
  const h = await host(t, { autoSend: true, autoFollowHours: 1 })
  await h.tick(hour + 1)
  h.update({ autoSend: false })
  h.update({ autoSend: true })
  const since = Date.now()
  await h.tick(123)
  const reset = h.settings()
  assert.equal(reset.autoSendSince, since)
  assert.equal(reset.deadline - reset.now, hour - 123)
  await h.turn(current, plan('nudge'), approved)
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  h.update({ autoSend: false })
  assert.equal(h.settings().autoSend, false)
  assert.equal(h.settings().autoSendSince, 0)
  assert.equal(h.settings().deadline, 0)
  assert.equal(h.route().deadline, 0)
})

test('设置显示开启时已有会话及此后新建会话各自的期限，重新开启后统一重置', async t => {
  const h = await host(t, { autoSend: true, autoFollowHours: 1 })
  const initial = h.settings()
  await h.tick(60000)
  h.session.header.createdAt = Date.now()
  const id = h.session.id
  assert.equal(h.settings(id).sessionDeadline, Date.now() + hour)
  await h.turn(current, plan('nudge'), approved)
  const status = h.settings(id)
  assert.equal(status.deadline, initial.deadline)
  assert.equal(status.sessionDeadline, h.route().deadline)
  assert.equal(h.settings('unknown').sessionDeadline, undefined)
  assert.equal(h.settings().sessionDeadline, undefined)
  h.update({ autoSend: false })
  h.update({ autoSend: true })
  assert.equal(h.settings(id).deadline, Date.now() + hour)
  assert.equal(h.settings(id).sessionDeadline, undefined)
  assert.equal(h.route().deadline, h.settings().deadline)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
  assert.equal(h.route().text, progressText)
})

test('关开期间尚在生成的建议仅供手动采纳，不会被新时限补发', async t => {
  const h = await host(t, { autoSend: true })
  const pending = Promise.withResolvers()
  await h.turn(current, pending.promise, approved)
  h.update({ autoSend: false })
  h.update({ autoSend: true })
  pending.resolve(plan('nudge'))
  await h.tick(1)
  assert.equal(h.route().text, progressText)
  assert.equal(h.route().autoSendPending, false)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})
