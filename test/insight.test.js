import assert from 'node:assert/strict'
import test from 'node:test'
import { SESSION_ON } from '../lib/shared.js'
import { READ_ONLY } from '../lib/intent.js'
import { host, assistant, automatic, human, message, plan, pick, rejection, tool, discoveries, choice, approved, manual, reviewJSON, alternative } from './support/host.js'

const goal = '夜间结算后门店要自动收到当日对账单。'
const correction = '门店只在手机上收，夜里没有人操作后台。'
const evidence = '管理员可以在后台选择门店并点击发送'
const report = '已完成，全部测试通过。' + evidence + '。'
const suggestion = '现在验证的是管理员手动发送。夜间无人操作，结算后门店也会自动收到对账单吗？请按这个实际流程核实。'
const exchange = [human(goal), assistant('先核实流程。'), human(correction), assistant(report)]
const insight = (patch = {}) => JSON.stringify({ action: 'insight', goal: 1, retain: [1, 2], evidence, message: suggestion, ...patch })
const reason = '仅能确认后台手动发送，无法断言夜间发送失败。'
const denied = rejection(reason)
const unsupported = '夜间发送已失败，请修复。'
const initial = insight({ message: unsupported })
const revised = '只展示了手动发送，结算后自动触发的结果能核实吗？'
const rewrite = insight({ message: revised })
const feedbackOf = call => JSON.parse(call.text).复核反馈
const reviewOf = call => call.text.split('\n待审内容\n').map(part => JSON.parse(part))
const finalText = '后台可以手工发送，请核实夜间结算后门店能否自动收到当天的对账单。'
const finalDraft = insight({ message: finalText })
const keepQuestion = '夜间结算后是否自动触发'
const lastVerdict = rejection('需明确核对门店是否收到。', keepQuestion)
const missingReason = rejection('')
const misleading = rejection('可续发只是一段引用，缺少独立证据。', '是否确实可续发？')
const exhausted = [...pick(initial), denied, rewrite, rejection('未核对实际收件。'), insight(), lastVerdict]

test('三稿分别匹配各自的意见，综合后独立核对，只记录和投递通过的终稿', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...exhausted, finalDraft, approved)
  assert.equal(h.calls.length, exhausted.length + 2)
  const [synthesis, finalReview] = h.calls.slice(-2)
  const { 待综合版本, ...original } = JSON.parse(synthesis.text)
  assert.deepEqual(待综合版本.map(v => v.candidate.text), [unsupported, revised, suggestion])
  assert.deepEqual(待综合版本.map(v => v.reason), [reason, '未核对实际收件。', JSON.parse(lastVerdict).reason])
  assert.equal(待综合版本[2].keep, keepQuestion)
  assert.ok(待综合版本.every(v => v.candidate.source.excerpt === evidence))
  assert.deepEqual(original, JSON.parse(h.calls[0].text))
  assert.notEqual(synthesis.system, h.calls[3].system)
  const [context, candidate] = reviewOf(finalReview)
  assert.deepEqual(context, original)
  assert.equal(candidate.text, finalText)
  assert.equal(finalReview.system, h.calls[2].system)
  assert.equal(h.route().text, finalText)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [finalText])
  await h.turn([...exchange, automatic(finalText), assistant(report)], plan('idle'))
  assert.deepEqual(JSON.parse(h.calls.at(-1).text).近期建议, [finalText])
})

for (const [scenario, replies] of [
  ['终审未通过', [finalDraft, denied]],
  ['终审只给否决词', [finalDraft, '不通过']],
  ['终审否决缺少原因也不补问', [finalDraft, missingReason]],
  ['终审只在解释中提及续发', [finalDraft, misleading]],
  ['终审只允许手动采纳', [finalDraft, manual]],
  ['重复被否决的最后一稿', [insight()]],
  ['终稿引用不存在的证据', [insight({ message: finalText, evidence: '不存在的摘录' })]],
  ['终稿尝试宣布完成', [plan('finish')]],
  ['终稿明确没有可靠发现', [plan('nudge', unsupported)]],
  ['综合输出无效', ['{}']],
]) {
  test('综合阶段不能再次重写或放行旧稿 — ' + scenario, async t => {
    const h = await host(t, { sessionAutoSend: true })
    await h.turn(exchange, ...exhausted, ...replies)
    assert.equal(h.calls.length, exhausted.length + replies.length)
    assert.equal(h.route().kind, 'nudge')
    await h.tick(10000)
    assert.equal(h.sent.length, 1)
    assert.ok(![unsupported, revised, suggestion, finalText].includes(h.sent[0].content[0].text))
  })
}

