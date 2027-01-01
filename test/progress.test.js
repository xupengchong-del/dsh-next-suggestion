import assert from 'node:assert/strict'
import test from 'node:test'
import { FULL_CHECK_PROMPT } from '../lib/progress.js'
import { host, assistant, automatic, human, project, plan, progressText, rejection, request, tool, message, approved } from './support/host.js'

const task = '修复导出失败'
const active = { status: 'in_progress', content: task }
const current = [...project, human(task), assistant('正在排查。')]
const invented = '增加一个新的支付模块。'

test('原话、单项进行中、语义复核均一致时才点名；模型的自写指令不会被采用', async t => {
  const h = await host(t)
  h.values.todos = [active, { status: 'completed', content: '排查' }]
  await h.turn(current, plan('focus', invented), approved)
  assert.ok(h.route().text.includes(task))
  assert.ok(!h.route().text.includes(invented))
  assert.equal(h.route().kind, 'focus')
  assert.equal(h.route().counts, '待办已完成 1/2，进行中 1')
  assert.equal(JSON.parse(h.calls[0].text).原话候选, task)
  assert.notEqual(h.calls[0].system, h.calls[1].system)
})

for (const [reason, todos, messages, config = {}] of [
  ['非原话', [{ ...active, content: '导出' }], current],
  ['多项进行中', [active, { ...active, content: '对账' }], current],
  ['待处理', [{ ...active, status: 'pending' }], current],
  ['已完成', [{ ...active, status: 'completed' }], current],
  ['无清单', null, current],
  ['原话已被用户撤销', [active], [...current, human('前面那条算了。'), assistant('收到。')]],
  ['原话被否定', [active], [...project, human('不要' + task), assistant('收到。')]],
  ['工具执行失败', [active], [...current, ...tool('err', { error: true }), assistant('排查中')]],
  ['只催进度', [active], current, { progressOnly: true }],
  ['上下文压缩', [active], [message('user', '摘要', 'compact-checkpoint'), ...current]],
]) {
  test('无法确定方向时只催进度 — ' + reason, async t => {
    const h = await host(t, config)
    h.values.todos = todos
    await h.turn(messages, plan('focus', invented), ...(config.progressOnly ? [] : [plan('nudge')]))
    const result = h.route()
    assert.equal(result.kind, 'nudge')
    assert.ok(result.text && !result.text.includes(task) && !result.text.includes(invented))
    assert.equal(h.calls.length, config.progressOnly ? 1 : 2)
  })
}

test('具体方向被否决且没有可靠替代时才回退到催促', async t => {
  const h = await host(t)
  h.values.todos = [active]
  await h.turn(current, plan('focus'), rejection('没有证据证明当前待办仍需处理。'), plan('nudge'))
  assert.equal(JSON.parse(h.calls[2].text).复核反馈[0].candidate.action, 'focus')
  assert.equal(h.route().kind, 'nudge')
  assert.ok(!h.route().text.includes(task))
})

test('复核否决夹带新需求的催促，不能原样转发', async t => {
  const h = await host(t)
  await h.turn(current, plan('nudge', invented), rejection('用户没有提出新增模块。'), plan('nudge', invented))
  assert.equal(h.calls.length, 3)
  assert.ok(!h.route().text.includes(invented))
  assert.equal(h.route().kind, 'nudge')
})

test('自由文本、损坏的协议和重复建议均回退，不会空转或停止', async t => {
  const h = await host(t)
  await h.turn(current, invented, plan('nudge'))
  const first = h.route().text
  assert.ok(first && first !== invented)
  await h.turn([...current, automatic(first), assistant('排查中。')], plan('nudge', first), plan('nudge'))
  assert.ok(h.route().text && h.route().text !== first)
  await h.turn(current, '{"action":', plan('nudge'))
  assert.equal(h.route().kind, 'nudge')
})

