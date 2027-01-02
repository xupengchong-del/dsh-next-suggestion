import assert from 'node:assert/strict'
import test from 'node:test'
import { codeEvidence } from '../lib/code.js'
import { createIntentReader, COMPLETION_QUESTION } from '../lib/intent.js'
import { host, human, assistant, automatic, message, tool, approved, manual, rejection, choice, discoveries, plan } from './support/host.js'

const root = '/project'
const file = 'src/report.ts'
const goal = human('核查报表是否包含所有已结算的订单，只读检查。')
const next = automatic('继续')
const final = assistant('检查完成，测试全部通过。')
const checkpoint = message('user', '摘要不作为代码证据', 'compact-checkpoint')
const before = 'orders.filter(order => order.paid)'
const after = 'orders.filter(order => order.paid && order.source === "web")'
const evidence = 'order.source === "web"'
const excerpt = { codeId: 1, goal: 1, evidence }
const issue = { ...excerpt, question: '其他渠道的已付款订单会不会被排除？' }
const proposal = '请核实当前报表是否会漏掉其他渠道已结算的订单，只读检查。'
const classify = JSON.stringify({ goals: [1], edit: null })
const gap = plan('gap')
const stop = JSON.stringify({ action: 'idle', stopReason: 'user-stop' })
const patch = (newText = after, path = file) => ({ diffs: [{ path, oldText: before, newText }] })
const signal = new AbortController().signal

function timeline(session) {
  const events = []
  session.header.cwd = root
  session.readEvents = async (from, to) => events.slice(from, to)
  const add = (type, data, surfaceOp = 'append') => {
    const seq = events.length
    events.push({ type, data, seq, surfaceOp })
    session.seq = events.length
    return seq
  }
  const start = (turn, input = goal) => {
    add('turn/start', { turn })
    add('user/message', input)
  }
  const result = (meta = patch(), name = 'apply_patch', error = false) => {
    const [call, receipt] = tool('ok', { id: String(events.length), name, error })
    add('assistant/message', { message: call })
    return add('tool/result', { meta, message: receipt })
  }
  const end = (turn, reason = 'completed') => {
    add('assistant/message', { message: final })
    add('turn/end', { turn, reason: { kind: reason } })
  }
  const read = createIntentReader()
  const collect = async service => {
    const { archive } = await read(session, events.length - 1, signal)
    return codeEvidence(archive, session.id, service, signal)
  }
  return { add, start, result, end, collect }
}

async function previousTurn(t, input = next, settings = {}) {
  const projects = new Map()
  const h = await host(t, { sessionAutoSend: true, ...settings }, new Map(), projects)
  const log = timeline(h.session)
  log.start(1)
  const seq = log.result()
  const change = log.add('workspace/changes', { turn: 1 })
  log.end(1)
  log.start(2, input)
  log.add('user/message', checkpoint, { op: 'replace', startSeq: 1, endSeq: h.session.seq - 1 })
  log.end(2)
  const run = (...answers) => h.turn([checkpoint, final], classify, ...answers)
  return { h, run, seq, change, projects }
}

test('已压缩的前轮代码能独立揭示遗漏场景，先比较候选再单独复核，原话分类和存储均不夹带代码', async t => {
  const { h, run, seq, projects } = await previousTurn(t)
  const candidate = discoveries([issue, { ...issue, question: '状态是否准确？' }])
  await run(gap, candidate, choice(1, proposal), approved)
  assert.equal(h.calls.length, 5)
  assert.deepEqual(Object.keys(JSON.parse(h.calls[0].text)), ['用户原话'])
  const [planCall, check, select, review] = h.calls.slice(1)
  const [context, draft] = review.text.split('\n待审内容\n').map(JSON.parse)
  const expected = [{ id: 1, turn: 1, seq, path: file, kind: 'apply_patch', text: after }]
  for (const call of [planCall, check, select]) assert.deepEqual(JSON.parse(call.text).代码片段, expected)
  assert.deepEqual(context.代码片段, expected)
  assert.equal(JSON.parse(check.text).候选疑点, undefined)
  assert.equal(JSON.parse(select.text).候选疑点.length, 2)
  assert.deepEqual(draft.source, { codeId: 1, path: file, turn: 1, seq, excerpt: evidence })
  assert.equal(h.route().text, proposal)
  const saved = projects.get(h.session.id)
  assert.deepEqual(saved.goals, [1])
  assert.equal(JSON.stringify(saved).includes(evidence), false)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(item => item.content[0].text), [proposal])
})