test('第三次明确否决但缺少原因时补问原因，手动模式可保留经终审认可的追问', async t => {
  const h = await host(t)
  await h.turn(exchange, ...exhausted.slice(0, -1), missingReason, lastVerdict, finalDraft, manual)
  assert.equal(JSON.parse(h.calls.at(-2).text).待综合版本.at(-1).keep, keepQuestion)
  assert.equal(h.route().text, finalText)
  await h.tick(10000)
  assert.equal(h.sent.length, 0)
})

test('综合发现用户已经暂停时不投递进度催促', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...exhausted, plan('idle'))
  assert.equal(h.route().kind, 'idle')
  await h.tick(10000)
  assert.equal(h.sent.length, 0)
})

const receiptBlock = '验证范围：\n\n```text\n管理端\n移动端\n人工触发\n```'
const flatReceipt = '验证范围： 管理端 移动端 人工触发'
const withBlock = block => [human(goal), assistant(report + '\n' + block)]
const citing = excerpt => insight({ message: finalText, evidence: excerpt })

test('终稿将多行证据写成一行，复审仍拿到同一连续区间的逐字原文', async t => {
  const h = await host(t)
  await h.turn(withBlock(receiptBlock), ...exhausted, citing(flatReceipt), approved)
  const [, candidate] = reviewOf(h.calls.at(-1))
  assert.equal(candidate.source.excerpt, receiptBlock.slice(0, receiptBlock.lastIndexOf('\n')))
  assert.equal(h.route().text, finalText)
})

for (const [change, block] of [
  ['中间有其他内容', receiptBlock.replace('移动端', '未验证\n移动端')],
  ['原文有多处匹配', [receiptBlock, receiptBlock].join('\n')],
  ['数字不同', receiptBlock.replace('人工触发', '人工触发2')],
  ['原文超长', receiptBlock.replace('移动端', '\n'.repeat(260) + '移动端')],
]) {
  test('不得把不可靠的摘录恢复为有效证据 — ' + change, async t => {
    const h = await host(t)
    await h.turn(withBlock(block), ...exhausted, citing(flatReceipt))
    assert.equal(h.route().kind, 'nudge')
    assert.ok(h.warnings.some(msg => msg.includes('missing-evidence')))
  })
}

for (const reviewing of [false, true]) {
  test((reviewing ? '终审' : '综合') + '期间用户接管，终稿与催促都不会投递', async t => {
    const h = await host(t, { sessionAutoSend: true })
    const late = Promise.withResolvers()
    await h.turn(exchange, ...exhausted, ...(reviewing ? [finalDraft] : []), late.promise)
    assert.equal(h.route().status, 'thinking')
    h.fire('turn/start')
    late.resolve(reviewing ? approved : finalDraft)
    await h.tick(10000)
    assert.equal(h.sent.length, 0)
  })
}

const candidates = [
  { goal: 2, evidence: report, question: '只验证了管理员使用的设备吗？' },
  { goal: 1, evidence, question: '是否真的需要人工操作？' },
]
const combined = discoveries(candidates, { choice: 2, message: suggestion })

test('手动建议一次选稿，复核只看选中项，途中勾选也不自动发送', async t => {
  const h = await host(t)
  h.session.messages = exchange
  const review = Promise.withResolvers()
  h.respond(combined, review.promise)
  h.fire('turn/start')
  h.fire('turn/end', { reason: { kind: 'completed' } })
  await h.tick(100)
  assert.equal(h.route().stage, 'review')
  assert.equal(h.route().text, '')
  assert.equal(h.calls.length, 2)
  const [, draft] = reviewOf(h.calls[1])
  assert.equal(draft.goalId, 1)
  assert.equal(draft.source.excerpt, evidence)
  assert.ok(!h.calls[1].text.includes(candidates[0].question))
  await h.setSessionAuto(SESSION_ON)
  review.resolve(approved)
  await h.tick(1)
  assert.equal(h.route().text, suggestion)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('自动发送即使收到合并草稿也要独立选稿、复核', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, combined, choice(2, revised), approved)
  assert.deepEqual(h.route().lastDecision.stages.filter(row => row.attempts).map(row => row.stage), ['plan', 'select', 'review'])
  assert.equal(h.route().text, revised)
})

