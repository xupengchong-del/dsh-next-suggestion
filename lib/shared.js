export const PLUGIN_NAME = 'dsh-next-suggestion'
export const INSIGHT_KIND = 'insight'
const base = '/_plugins/' + PLUGIN_NAME
export const SUGGESTION_PATH = base + '/suggestion'
export const SETTINGS_PATH = base + '/settings'
export const SESSION_PARAM = 'session'
export function sessionURL(endpoint, sessionId = '') {
  return sessionId ? endpoint + '?' + SESSION_PARAM + '=' + encodeURIComponent(sessionId) : endpoint
}

export const CANCEL_HEADER = 'x-dsh-cancel-suggestion'
export const SESSION_AUTO_HEADER = 'x-dsh-session-auto-send'
export const SESSION_OFF = 'off'
export const SESSION_INHERIT = 'inherit'
export const POLL_MS = 1200
export const DEFAULT_AUTO_FOLLOW_HOURS = 24
export const MIN_AUTO_FOLLOW_HOURS = 1
export const MAX_AUTO_FOLLOW_HOURS = 720
export const DEFAULT_AUTO_ANSWER_MINUTES = 3
export const MIN_AUTO_ANSWER_MINUTES = 1
export const MAX_AUTO_ANSWER_MINUTES = 1440