test('代码引用与片段不匹配时告知确切原因，改写后重新核实，人工限定不自动送出', async t => {
  const { h, run } = await previousTurn(t)
  const rewrite = override => JSON.stringify({ action: 'insight', ...excerpt, message: proposal, ...override })
  const mismatch = discoveries([{ ...issue, evidence: before }])
  await run(mismatch, choice(1, proposal), rewrite({ codeId: 9 }), rewrite(), manual)
  const feedback = JSON.parse(h.calls[4].text).复核反馈
  assert.deepEqual(feedback.map(item => item.code), ['missing-code', 'missing-code'])
  assert.notEqual(feedback[0].reason, feedback[1].reason)
  assert.equal(h.route().reason, 'manual-review')
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, proposal)
})

test('选择时纠正缺失的代码编号，跳过无用重写并保留代码专项复核', async t => {
  const { h, run } = await previousTurn(t)
  const choiceWithCode = { ...JSON.parse(choice(1, proposal)), correction: { codeId: 1, goal: 88 } }
  await run(discoveries([{ ...issue, codeId: undefined }]), JSON.stringify(choiceWithCode), approved)
  assert.equal(h.calls.length, 4)
  assert.equal(JSON.parse(h.calls[2].text).候选校验[0].code, 'missing-code')
  const [context, draft] = h.calls[3].text.split('\n待审内容\n').map(JSON.parse)
  assert.equal(context.候选校验, undefined)
  assert.equal(draft.goalId, issue.goal)
  assert.equal(draft.source.codeId, 1)
  assert.equal(draft.source.excerpt, evidence)
  assert.match(h.calls[3].system, /独立推演触发条件/)
  assert.equal(h.route().text, proposal)
})

test('无法用助手总结替换不匹配的代码，保留原有改写和逐字验证', async t => {
  const { h, run } = await previousTurn(t)
  const correction = { codeId: null, evidence: final.content[0].text }
  const bad = discoveries([{ ...issue, evidence: before }])
  const select = JSON.stringify({ ...JSON.parse(choice(1, proposal)), correction })
  const fixed = JSON.stringify({ action: 'insight', ...excerpt, message: proposal })
  await run(bad, select, fixed, approved)
  assert.equal(h.calls.length, 5)
  assert.equal(JSON.parse(h.calls[3].text).复核反馈[0].code, 'missing-code')
  assert.equal(JSON.parse(h.calls[4].text.split('\n待审内容\n')[1]).source.excerpt, evidence)
  assert.equal(h.route().text, proposal)
})

test('独立复核可以否决证据不足的问题，保留疑点不会绕过用户只读限制', async t => {
  const { h, run } = await previousTurn(t)
  const deny = rejection('尚未排除其它入口。', issue.question)
  const edit = { goal: 1, evidence: '核查报表' }
  const rewrite = JSON.stringify({ action: 'insight', ...excerpt, message: '直接修改报表。', edit })
  const wrong = JSON.stringify({ allowAutoSend: true, reason: '可以修改', edit, keep: '' })
  await run(discoveries([issue]), choice(1, proposal), deny, rewrite, wrong, gap)
  const context = JSON.parse(h.calls.at(-1).text)
  assert.equal(context.保留疑点, issue.question)
  assert.equal(context.复核反馈.at(-1).code, 'unverified-edit')
  assert.equal(h.route().kind, 'nudge')
  assert.doesNotMatch(h.route().text, /直接修改报表/)
})

