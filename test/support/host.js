import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { PROJECT_TABLE } from '../../lib/project.js'
import { apply, AUTO_TABLE, HOURS_TABLE } from '../../lib/index.js'
import { CANCEL_HEADER, PLUGIN_NAME, SESSION_AUTO_HEADER, SESSION_HOURS_HEADER, SESSION_ON, SETTINGS_PATH, SUGGESTION_PATH, sessionURL } from '../../lib/shared.js'

export const message = (role, text, kind) => ({
  role, content: [{ type: 'text', text }], ...(kind ? { source: { kind } } : {}),
})
export const human = text => message('user', text, 'user')
export const assistant = text => message('assistant', text, 'model')
export const automatic = text => message('user', text, PLUGIN_NAME)
export const progressText = '核实已有工作和最初要求还有哪些差距，接着把剩余的做完。'
export const plan = (action, text = progressText, goal = 1) => JSON.stringify({ action, message: text, goal })
export const reviewJSON = (allowAutoSend, reason, keep = '', extra = {}) =>
  JSON.stringify({ allowAutoSend, reason, keep, edit: null, ...extra })
export const approved = reviewJSON(true, '候选与原话及实际结果一致，符合已有授权。')
export const manual = reviewJSON(false, '用法仍需用户确认。', '', { manualOnly: true })
export const rejection = (reason, keep) => reviewJSON(false, reason, keep)
export const alternative = draft => reviewJSON(false, '原稿遗漏了实际使用场景。', '', { alternative: JSON.parse(draft) })
export const discoveries = (issues, extra = {}) => JSON.stringify({ action: 'insight', issues, ...extra })
export const choice = (id, message) => JSON.stringify({ action: 'insight', choice: id, message })
export function pick(draft) {
  const { goal, evidence, message, project, retain } = JSON.parse(draft)
  return [discoveries([{ goal, evidence, question: '实际结果是否满足原目标？' }], { project, retain }), choice(1, message)]
}
export const request = '项目目标是让用户能导出报表。'
export const project = [human(request), assistant('已开始核查。')]
export function tool(result, { id = 'call', name = 'bash', args = { command: 'npm test' }, error = false } = {}) {
  return [
    { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
    { ...message('tool', result), toolCallId: id, isError: error },
  ]
}

export async function host(t, { sessionAutoSend, ...config } = {}, table = new Map(), projects = new Map(), hours = new Map()) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 })
  const events = new Map()
  const routes = new Map()
  const calls = []
  const warnings = []
  const sent = []
  const disposers = []
  const replies = []
  const session = {
    id: 'local', header: { createdAt: Date.now() },
    requestHeader: () => ({ config: { provider: 'offline', model: 'stub' } }),
    deriveMessages: () => session.messages,
  }
  const agent = {
    session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    whenIdle: async () => {}, followup: item => sent.push(item),
  }
  const values = { todos: null, goal: null }
  const services = {
    sessionProjections: { getProjections: () => ({ values }) },
    agents: { get: id => id === session.id ? agent : undefined },
  }
  const legacy = new Map()
  await apply({
    storageDomain: { open: async spec => ({
      table(key) {
        const rows = key === PROJECT_TABLE ? projects : key === HOURS_TABLE ? hours : key === AUTO_TABLE ? table : legacy
        const schema = spec.tables[key].valueSchema
        return { get: id => rows.get(id), put: (id, value) => rows.set(id, schema.parse(value)), delete: id => rows.delete(id) }
      },
      close() {},
    }) },
    fiber: { isLive: true },
    get: key => services[key],
    inject() {},
    logger: { warn: text => warnings.push(text) },
    on(name, handler) { events.set(name, handler) },
    effect(register) { const cleanup = register(); if (typeof cleanup === 'function') disposers.push(cleanup) },
    webServer: { register({ path, handler }) { routes.set(path, handler) } },
    llm: {
      async prepareCall({ maxTokens }) {
        return {
          async *stream({ system, messages }) {
            calls.push({ system, maxTokens, text: messages[0].content[0].text })
            const reply = replies.shift()
            if (reply instanceof Error) throw reply
            if (reply === undefined) throw new Error('未声明的模型调用')
            const answer = await reply
            yield { type: 'text-delta', index: 0, text: answer.text ?? answer }
            yield { type: 'finish', reason: { kind: answer.finish ?? 'stop' } }
          },
        }
      },
    },
  }, config)
  const emit = (name, ...args) => events.get(name)?.(...args)
  const fire = (type, data = {}, seq) => emit('session/event', session, { type, data, seq })
  const tick = async ms => { t.mock.timers.tick(ms); await setImmediate() }
  const respond = (...answers) => replies.push(...answers)
  async function turn(messages, ...answers) {
    session.messages = messages
    respond(...answers)
    fire('turn/start')
    fire('turn/end', { reason: { kind: 'completed' } }, session.seq === undefined ? undefined : session.seq - 1)
    await tick(500)
  }
  const owner = { principal: { kind: 'owner' } }
  function requestRoute(path, sessionId, cancelSeq) {
    let result
    const req = { method: 'GET', url: sessionURL(path, sessionId) }
    if (cancelSeq !== undefined) {
      req.method = 'POST'
      req.headers = { [CANCEL_HEADER]: String(cancelSeq) }
    }
    routes.get(path)(req, {
      writeHead(status) { assert.equal(status, cancelSeq === undefined ? 200 : 204) },
      end(body) { if (body) result = JSON.parse(body) },
    }, owner)
    return result
  }
  const route = (cancelSeq, id = session.id) => requestRoute(SUGGESTION_PATH, id, cancelSeq)
  async function saveSession(headers, id = session.id, peer = owner) {
    let status
    const req = { method: 'POST', url: sessionURL(SUGGESTION_PATH, id), headers }
    await routes.get(SUGGESTION_PATH)(req, { writeHead(code) { status = code }, end() {} }, peer)
    return status
  }
  const setSessionAuto = (mode, id, peer) => saveSession({ [SESSION_AUTO_HEADER]: mode }, id, peer)
  const setSessionHours = (value, id, peer) => saveSession({ [SESSION_HOURS_HEADER]: value }, id, peer)
  // 测试选项只勾选这一条会话，走和发送框相同的保存接口。
  if (sessionAutoSend) assert.equal(await setSessionAuto(SESSION_ON), 204)
  const settings = sessionId => requestRoute(SETTINGS_PATH, sessionId)
  function update(patch) {
    Object.assign(config, patch)
    events.get('loader/volatile-update')?.(Object.keys(patch).map(key => [key]))
  }
  const unload = () => disposers.splice(0).reverse().forEach(fn => fn())
  t.after(() => {
    unload()
    assert.equal(replies.length, 0, '模型调用次数不足')
    assert.ok(!warnings.some(w => w.includes('未声明的模型调用')), '出现计划外的模型调用')
  })
  return { turn, respond, route, projects, settings, update, setSessionAuto, setSessionHours, saveSession, emit, fire, tick, values, calls, sent, agent, config, session, services, warnings, unload,
    dispose: () => events.get('session/disposed')(session) }
}