test('手动候选去重后不能沿用旧编号，回退到单独比较', async t => {
  const h = await host(t)
  await h.turn(exchange, discoveries([candidates[0], ...candidates], { choice: 2, message: unsupported }), choice(2, suggestion), approved)
  assert.equal(h.calls.length, 3)
  assert.equal(h.route().text, suggestion)
})

test('先找出不同疑点，再从中选一个，复审只看选中项与原始证据', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const [first, second] = candidates
  const select = JSON.stringify({ ...JSON.parse(choice(2, suggestion)), goal: 2, evidence: report })
  await h.turn(exchange, discoveries([first, first, second]), select, approved)
  const [discovery, ranking, review] = h.calls
  assert.equal(h.calls.length, 3)
  assert.equal(new Set(h.calls.map(call => call.system)).size, 3)
  const { 候选疑点, ...base } = JSON.parse(ranking.text)
  assert.deepEqual(候选疑点, [{ id: 1, ...first }, { id: 2, ...second }])
  assert.deepEqual(base, JSON.parse(discovery.text))
  const [context, candidate] = reviewOf(review)
  assert.deepEqual(context, base)
  assert.equal(candidate.goalId, second.goal)
  assert.equal(candidate.source.excerpt, second.evidence)
  assert.equal(candidate.text, suggestion)
  assert.ok(!review.text.includes(first.question))
  await h.tick(5000)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [suggestion])
})

test('可在比较时同时修正无效目标和出处，原始错误、修正说明和伪造授权都不传给复核', async t => {
  const h = await host(t)
  const bad = '虚构的候选依据'
  const [find, select] = pick(insight({ goal: 99, evidence: bad }))
  const correction = { goal: 1, evidence, message: unsupported, edit: { goal: 1, evidence: goal } }
  await h.turn(exchange, find, JSON.stringify({ ...JSON.parse(select), correction }), approved)
  assert.equal(h.calls.length, 3)
  const errors = JSON.parse(h.calls[1].text).候选校验
  assert.deepEqual(errors.map(item => [item.id, item.code]), [[1, 'uncertain-goal'], [1, 'missing-evidence']])
  const [context, sent] = reviewOf(h.calls[2])
  assert.deepEqual(context, JSON.parse(h.calls[0].text))
  assert.ok(!h.calls[2].text.includes(bad))
  assert.equal(sent.goal, goal)
  assert.equal(sent.source.excerpt, evidence)
  assert.equal(sent.edit, undefined)
  assert.equal(sent.text, suggestion)
  assert.equal(h.route().text, sent.text)
})

test('其他候选有错也不能替换所选候选的有效引用，独立否决仍要重写', async t => {
  const h = await host(t)
  const issues = [{ goal: 1, evidence, question: keepQuestion }, { goal: 0, question: revised }]
  const select = { ...JSON.parse(choice(1, unsupported)), correction: { goal: 2, evidence: report } }
  await h.turn(exchange, discoveries(issues), JSON.stringify(select), denied, rewrite, approved)
  const [, sent] = reviewOf(h.calls[2])
  assert.equal(sent.goal, goal)
  assert.equal(sent.source.excerpt, evidence)
  assert.equal(feedbackOf(h.calls[3])[0].reason, reason)
  assert.equal(h.route().text, revised)
})