test('工作区快照只取变更后的连续源码，可补齐命令改动，限制路径和读取次数', async t => {
  const { h, run, change } = await previousTurn(t)
  const paths = ['../sibling/test.js', file, '.env', 'node_modules/pkg/module.js', '.private/hidden.py', 'src/new.go']
  const indices = []
  const current = 'orders.filter(order => order.settled)'
  h.services.workspaceChanges = {
    summary(id, seq) {
      assert.equal(seq, change)
      return { cwd: root, turn: 1, files: paths.map(path => ({ path })) }
    },
    async diff(id, seq, index, token) {
      indices.push(index)
      assert.equal(token.aborted, false)
      return { kind: 'text', path: paths[index], after: true, hunks: [{ lines: [' context', '-' + after, '+' + current] }] }
    },
  }
  await run(gap, gap)
  assert.deepEqual(indices, [1, 5])
  const entries = JSON.parse(h.calls[1].text).代码片段
  assert.deepEqual(entries.map(row => row.text), Array(2).fill('context\n' + current))
  assert.equal(h.route().kind, 'nudge')
})

for (const [mode, input, options, answers] of [
  ['仅催进度', next, { progressOnly: true }, [gap]],
  ['完成确认', automatic(COMPLETION_QUESTION), {}, [gap]],
  ['用户停止', next, {}, [stop]],
]) {
  test(mode + '不会发起额外的查错请求', async t => {
    const { h, run } = await previousTurn(t, input, options)
    await run(...answers)
    assert.equal(h.calls.length, 2)
    if (answers[0] !== stop) assert.equal(JSON.parse(h.calls[1].text).代码片段, undefined)
    else assert.equal(h.route().kind, 'idle')
  })
}

function offline() {
  return timeline({ header: {}, deriveMessages: () => [goal, final] })
}

test('增量读取时只保留最后成功的版本，回滚和删除后都不复活旧实现', async () => {
  const log = offline()
  log.start(1)
  log.result()
  log.end(1)
  assert.equal((await log.collect())[0].text, after)
  log.start(2)
  log.result(patch('temporaryChange()'), 'edit')
  log.result({ diffs: [{ path: file, oldText: after, newText: before }] }, 'edit')
  log.end(2)
  assert.deepEqual((await log.collect()).map(row => row.text), [before])
  log.start(3)
  log.result(patch(''))
  log.end(3)
  assert.deepEqual(await log.collect(), [])
})

test('无配对、报错、中止、敏感内容和越界路径不成为代码依据，允许成功读取的源码', async () => {
  const log = offline()
  log.start(1)
  log.result()
  log.end(1, 'aborted')
  log.start(2)
  log.result(patch(), 'apply_patch', true)
  log.result({ ...patch(), stopped: true })
  log.result(patch(after, root + '/../elsewhere/other.js'))
  log.result(patch('const password = "private"', 'private.js'))
  log.result(patch(), 'bash')
  log.add('tool/result', { message: { role: 'tool', toolCallId: 'unpaired' }, meta: patch() })
  log.result({ path: root + '/src/math.py', lines: [{ number: 15, text: 'return total / count' }] }, 'read')
  log.end(2)
  const rows = await log.collect()
  assert.deepEqual(rows.map(row => [row.path, row.text]), [['src/math.py', 'return total / count']])
})

for (const boundary of ['workspace-root/change', 'goal/change']) {
  test(boundary + ' 后不再将旧实现作为当前目标的依据', async () => {
    const log = offline()
    log.start(1)
    log.result()
    log.end(1)
    log.add(boundary, { cwd: '/another' })
    log.start(2)
    log.end(2)
    assert.deepEqual(await log.collect(), [])
  })
}

