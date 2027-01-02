import { isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_FILES = 6
const MAX_CHARS = 1200
const MAX_HUNKS = 3
export const MIN_CODE_QUOTE = 8
const READ = 'read'
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|go|rs|py|rb|php|java|kts?|swift|dart|cs|fs|c|cc|cpp|h|hpp|m|mm|scala|lua|sql|sh|ps1|exs?|erl|hs|zig|r|html|s?css)$/i
const SENSITIVE = /-----BEGIN [^\n]*PRIVATE KEY|\b(?:password|passwd|api[_-]?key|token|secret|authorization)\s*["']?\s*[:=]\s*["'`][^"'\s`]+|\b(?:sk-|ghp_|AKIA)[\w-]{12,}/i

function localPath(cwd, file) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || typeof file !== 'string' || !SOURCE.test(file)) return
  const path = relative(cwd, resolve(cwd, file))
  if (isAbsolute(path) || path.length > 300 || /[\p{C}]/u.test(path)) return
  if (path.split(sep).some(part => part.startsWith('.') || part === 'node_modules')) return
  return path
}

// 只取成功结果的连续原文，保留发生时的版本。不要拼接不同区段、补丁参数或被删除的旧行。
function snippet(text, offset = 0) {
  if (typeof text !== 'string' || text.includes('\0') || SENSITIVE.test(text)) return
  const start = Math.max(0, Math.min(offset - 300, text.length - MAX_CHARS))
  const excerpt = text.slice(start, start + MAX_CHARS).trim()
  if (excerpt.length >= MIN_CODE_QUOTE) return excerpt
}

function editedText(diff) {
  const { oldText, newText } = diff
  if (typeof newText !== 'string' || oldText === newText) return
  let offset = 0
  while (offset < newText.length && oldText?.[offset] === newText[offset]) offset++
  return snippet(newText, offset)
}

export function recordCode(archive, turn, limit) {
  const files = new Map()
  const add = (file, seq, kind, text) => {
    const path = localPath(archive.cwd, file)
    if (!path || (kind === READ && files.has(path) && files.get(path).kind !== READ)) return
    files.delete(path)
    files.set(path, { path, seq, kind, text })
  }
  for (const [id, { seq, data: { meta, message } }] of turn.results) {
    const name = turn.calls.get(id)?.name
    if (!meta || !id || seq < (turn.codeStart ?? turn.start) || message.isError || meta.stopped) continue
    if (name === READ && Array.isArray(meta.lines)) {
      const lines = meta.lines
      if (Number.isInteger(lines[0]?.number) && lines.every((line, i) => typeof line?.text === 'string' && line.number === lines[0].number + i)) {
        add(meta.path, seq, READ, snippet(lines.map(line => line.text).join('\n')))
      }
    } else if (name === 'edit' || name === 'apply_patch' || name === 'write') {
      // 新建、删除和无法展示正文的改动也要遮住旧版本。
      add(meta.path, seq, name)
      if (Array.isArray(meta.diffs)) {
        for (const diff of meta.diffs) if (diff?.path) add(diff.path, seq, name, editedText(diff))
      }
    }
  }
  // 轮中切换原生目标时，整轮快照可能包含切换前的改动。
  const changes = turn.codeStart === undefined ? turn.changes : undefined
  if (!files.size && changes === undefined) return
  const rows = [...files.values()].reverse()
  // 缓存有上限。被裁掉的旧文件也不能从更早轮次重新出现。
  const prior = (archive.codeRounds ?? []).slice(1 - limit).map(round => ({
    ...round, rows: round.rows.filter(row => !files.has(row.path)),
  }))
  rows.sort((a, b) => Number(a.kind === READ) - Number(b.kind === READ))
  archive.codeRounds = [...prior, { turn: turn.number, changes, rows: rows.slice(0, MAX_FILES) }]
}

// 同一文件可能先改了导入，再改实际实现。优先展示改动较多的区段，各段独立编号，避免跨段拼出不存在的代码。
function afterTexts(diff) {
  if (diff.kind !== 'text' || !diff.after || diff.coarse || !Array.isArray(diff.hunks)) return []
  const hunks = []
  for (const hunk of diff.hunks) {
    const lines = hunk.lines.filter(line => line.startsWith('+') || line.startsWith(' '))
    const changed = lines.findIndex(line => line.startsWith('+'))
    if (changed < 0) continue
    const offset = lines.slice(0, changed).reduce((size, line) => size + line.length, 0)
    const text = snippet(lines.map(line => line.slice(1)).join('\n'), offset)
    if (!text) continue
    const size = lines.reduce((n, line) => n + (line.startsWith('+') ? line.length - 1 : 0), 0)
    hunks.push({ text, size })
  }
  const texts = []
  let remaining = MAX_CHARS
  for (const { text } of hunks.sort((a, b) => b.size - a.size)) {
    if (text.length > remaining) continue
    texts.push(text)
    remaining -= text.length
    if (texts.length === MAX_HUNKS || remaining < MIN_CODE_QUOTE) break
  }
  return texts
}

// 工作区快照可覆盖命令修改和新建文件。快照随宿主释放，冷启动仍可依靠已配对的工具结果。
export async function codeEvidence(archive, sessionId, service, signal) {
  const seen = new Set()
  const groups = []
  for (const { turn, changes, rows } of [...(archive?.codeRounds ?? [])].reverse()) {
    const files = new Map(rows.map(row => [row.path, row]))
    if (changes !== undefined && service?.diff) {
      const summary = service.summary(sessionId, changes)
      if (summary?.turn === turn && summary.cwd === archive.cwd) {
        for (const [index, entry] of summary.files.entries()) {
          const path = localPath(archive.cwd, entry.path)
          if (!path) continue
          if (entry.binary || entry.oversized) files.set(path, { path })
          else files.set(path, { ...files.get(path), path, index, changes })
        }
      }
    }
    const group = []
    for (const file of files.values()) {
      if (seen.has(file.path)) continue
      seen.add(file.path)
      if (file.text || file.index !== undefined) group.push({ turn, ...file })
    }
    if (group.length) groups.push(group)
  }
  // 按轮次交替取改动。最新一轮只有读取时，也让它参与第一轮分配，避免历史改动挤掉全部当前依据。
  const readOnly = row => row.kind === READ && row.index === undefined
  const edits = groups.map(group => group.filter(row => !readOnly(row)))
  const reads = groups.map(group => group.filter(readOnly))
  if (!edits[0]?.length && edits.some(queue => queue.length)) edits[0] = reads.shift()
  const selected = []
  for (const queues of [edits, reads]) {
    while (selected.length < MAX_FILES && queues.some(queue => queue.length)) {
      for (const queue of queues) if (queue.length && selected.length < MAX_FILES) selected.push(queue.shift())
    }
  }
  const snippets = []
  for (const { path, turn, seq, kind, text, index, changes } of selected) {
    signal.throwIfAborted()
    if (index !== undefined) {
      try {
        const diff = await service.diff(sessionId, changes, index, signal)
        if (diff) {
          if (localPath(archive.cwd, diff.path) !== path) continue
          for (const text of afterTexts(diff)) {
            snippets.push({ id: snippets.length + 1, path, turn, seq: changes, kind: 'diff', text })
          }
          continue
        }
      } catch {
        signal.throwIfAborted()
      }
    }
    if (text) snippets.push({ id: snippets.length + 1, path, turn, seq, kind, text })
  }
  return snippets
}