const readOnlyChoice = message => JSON.stringify({ ...JSON.parse(choice(1, message)), edit: null })
const limit = 123
test('只读说明预留字数，刚好达限的正文不裁剪、不改写，完整消息通过独立复核', async t => {
  const h = await host(t)
  const raw = suggestion.padEnd(limit, '核')
  await h.turn(exchange, pick(initial)[0], readOnlyChoice(raw), approved)
  assert.equal(h.calls.length, 3)
  assert.ok(h.calls[1].system.includes('正文最多' + limit + '字'))
  const [, reviewed] = reviewOf(h.calls[2])
  assert.equal(reviewed.text.length, 160)
  assert.ok(reviewed.text.includes(raw) && reviewed.text.endsWith(READ_ONLY))
  assert.equal(h.route().text, reviewed.text)
})

test('超出只读预算时给出准确字数，改短后重新核对，复核仍能看到只读限制', async t => {
  const h = await host(t)
  const raw = suggestion.padEnd(limit + 1, '核')
  await h.turn(exchange, pick(initial)[0], readOnlyChoice(raw), insight({ edit: null }), approved)
  const [feedback] = feedbackOf(h.calls[2])
  assert.ok(feedback.reason.includes(String(raw.length)) && feedback.reason.includes(String(limit)))
  assert.equal(h.route().lastDecision.stages.find(row => row.stage === 'select').rejection, 'message-too-long')
  assert.equal(h.calls.length, 4)
  const [, reviewed] = reviewOf(h.calls[3])
  assert.ok(reviewed.text.includes(suggestion) && reviewed.text.endsWith(READ_ONLY))
  assert.equal(h.route().text, reviewed.text)
})

test('复核保留可核实的疑点并退回无依据的断言，修正后重新独立审核', async t => {
  const h = await host(t)
  const keep = '验证是否有夜间自动触发的证据'
  const verdict = rejection(reason, keep)
  await h.turn(exchange, ...pick(initial), verdict, rewrite, approved)
  const [feedback] = feedbackOf(h.calls[3])
  assert.equal(feedback.reason, reason)
  assert.equal(feedback.keep, keep)
  const scoped = JSON.parse(h.calls[3].text)
  assert.equal(scoped.保留疑点, keep)
  assert.equal(scoped.候选疑点, undefined)
  assert.ok(!h.calls[3].system.includes(keep))
  assert.ok(!h.calls[4].text.includes(keep))
  assert.equal(h.route().text, revised)
})

test('候选编号无效时返回程序反馈，只有修正且获批的建议能发送', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const [list] = pick(initial)
  await h.turn(exchange, list, choice(99, unsupported), rewrite, approved)
  assert.equal(feedbackOf(h.calls[2])[0].code, 'invalid-choice')
  assert.equal(reviewOf(h.calls[3])[1].text, revised)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [revised])
})

test('程序校验失败与复核否决共享两次重写机会，错误摘录只送回生成模型', async t => {
  const h = await host(t)
  const bad = '伪造的工具输出'
  await h.turn(exchange, ...pick(insight({ evidence: bad })), initial, denied, rewrite, denied, finalDraft, approved)
  assert.equal(h.calls.length, 8)
  const [local, review] = feedbackOf(h.calls[4])
  assert.equal(local.code, 'missing-evidence')
  assert.equal(local.candidate.excerpt, bad)
  assert.equal(review.reason, reason)
  assert.ok(!h.calls[3].text.includes(bad) && !h.calls[5].text.includes(bad))
  const versions = JSON.parse(h.calls[6].text).待综合版本
  assert.deepEqual(versions.slice(0, 2), [local, review])
  assert.equal(versions[2].candidate.text, revised)
  assert.ok(!h.calls[7].text.includes(bad))
  assert.equal(h.route().text, finalText)
})

test('比较期间用户接管，后到的选择不触发重写或复审', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const [list, selection] = pick(initial)
  const pending = Promise.withResolvers()
  await h.turn(exchange, list, pending.promise)
  h.fire('turn/start')
  pending.resolve(selection)
  await h.tick(10000)
  assert.equal(h.calls.length, 2)
  assert.equal(h.sent.length, 0)
})