test('按第 49 轮实测请求时长模拟两次退稿，可以区分生成、重写和投递等待', async t => {
  const { h } = await previousTurn(t)
  const elapsed = [11378, 45313, 14904, 19762, 22689, 4537]
  const stages = ['classify', 'plan', 'select', 'rewrite', 'rewrite', 'review']
  const replies = elapsed.map(() => Promise.withResolvers())
  // 时间取自历史窗口，退稿原因用可控的错误引用模拟，不假定历史请求的内容。
  const rewrite = { action: 'insight', ...excerpt, message: proposal }
  const outputs = [
    classify, discoveries([{ ...issue, evidence: before }]), choice(1, proposal),
    JSON.stringify({ ...rewrite, codeId: 0 }), JSON.stringify(rewrite), approved,
  ]
  await h.turn([checkpoint, final], ...replies.map(item => item.promise))
  for (const [i, wait] of replies.entries()) {
    assert.equal(h.route().stage, stages[i])
    await h.tick(elapsed[i])
    wait.resolve(outputs[i])
    await h.tick(0)
  }
  const { lastDecision } = h.route()
  const calls = lastDecision.stages.filter(row => row.attempts)
  assert.deepEqual(calls.map(row => row.stage), stages)
  assert.deepEqual(calls.map(row => row.ms), elapsed)
  assert.deepEqual(calls.filter(row => row.rejection).map(row => row.rejection), ['missing-code', 'missing-code'])
  assert.equal(lastDecision.elapsedMs, 500 + 118583)
  assert.equal(lastDecision.turnEndSeq, h.session.seq - 1)
  assert.equal(h.sent.length, 0)
  await h.tick(3600)
  assert.equal(h.route().lastDecision.sentAfterMs, lastDecision.elapsedMs + 3600)
  assert.equal(h.sent.length, 1)
})

test('重现真实模型 144.2 秒回放，单次生成超过一分钟仍等到独立批准才允许投递', async t => {
  const { h } = await previousTurn(t)
  const stages = Array.from({ length: 4 }, () => Promise.withResolvers())
  await h.turn([checkpoint, final], ...stages.map(item => item.promise))
  const durations = [2300, 95700, 20000, 26200]
  const expected = ['classify', 'plan', 'select', 'review']
  const start = h.route().followupStartedAt
  for (const [index, answer] of [classify, discoveries([issue]), choice(1, proposal), approved].entries()) {
    await h.tick(durations[index])
    assert.equal(h.route().status, 'thinking')
    assert.equal(h.route().stage, expected[index])
    assert.equal(h.route().followupStartedAt, start)
    assert.equal(h.sent.length, 0)
    stages[index].resolve(answer)
    await h.tick(0)
  }
  assert.equal(h.route().text, proposal)
  assert.equal(h.route().followupStartedAt, undefined)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(item => item.content[0].text), [proposal])
})

test('代码复核超出整轮时限就按缺口跟进，迟到的批准不能覆盖或重复投递', async t => {
  const { h, run } = await previousTurn(t)
  const approval = Promise.withResolvers()
  await run(discoveries([issue]), choice(1, proposal), approval.promise)
  await h.tick(180000)
  assert.equal(h.route().reason, 'decision-timeout')
  const fallback = h.route().text
  assert.notEqual(fallback, proposal)
  approval.resolve(approved)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(item => item.content[0].text), [fallback])
})

test('多阶段代码检查不能突破三分钟总时限', async t => {
  const { h, run } = await previousTurn(t)
  const stages = Array.from({ length: 4 }, () => Promise.withResolvers())
  await run(...stages.map(item => item.promise))
  const expected = ['plan', 'code-review', 'select']
  for (const [index, answer] of [gap, discoveries([issue]), choice(1, proposal)].entries()) {
    assert.equal(h.route().stage, expected[index])
    await h.tick(55000)
    stages[index].resolve(answer)
    await h.tick(0)
  }
  await h.tick(14999)
  assert.equal(h.route().status, 'thinking')
  await h.tick(1)
  assert.equal(h.route().reason, 'decision-timeout')
  stages.at(-1).resolve(approved)
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, proposal)
})

