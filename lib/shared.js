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
export const SESSION_HOURS_HEADER = 'x-dsh-session-follow-hours'
export const SESSION_ON = 'on'
export const SESSION_OFF = 'off'
export const SESSION_INHERIT = 'inherit'
export const POLL_MS = 1200
export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const RETRY_TEXT = '继续'
export const DEFAULT_AUTO_FOLLOW_HOURS = 24
export const MIN_AUTO_FOLLOW_HOURS = 1
export const MAX_AUTO_FOLLOW_HOURS = 720

export function parseSessionHours(raw) {
  const hours = Number(raw)
  if (typeof raw === 'string' && String(hours) === raw && Number.isInteger(hours) &&
      hours >= MIN_AUTO_FOLLOW_HOURS && hours <= MAX_AUTO_FOLLOW_HOURS) return hours
}
export const DEFAULT_AUTO_ANSWER_MINUTES = 3
export const MIN_AUTO_ANSWER_MINUTES = 1
export const MAX_AUTO_ANSWER_MINUTES = 1440

// 设置页和宿主使用同一组字段、取值范围和默认值。最短间隔为一分钟。
export const RETRY_MINUTES = { key: 'modelRetryMinutes', min: 1, max: 1440, initial: 2 }
export const RETRY_COUNT = { key: 'modelRetryCount', min: 5, max: MAX_AUTO_FOLLOW_HOURS * 60, initial: 5 }

export function retryValue(field, value) {
  const number = Number(value)
  return Number.isInteger(number) && number >= field.min && number <= field.max ? number : field.initial
}