test('否决原因只给生成模型，复审独立核实原始证据，只有通过的新稿被记录和投递', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...pick(initial), denied, rewrite, approved)
  assert.equal(h.calls.length, 5)
  const [original, candidate] = reviewOf(h.calls[2])
  const { 复核反馈, 候选疑点, ...context } = JSON.parse(h.calls[3].text)
  assert.deepEqual(候选疑点, JSON.parse(h.calls[1].text).候选疑点)
  assert.deepEqual(复核反馈, [{ candidate, reason }])
  assert.equal(candidate.text, unsupported)
  assert.deepEqual(context, original)
  const [fresh, replacement] = reviewOf(h.calls[4])
  assert.deepEqual(fresh, original)
  assert.equal(replacement.text, revised)
  assert.equal(replacement.source.excerpt, evidence)
  assert.equal(h.calls[2].system, h.calls[4].system)
  assert.ok(!h.calls.some(call => call.system.includes(reason)))
  assert.equal(h.route().text, revised)
  await h.tick(5000)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [revised])
  await h.turn([...exchange, automatic(revised), assistant(report)], plan('idle'))
  assert.deepEqual(JSON.parse(h.calls.at(-1).text).近期建议, [revised])
  assert.ok(!h.warnings.some(msg => msg.includes(reason)))
})

test('明确否决缺少原因先补问，重写两次均带上此前的具体反馈', async t => {
  const h = await host(t)
  const secondReason = '还需要核对门店实际收到的结果。'
  await h.turn(exchange, ...pick(initial), missingReason, denied, rewrite, rejection(secondReason), insight(), approved)
  assert.equal(h.calls.length, 8)
  assert.equal(h.calls[2].text, h.calls[3].text)
  assert.notEqual(h.calls[2].system, h.calls[3].system)
  assert.deepEqual(feedbackOf(h.calls[6]).map(item => [item.candidate.text, item.reason]),
    [[unsupported, reason], [revised, secondReason]])
  assert.equal(h.route().text, suggestion)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('复核另提的发现也受同一重写上限约束，综合仍无可靠结果只催一次', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, plan('nudge'), alternative(initial), denied, rewrite, denied, insight(), denied, plan('nudge'))
  assert.equal(h.calls.length, 8)
  assert.equal(h.route().kind, 'nudge')
  assert.equal(feedbackOf(h.calls[3])[0].candidate.text, unsupported)
  await h.tick(10000)
  assert.equal(h.sent.length, 1)
  assert.ok(![suggestion, unsupported, revised].includes(h.sent[0].content[0].text))
})

for (const [name, invalid] of [
  ['原样退回', initial],
  ['伪造依据', insight({ evidence: '凭空捏造的结果' })],
  ['跨行指令', insight({ message: revised + '\n' + unsupported })],
]) {
  test('重写仍不合格时，剩余额度内修正且跳过无效稿复审 — ' + name, async t => {
    const h = await host(t)
    await h.turn(exchange, ...pick(initial), denied, invalid, rewrite, approved)
    assert.equal(h.calls.length, 6)
    assert.equal(feedbackOf(h.calls[4]).length, 2)
    assert.equal(h.route().text, revised)
  })
}

test('完成判断被否决可以重新发现问题，重写后的追问仍受手动模式限制', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn([...exchange.slice(0, -1), ...tool('ok'), assistant(report)], plan('finish'), denied, rewrite, manual)
  assert.equal(feedbackOf(h.calls[2])[0].candidate.action, 'finish')
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, revised)
})

test('复核只依据布尔值授权，原因和保留疑点中的结论词只用于改稿', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...pick(initial), misleading, rewrite, approved)
  assert.equal(h.calls.length, 5)
  const revision = JSON.parse(h.calls[3].text)
  const { reason, keep } = JSON.parse(misleading)
  assert.equal(revision.保留疑点, keep)
  assert.equal(revision.复核反馈[0].reason, reason)
  assert.deepEqual(reviewOf(h.calls[4])[0], reviewOf(h.calls[2])[0])
  await h.tick(5000)
  assert.deepEqual(h.sent.map(m => m.content[0].text), [revised])
})