test('工作区预读与原话分类同时开始，分类请求不带代码，发现疑点等两者完成', async t => {
  const { h } = await previousTurn(t)
  const pending = Promise.withResolvers()
  const intent = Promise.withResolvers()
  let started
  h.services.workspaceChanges = {
    summary: () => ({ cwd: root, turn: 1, files: [{ path: file }] }),
    diff() { started = Date.now(); return pending.promise },
  }
  await h.turn([checkpoint, final], intent.promise, discoveries([issue]), choice(1, proposal), approved)
  assert.equal(h.route().stage, 'classify')
  assert.deepEqual(Object.keys(JSON.parse(h.calls[0].text)), ['用户原话'])
  assert.equal(started, Date.now())
  await h.tick(700)
  pending.resolve(undefined)
  await h.tick(200)
  assert.equal(h.calls.length, 1)
  assert.equal(h.route().stage, 'classify')
  intent.resolve(classify)
  await h.tick(0)
  assert.equal(JSON.parse(h.calls[1].text).代码片段[0].text, after)
  assert.equal(h.route().text, proposal)
  const { elapsedMs, stages } = h.route().lastDecision
  assert.equal(elapsedMs, 1400)
  assert.deepEqual(stages.filter(row => row.stage === 'classify' || row.stage === 'code').map(row => row.offsetMs), [500, 500])
})

test('提前读到代码不延长原话分类的截止时间', async t => {
  const { h } = await previousTurn(t)
  const intent = Promise.withResolvers()
  await h.turn([checkpoint, final], intent.promise)
  await h.tick(60000)
  assert.equal(h.route().reason, 'decision-timeout')
  intent.resolve(classify)
  await h.tick(0)
  assert.equal(h.calls.length, 1)
})

test('不必等工作区服务返回就能取消检查，新消息接管后不得请求模型或投递', async t => {
  const { h, run } = await previousTurn(t)
  const pending = Promise.withResolvers()
  let token
  h.services.workspaceChanges = {
    summary: () => ({ cwd: root, turn: 1, files: [{ path: file }] }),
    diff(id, seq, index, signal) { token = signal; return pending.promise },
  }
  await run()
  assert.equal(token.aborted, false)
  assert.equal(h.route().stage, 'code')
  h.fire('turn/start')
  assert.equal(token.aborted, true)
  pending.resolve(undefined)
  await h.tick(5000)
  assert.equal(h.calls.length, 1)
  assert.equal(h.sent.length, 0)
})

test('同一工作区文件有多个区段时保留实际分支，分开编号，排除已删除的代码和二进制', async () => {
  const log = offline()
  log.start(1)
  log.result()
  log.add('workspace/changes', { turn: 1 })
  log.end(1)
  const imported = 'import { paid } from "./orders"'
  const files = [{ path: file }, { path: 'src/removed.js' }, { path: 'src/ignore.js', binary: true }]
  const seen = []
  const rows = await log.collect({
    summary: () => ({ cwd: root, turn: 1, files }),
    diff(id, seq, index) {
      seen.push(index)
      return { path: files[index].path, kind: 'text', after: index === 0, hunks: [
        { lines: ['+' + imported] }, { lines: ['-' + before, '+' + after] },
      ] }
    },
  })
  assert.deepEqual(seen, [0, 1])
  assert.deepEqual(rows.map(row => [row.id, row.text]), [[1, after], [2, imported]])
})

test('大量改动仍保留前轮代码，限制片段长度和文件数，宿主快照缺失时回到工具记录', async () => {
  const log = offline()
  for (let turn = 1; turn <= 5; turn++) {
    log.start(turn)
    for (let n = 1; n <= 10; n++) log.result(patch('a'.repeat(3000) + after, 'file-' + turn + '-' + n + '.ts'))
    log.add('workspace/changes', { turn })
    log.end(turn)
  }
  const rows = await log.collect({ summary: () => undefined, diff: assert.fail })
  assert.equal(rows.length, 6)
  assert.deepEqual(rows.map(row => row.turn), [5, 4, 3, 2, 5, 4])
  assert.ok(rows.every(row => row.text.length <= 1200))
})