test('模型选择有效目标，长会话每四轮回顾且保留最近十二条，自动催促不变成需求', async t => {
  const h = await host(t, { promptAssertions: '优先完成验收' })
  const next = '这次以门店端的报表为准。'
  const messages = [...project, human(next), assistant('好的。')]
  for (let turn = 1; turn <= 16; turn++) {
    const text = progressText + turn
    await h.turn(messages, plan('nudge', text, 2), approved)
    assert.equal(h.route().text, text)
    const call = h.calls.at(-2)
    const input = JSON.parse(call.text)
    assert.ok(call.system.startsWith('【用户自定义要求'))
    assert.equal(input.本轮应回看项目目标, turn % 4 === 0)
    assert.equal(input.近期建议.length, Math.min(turn - 1, 12))
    assert.deepEqual(input.用户原话.map(item => item.text), [request, next])
    messages.push(automatic(text), assistant('收到，继续处理。'))
  }
})

test('新一轮压缩之后沿用已引用的真实目标，摘要不冒充新要求', async t => {
  const h = await host(t)
  await h.turn(current, plan('nudge'), approved)
  await h.turn([message('user', '摘要', 'compact-checkpoint'), automatic(progressText), assistant('继续')], plan('nudge', '继续核实。'), approved)
  const input = JSON.parse(h.calls.at(-2).text)
  assert.deepEqual(input.用户原话, [{ id: 1, text: request }])
})

test('首次检查只发一次，不从正在执行的具体事项抢走焦点', async t => {
  const h = await host(t)
  await h.turn(project, plan('nudge'), approved)
  assert.equal(h.route().text, FULL_CHECK_PROMPT)
  await h.turn([...project, automatic(FULL_CHECK_PROMPT), assistant('已核查')], plan('nudge', FULL_CHECK_PROMPT), plan('nudge'))
  assert.notEqual(h.route().text, FULL_CHECK_PROMPT)
})

test('被局部阻碍时先做独立事项，确无可做的工作且复核通过才等待', async t => {
  const h = await host(t)
  await h.turn(current, plan('blocked'))
  assert.equal(h.route().kind, 'independent')
  await h.turn([...current, automatic(h.route().text), assistant('确实需要授权。')], plan('blocked'), approved)
  assert.equal(h.route().kind, 'blocked')
  assert.equal(h.route().text, '')
})

test('模型判定用户暂缓时停止，无需命中中文关键词', async t => {
  const h = await host(t)
  await h.turn([...project, human('Let us leave it there.'), assistant('Sure.')], plan('idle'))
  assert.equal(h.route().text, '')
})

test('辅助模型失败四次后使用主模型，全部不可用时改为通用催促', async t => {
  const h = await host(t)
  const failures = Array(4).fill(new Error('离线'))
  await h.turn(current, ...failures, plan('nudge'), approved)
  assert.equal(h.route().text, progressText)
  assert.equal(h.calls.length, 6)
  await h.turn(current, ...failures, new Error('主模型不可用'))
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, progressText)
  assert.equal(h.calls.length, 11)
})

test('工作区只采用本轮最新变更统计，不额外读文件，不沿用上轮数字', async t => {
  const h = await host(t)
  h.services.workspaceChanges = { summary: () => ({
    turn: 1, total: 3, added: 11, deleted: 2, files: [{ path: 'secret-path' }],
  }) }
  const derive = h.session.deriveMessages
  h.session.deriveMessages = () => {
    h.fire('workspace/changes', { turn: 1 })
    return derive()
  }
  await h.turn(current, plan('nudge'), approved)
  assert.deepEqual(JSON.parse(h.calls[0].text).本轮记录.changes, { files: 3, added: 11, deleted: 2 })
  assert.ok(!h.calls[0].text.includes('secret-path'))
  h.session.deriveMessages = derive
  await h.turn([...current, automatic(progressText), assistant('继续。')], plan('nudge','逐项核实。'), approved)
  assert.equal(JSON.parse(h.calls[2].text).本轮记录.changes, undefined)
})