for (const [stage, steps, text] of [
  ['普通复核', pick(insight()), suggestion],
  ['终审', [...exhausted, finalDraft], finalText],
]) {
  test(stage + '接受有保留疑点的布尔批准，不按理由中的否定词拒绝', async t => {
    const h = await host(t, { sessionAutoSend: true })
    const decision = reviewJSON(true, '未断言流程不通过，核查范围有依据。', keepQuestion)
    await h.turn(exchange, ...steps, decision)
    assert.equal(h.route().kind, 'insight')
    assert.equal(h.route().text, text)
    assert.equal(h.route().autoSendPending, true)
    await h.tick(5000)
    assert.deepEqual(h.sent.map(m => m.content[0].text), [text])
  })
}

const malformedReviews = [
  ['旧式批准词', '可续发'],
  ['旧式结论字段', JSON.stringify({ verdict: '可续发', reason, keep: '' })],
  ['字符串', reviewJSON('true', reason)],
  ['数字', reviewJSON(1, reason)],
  ['空值', reviewJSON(null, reason)],
  ['理由空白', reviewJSON(true, '  ')],
  ['遗漏许可字段', JSON.stringify({ reason, keep: keepQuestion })],
  ['遗漏复核原因', JSON.stringify({ allowAutoSend: true, keep: '' })],
  ['疑点非文本', reviewJSON(true, reason, [])],
  ['缺少疑点字段', JSON.stringify({ allowAutoSend: true, reason })],
  ['同时要求人工', reviewJSON(true, reason, '', { manualOnly: true })],
  ['夹带新提案', reviewJSON(true, reason, '', { alternative: JSON.parse(initial) })],
  ['夹带新指令', reviewJSON(true, reason, '', { action: 'insight', message: revised })],
]
for (const [name, raw] of malformedReviews) {
  test('普通复核与终审同样拒绝无效授权 — ' + name, async t => {
    const h = await host(t, { sessionAutoSend: true })
    for (const steps of [pick(initial), [...exhausted, finalDraft]]) {
      const count = h.calls.length
      await h.turn(exchange, ...steps, raw)
      assert.equal(h.calls.length - count, steps.length + 1)
      assert.equal(h.route().kind, 'nudge')
      assert.ok(![unsupported, finalText].includes(h.route().text))
    }
  })
}

for (const [name, replies] of [
  ['补问原因改口批准', [missingReason, approved]],
  ['重写自称完成', [denied, plan('finish')]],
  ['重写自称阻塞', [denied, plan('blocked')]],
  ['重写声明没有可靠发现', [denied, plan('nudge', unsupported)]],
]) {
  test('否决后不得绕过审核 — ' + name, async t => {
    const h = await host(t)
    await h.turn(exchange, ...pick(initial), ...replies)
    assert.equal(h.route().kind, 'nudge')
    assert.ok(![unsupported, revised].includes(h.route().text))
  })
}

test('重写时用户开启新一轮，旧候选和催促均不投递', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const pending = Promise.withResolvers()
  await h.turn(exchange, ...pick(initial), denied, pending.promise)
  assert.equal(h.route().status, 'thinking')
  assert.equal(h.route().autoSendPending, false)
  h.fire('turn/start')
  pending.resolve(rewrite)
  await h.tick(10000)
  assert.equal(h.calls.length, 4)
  assert.equal(h.sent.length, 0)
})

test('反馈被截断或重写中断时只重试该阶段，不采纳残片', async t => {
  const h = await host(t)
  const cut = text => ({ text, finish: 'max-tokens' })
  await h.turn(exchange, ...pick(initial), cut(approved), denied, cut(initial), rewrite, approved)
  assert.equal(h.route().text, revised)
  assert.equal(h.calls.length, 7)
  assert.deepEqual(h.calls[2], h.calls[3])
  assert.deepEqual(h.calls[4], h.calls[5])
  assert.equal(feedbackOf(h.calls[5]).length, 1)
})

test('损坏的否决反馈不能作为授权或泄漏到日志', async t => {
  const h = await host(t)
  const privateText = '拒稿私有内容'
  await h.turn(exchange, ...pick(initial), '{' + privateText + '}')
  assert.equal(h.route().kind, 'nudge')
  assert.ok(h.warnings.some(msg => msg.includes('review-rejected')))
  assert.ok(!h.warnings.some(msg => msg.includes(privateText)))
})