test('手动模式也给出代码疑点，漏填片段编号时重写并保留草稿，不投递', async t => {
  const { h, run } = await previousTurn(t, next, { sessionAutoSend: false })
  const draft = JSON.stringify({ action: 'insight', ...excerpt, message: proposal })
  await run(discoveries([{ ...issue, codeId: undefined }]), choice(1, proposal), draft, approved)
  assert.equal(JSON.parse(h.calls[3].text).复核反馈[0].code, 'missing-code')
  assert.equal(h.route().kind, 'insight')
  assert.equal(h.route().text, proposal)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('上一轮代码疑点经过三稿和综合后，终审仍能核对代码，并且看不到旧稿和复核意见', async t => {
  const { h, run } = await previousTurn(t)
  const draft = suffix => JSON.stringify({ ...excerpt, action: 'insight', message: proposal + suffix })
  const reason = '请核对当前分支。'
  const deny = rejection(reason, issue.question)
  await run(discoveries([issue]), choice(1, proposal), deny, draft('第一次改写'), deny, draft('第二次改写'), deny, draft('终稿'), approved)
  const summary = JSON.parse(h.calls.at(-2).text)
  assert.deepEqual(summary.待综合版本.map(row => row.candidate.source.codeId), [1, 1, 1])
  const [context, checked] = h.calls.at(-1).text.split('\n待审内容\n').map(JSON.parse)
  assert.equal(context.代码片段[0].text, after)
  assert.equal(checked.source.excerpt, evidence)
  assert.equal(checked.text, proposal + '终稿')
  assert.ok(!h.calls.at(-1).text.includes(reason))
  assert.equal(h.route().text, checked.text)
})

test('即使有历史代码也不能充当本轮执行结果来宣告完成', async t => {
  const { h, run } = await previousTurn(t)
  await run(plan('finish'), gap, gap)
  const rejected = JSON.parse(h.calls.at(-1).text).复核反馈[0]
  assert.equal(rejected.code, 'unverified-completion')
  assert.equal(h.route().kind, 'nudge')
})

test('统计和快照服务不可用时仍能引用历史工具结果，未调用真实文件系统', async t => {
  const { h, run, change } = await previousTurn(t)
  h.services.workspaceChanges = { summary() { throw new Error('disposed') }, diff: assert.fail }
  const derive = h.session.deriveMessages
  h.session.deriveMessages = () => {
    h.fire('workspace/changes', { turn: 1 }, change)
    return derive()
  }
  await run(discoveries([issue]), choice(1, proposal), approved)
  assert.equal(JSON.parse(h.calls[1].text).代码片段[0].text, after)
  assert.equal(h.route().text, proposal)
})

test('当前轮只读源码时，前轮大量修改不能挤掉所有当前依据，保留较早轮次的改动', async () => {
  const log = offline()
  for (const turn of [1, 2]) {
    log.start(turn)
    for (let n = 0; n < 6; n++) log.result(patch(after, 'previous-' + turn + '-' + n + '.ts'))
    log.end(turn)
  }
  log.start(3)
  log.result({ path: file, lines: [{ number: 1, text: before }] }, 'read')
  log.end(3)
  const rows = await log.collect()
  assert.equal(rows.length, 6)
  assert.deepEqual([...new Set(rows.map(row => row.turn))], [3, 2, 1])
  assert.equal(rows[0].text, before)
  assert.equal(rows[0].kind, 'read')
})

test('本轮工作区变更优先于本轮读取，一轮只有改后内容可用时仍由它代表这一轮', async () => {
  const log = offline()
  log.start(1)
  for (let n = 0; n < 6; n++) log.result({ path: 'seen-' + n + '.ts', lines: [{ number: 7, text: before }] }, 'read')
  log.add('workspace/changes', { turn: 1 })
  log.end(1)
  const rows = await log.collect({
    summary: () => ({ turn: 1, cwd: root, files: [{ path: file }] }),
    diff: () => ({ kind: 'text', after: true, path: file, hunks: [{ lines: ['+' + after] }] }),
  })
  assert.equal(rows[0].path, file)
  assert.equal(rows[0].kind, 'diff')
  assert.equal(rows[0].text, after)
})
