import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { clip, locateSource, MAX_MESSAGE, OMISSION } from './project.js'

const MAX_EVIDENCE = 12000
const MAX_PAIRS = 64
const MAX_ARGS = 600
const TODO_TOOL = 'todo_write'
const SHELL_TOOLS = new Set(['bash', 'pwsh'])
const JOB_OUTPUT = 'job_output'
const JOB_CONTROLS = new Set(['job_list', 'job_kill'])
const ZERO_EXIT = 'exit code: 0'
const PENDING = 'pending'
const SETTLED = 'settled'
const FAILED = 'failed'
const VERIFIED = 'verified'
// 只解析 dsh 工具协议的末行，不能从命令输出正文猜测进程状态。
const STARTED = /^started background job (\S+)$/
const PROMOTED = /(?:^|\n)\[still running after \d+ms; moved to background job ([^\s\]]+)\]$/
const STATUS = /(?:^|\n)\[status: ([a-z-]+)(?:, ([^\r\n]*))?\]$/
// dsh-tool-bash / pwsh 将进程结果附在末尾，非零退出并不一定置 isError。
const FAILED_COMMAND = /^\[(?:exit code:\s*(?!0\])[-\d]+|timed out after .*|killed by signal: .*|stopped: .*|still running after .*)\]\s*$/im

function outputJobId(args) {
  try {
    const id = JSON.parse(args)?.job_id
    if (typeof id === 'string' && id.trim()) return id
  } catch { /* 不能配对的读取不作为验收依据。 */ }
}

function passed(status, detail) {
  return status === 'completed' && detail === ZERO_EXIT
}

// 同一套规则处理可见消息和跨轮事件。先用完整结果统计成败，再限制交给模型的证据量。
export class ToolEvidence {
  entries = []
  failures = new Map()
  jobs = new Map()
  count = 0
  results = 0
  missing = 0

  job(id) {
    if (!this.jobs.has(id)) this.jobs.set(id, { state: PENDING })
    return this.jobs.get(id)
  }

  // 有些任务结束后没有再读取输出。结束事件可以解除等待或标记失败，本身不证明交付。
  settle(settlements = []) {
    for (const [id, { status, detail }] of settlements) {
      const job = this.jobs.get(id)
      if (!job) continue
      if (!passed(status, detail)) this.failJob(id, job)
      else if (job.state === PENDING) job.state = SETTLED
    }
  }

  failJob(id, job) {
    if (job.state === VERIFIED) {
      this.results--
      const row = this.entries.find(row => row.jobId === id && !row.entry.failed)
      if (row) row.entry.failed = true
    }
    job.state = FAILED
  }

  // job_output 读取的是增量。只计一次有正文的成功终态，保留首次失败原文供模型核查。
  readOutput(args, value) {
    const jobId = outputJobId(args)
    const footer = STATUS.exec(value)
    if (!jobId || !footer) return { value, failed: true }
    const job = this.job(jobId)
    const [, status, detail] = footer
    if (status === 'running' || status === 'stopping') return
    if (!passed(status, detail)) {
      this.failJob(jobId, job)
      if (job.reported) return
      job.reported = true
      return { jobId, value, failed: true }
    }
    if (job.state === FAILED || job.state === VERIFIED) return
    const body = value.slice(0, footer.index).trimEnd()
    job.state = SETTLED
    if (!body || body === '(no new output)') return
    job.state = VERIFIED
    return { jobId, value: body, failed: false }
  }

  add(call, message, event, turn) {
    const tool = call.name
    const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
    let value = extractTextContent(message.content ?? [], { trim: true })
    let failed = message.isError === true
    const key = tool + '\n' + args
    if (!failed && SHELL_TOOLS.has(tool)) {
      const id = (STARTED.exec(value) ?? PROMOTED.exec(value))?.[1]
      if (id) {
        this.job(id).launch = clip(args, MAX_ARGS)
        return
      }
      failed = FAILED_COMMAND.test(value)
    }
    if (!failed) this.failures.delete(key)
    if (!failed && JOB_CONTROLS.has(tool)) return
    let jobId
    if (!failed && tool === JOB_OUTPUT) {
      const output = this.readOutput(args, value)
      if (!output) return
      jobId = output.jobId
      failed = output.failed
      value = output.value
    }
    if (failed && !jobId) this.failures.set(key, this.count)
    if (!failed && tool !== TODO_TOOL) this.results++
    const result = clip(value, MAX_MESSAGE)
    const entry = { index: this.count++, tool, args: clip(args, MAX_ARGS), failed, result, turn }
    const launch = this.jobs.get(jobId)?.launch
    if (launch) entry.launch = launch
    // 多轮回读不持有原始事件或附件。保留事件编号和被裁掉的长度，用于还原尾部引文位置。
    if (turn !== undefined) entry.seq = event.seq
    const source = turn === undefined ? { event } : { delta: value.length - result.length }
    if (this.entries.length === MAX_PAIRS) {
      // 首尾分别是最初调查和最终验证，优先从中间剔除已成功或已恢复的调用。
      const middle = MAX_PAIRS / 2
      const index = this.entries.findIndex((row, i) => i >= middle && !row.jobId && !this.unresolved(row))
      this.entries.splice(index < 0 ? middle : index, 1)
    }
    this.entries.push({ entry, source, jobId, key: failed ? key : undefined })
  }

  unresolved({ key, entry, jobId }) {
    return (jobId && entry.failed) || (key !== undefined && this.failures.get(key) === entry.index)
  }

  snapshot() {
    const evidence = []
    const sources = new Map()
    let budget = MAX_EVIDENCE
    let left = 0
    let right = this.entries.length - 1
    const candidates = new Set()
    if (right >= 0) candidates.add(this.entries[right--])
    if (left <= right) candidates.add(this.entries[left++])
    for (let i = right; i >= left; i--) {
      if (this.unresolved(this.entries[i])) candidates.add(this.entries[i])
    }
    for (let i = right; i >= left; i--) {
      if (this.entries[i].jobId) candidates.add(this.entries[i])
    }
    while (left <= right) {
      candidates.add(this.entries[right--])
      if (left <= right) candidates.add(this.entries[left++])
    }
    for (const { entry, source } of candidates) {
      budget -= JSON.stringify(entry).length
      if (budget < 0) break
      evidence.push(entry)
      sources.set(entry.index, source)
    }
    evidence.sort((a, b) => a.index - b.index)
    const jobs = [...this.jobs.values()]
    return {
      results: this.results, failures: this.failures.size + jobs.filter(job => job.state === FAILED).length,
      hasJobs: jobs.length > 0, pending: jobs.filter(job => job.state === PENDING).length, missing: this.missing,
      omitted: this.count - evidence.length, evidence,
      locate(excerpt, verified) {
        const match = evidence.find(row => row.tool !== TODO_TOOL && (!verified || !row.failed) && row.result.includes(excerpt))
        if (!match) return
        const ref = { resultIndex: match.index, excerpt }
        const { event, delta } = sources.get(match.index)
        if (match.seq === undefined) return locateSource(ref, event)
        const offset = match.result.indexOf(excerpt)
        const tail = offset > match.result.indexOf(OMISSION)
        return { ...ref, seq: match.seq, offset: tail ? offset + delta : offset }
      },
    }
  }
}