test('只催进度模式下否决不触发具体建议重写', async t => {
  const h = await host(t, { progressOnly: true })
  await h.turn(exchange, plan('nudge', unsupported), denied)
  assert.equal(h.calls.length, 2)
  assert.equal(h.route().kind, 'nudge')
  assert.notEqual(h.route().text, unsupported)
})

test('重写发现用户已停止时无催促', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...pick(initial), denied, plan('idle'))
  assert.equal(h.route().kind, 'idle')
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('不等用户点破，首轮没有待办也能提出原目标与交付结果之间的具体问题', async t => {
  const h = await host(t)
  await h.turn([human(goal), assistant(report)], ...pick(insight()), approved)
  assert.equal(h.route().kind, 'insight')
  assert.equal(h.route().text, suggestion)
  assert.equal(h.route().autoSendPending, false)
  const input = JSON.parse(h.calls[0].text)
  assert.equal(input.本轮答复, report)
  assert.equal(input.原话候选, null)
  assert.ok(h.calls[2].text.includes(evidence))
  assert.ok(h.calls[2].text.includes(suggestion))
  assert.notEqual(h.calls[0].system, h.calls[2].system)
  await h.tick(5000)
  assert.equal(h.sent.length, 0)
})

test('可以用工具返回发现验证范围遗漏，待办全勾选也不掩盖差距', async t => {
  const h = await host(t, { sessionAutoSend: true })
  h.values.todos = [{ status: 'completed', content: '验证导出' }]
  const result = '输入 426 条，文件实际写入 100 条'
  const question = '你说已全部导出，实测文件却只有 100 条。请核实其余记录去了哪里，补齐后重新对账。'
  const messages = [human('报表要导出选中范围内的全部记录。'), ...tool(result), assistant('已全部导出，测试通过。')]
  await h.turn(messages, ...pick(insight({ evidence: result, message: question })), approved)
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
    const h = await host(t, config)
    const drafts = pick(insight(patch))
    await h.turn([...exchange.slice(0, -1), ...tool('ok'), assistant(report)], ...(config.progressOnly ? [drafts[0]] : [...drafts, plan('nudge')]))
    assert.equal(h.calls.length, config.progressOnly ? 1 : 3)
    assert.equal(h.route().kind, 'nudge')
    assert.notEqual(h.route().text, suggestion)
  })
}

test('独立复核发现原要求已改变，不能继续沿用旧意图', async t => {
  const h = await host(t, { sessionAutoSend: true })
  const change = '前面的自动投递先取消，这次只做后台手动发送。'
  await h.turn([...exchange, human(change), assistant(report)], ...pick(insight()), rejection('用户已取消自动投递。'), plan('nudge'))
  assert.ok(h.calls[2].text.includes(change))
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

for (const sessionAutoSend of [true, false]) {
  test('复核只认可追问，自动发送=' + sessionAutoSend, async t => {
    const h = await host(t, { sessionAutoSend })
    await h.turn(exchange, ...pick(insight()), manual)
    assert.equal(h.route().kind, sessionAutoSend ? 'nudge' : 'insight')
    assert.equal(h.route().text === suggestion, !sessionAutoSend)
    await h.tick(5000)
    assert.equal(h.sent.length, Number(sessionAutoSend))
    assert.ok(!h.sent.some(item => item.content[0].text === suggestion))
  })
}

test('待发送时打开只催进度，具体问题不进入收件箱', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...pick(insight()), approved)
  assert.equal(h.route().autoSendPending, true)
  h.update({ progressOnly: true })
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

test('用户工作场景和纠正跨长会话保留，只能记住原话，不能把建议当成用户意图', async t => {
  const h = await host(t)
  const story = [human('另一个话题。'), assistant('了解。'), ...exchange]
  await h.turn(story, ...pick(insight({ goal: 2, retain: [3, 455, '模型捏造'] })), approved)
  const turns = Array.from({ length: 25 }, (_, i) => [human('核对第' + i + '份记录。'), assistant('已核对。')]).flat()
  await h.turn([...story, automatic(suggestion), ...turns], plan('nudge'), approved)
  const input = JSON.parse(h.calls[3].text)
  const users = input.用户原话.map(item => item.text)
  assert.ok(users.includes(correction))
  assert.ok(users.includes(goal))
  assert.ok(!users.includes(suggestion))
  assert.ok(!users.includes('模型捏造'))
  assert.equal(users.at(-1), turns.at(-2).content[0].text)
  assert.deepEqual(users, story.concat(turns).filter(m => m.role === 'user').map(m => m.content[0].text))
  await h.turn([message('user', '压缩时的概括', 'compact-checkpoint'), automatic(h.route().text), assistant('再核查。')], plan('nudge', '继续核实结果。'), approved)
  assert.ok(JSON.parse(h.calls[5].text).用户原话.some(item => item.text === correction))
})

test('自动跟进中的要求不成为新目标，旧问题不能重复发送', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, ...pick(insight()), approved)
  await h.tick(5000)
  await h.turn([...exchange, h.sent[0], assistant(report)], ...pick(insight()), plan('nudge'))
  assert.equal(h.route().kind, 'nudge')
  assert.equal(h.calls.length, 6)
  assert.deepEqual(JSON.parse(h.calls[3].text).用户原话.map(item => item.text), [goal, correction])
})

