import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { apply } from '../../lib/index.js'
import { CANCEL_HEADER, PLUGIN_NAME, SETTINGS_PATH, SUGGESTION_PATH, sessionURL } from '../../lib/shared.js'

export const message = (role, text, kind) => ({
  role, content: [{ type: 'text', text }], ...(kind ? { source: { kind } } : {}),
})
export const human = text => message('user', text, 'user')
export const assistant = text => message('assistant', text, 'model')
export const automatic = text => message('user', text, PLUGIN_NAME)
export const progressText = '核实已有工作和最初要求还有哪些差距，接着把剩余的做完。'
export const plan = (action, text = progressText, goal = 1) => JSON.stringify({ action, message: text, goal })
export const request = '项目目标是让用户能导出报表。'
export const project = [human(request), assistant('已开始核查。')]
export function tool(result, { id = 'call', name = 'bash', args = { command: 'npm test' }, error = false } = {}) {
  return [
    { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
    { ...message('tool', result), toolCallId: id, isError: error },
  ]
}

export function host(t, config = {}) {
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
  apply({
    fiber: { isLive: true },
    get: key => services[key],
    inject() {},
    logger: { warn: text => warnings.push(text) },
    on(name, handler) { events.set(name, handler) },
    effect(register) { const cleanup = register(); if (typeof cleanup === 'function') disposers.push(cleanup) },
    webServer: { register({ path, handler }) { routes.set(path, handler) } },
    llm: {
      async prepareCall() {
        return {
          async *stream({ system, messages }) {
            calls.push({ system, text: messages[0].content[0].text })
            const reply = replies.shift()
            if (reply instanceof Error) throw reply
            if (reply === undefined) throw new Error('未声明的模型调用')
            yield { type: 'text-delta', index: 0, text: await reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    },
  }, config)
  const fire = (type, data = {}) => events.get('session/event')(session, { type, data })
  const tick = async ms => { t.mock.timers.tick(ms); await setImmediate() }
  async function turn(messages, ...answers) {
    session.messages = messages
    replies.push(...answers)
    fire('turn/start')
    fire('turn/end', { reason: { kind: 'completed' } })
    await tick(500)
  }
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
    })
    return result
  }
  const route = cancelSeq => requestRoute(SUGGESTION_PATH, session.id, cancelSeq)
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
  return { turn, route, settings, update, fire, tick, values, calls, sent, agent, config, session, services, warnings, unload,
    dispose: () => events.get('session/disposed')(session) }
}