for (const [name, replies] of [
  ['通过', [approved]],
  ['否决', [rejection('缺少自动运行的证据。'), plan('nudge')]],
  ['仅供手动', [manual]],
  ['非 JSON', ['可续发，但还有疑问']],
]) {
  test('初判漏看时，复核发现的问题还要独立审核 — ' + name, async t => {
    const h = await host(t, { sessionAutoSend: true })
    await h.turn([...exchange.slice(0, -1), ...tool('tests passed'), assistant(report)], plan('finish'), alternative(insight()), ...replies)
    assert.equal(h.calls.length, 2 + replies.length)
    assert.equal(new Set(h.calls.slice(0, 3).map(call => call.system)).size, 3)
    assert.ok(h.calls[2].text.includes(suggestion))
    assert.equal(h.route().kind, replies[0] === approved ? 'insight' : 'nudge')
    await h.tick(5000)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].content[0].text === suggestion, replies[0] === approved)
  })
}

test('有结论但证据只出现在待办写入或被截掉的结果中，不得当成发现', async t => {
  const h = await host(t)
  const padded = 'x'.repeat(1400)
  const calls = Array.from({ length: 20 }, (_, i) => tool(i === 9 ? evidence : padded, { id: String(i) })).flat()
  await h.turn([human(goal), ...calls, ...tool(evidence, { name: 'todo_write' }), assistant('已更新。')], ...pick(insight()), plan('nudge'))
  const input = JSON.parse(h.calls[0].text)
  assert.ok(input.本轮记录.omitted > 0)
  assert.equal(input.本轮工具证据[0].index, 0)
  assert.equal(input.本轮工具证据.at(-1).index, 20)
  assert.ok(!input.本轮工具证据.some(entry => entry.index === 9))
  assert.equal(h.route().kind, 'nudge')
  assert.equal(h.calls.length, 3)
})

test('工具调用缺少结果时，即使建议通过复核也不自动下达具体指令', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn([...exchange.slice(0, -1), tool('ok')[0], assistant(report)], ...pick(insight()), approved)
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

test('原话仅在压缩前可见时，可以参考其含义，不授予自动发送具体任务的权限', async t => {
  const h = await host(t, { sessionAutoSend: true })
  await h.turn(exchange, plan('nudge'), approved)
  const prior = h.route().text
  await h.turn([message('user', '压缩内容', 'compact-checkpoint'), automatic(prior), assistant(report)], ...pick(insight()), approved)
  assert.deepEqual(JSON.parse(h.calls[2].text).仅从历史保留的编号, [1])
  assert.equal(h.route().kind, 'nudge')
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})

test('从复核到投递前任务已变更，旧问题失效', async t => {
  const h = await host(t, { sessionAutoSend: true })
  h.values.todos = [{ status: 'in_progress', content: '手动投递' }]
  await h.turn(exchange, ...pick(insight()), approved)
  h.values.todos = [{ status: 'in_progress', content: '已切换到自动投递验证' }]
  await h.tick(5000)
  assert.equal(h.sent.length, 1)
  assert.notEqual(h.sent[0].content[0].text, suggestion)
})
