import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { clip, locateSource, MAX_MESSAGE, OMISSION } from './project.js'

const MAX_EVIDENCE = 12000
const MAX_PAIRS = 64
const MAX_ARGS = 600
const FOLLOWING_RESULTS = 2
const TODO_TOOL = 'todo_write'
const SHELL_TOOLS = new Set(['bash', 'pwsh'])
const DIAGNOSTICS_PER_END = 2
const MAX_DIAGNOSTIC = 200
const JOB_OUTPUT = 'job_output'
// 宿主的调度回执不代表实际交付。子任务结果由 ChildReports 独立提供。
const DISPATCH_TOOLS = new Set([
  'job_list', 'job_kill', 'subagent', 'subagent_fork', 'list_subagent_models', 'list_agents', 'wait_agent', 'send_message', 'interrupt_agent',
])
const ZERO_EXIT = 'exit code: 0'
const PENDING = 'pending'
const SETTLED = 'settled'
const FAILED = 'failed'
const VERIFIED = 'verified'
// 只解析 dsh 工具协议的末行，不能从命令输出正文猜测进程状态。
const STARTED = /^started background job (\S+)$/
const PROMOTED = /(?:^|\n)\[still running after \d+ms; moved to background job ([^\s\]]+)\]$/
const STATUS = /(?:^|\n)\[status: ([a-z-]+)(?:, ([^\r\n]*))?\]$/
// dsh-spill-policy 在保留的尾部之后附加本地文件说明。只识别完整尾注，不访问该文件。
const SPILL_NOTICE = /\n\n\(Omitted \d+ bytes\. Full formatted result stored at: [^\r\n]+\. Use read with offset\/limit, or grep this path to search within it\.\)$/
// dsh-tool-bash / pwsh 将进程结果附在末尾，非零退出并不一定置 isError。
const FAILED_COMMAND = /^\[(?:exit code:\s*(?!0\])[-\d]+|timed out after .*|killed by signal: .*|stopped: .*|still running after .*)\]\s*$/im

// bash 和 pwsh 的 description 只供界面展示。比较完整执行参数，保留工作目录、超时及未知选项。
function executionArgs(tool, args) {
  if (!SHELL_TOOLS.has(tool)) return args
  try {
    const parsed = JSON.parse(args)
    if (typeof parsed?.command !== 'string' || !parsed.command.trim()) return args
    delete parsed.description
    return JSON.stringify(Object.fromEntries(Object.keys(parsed).sort().map(key => [key, parsed[key]])))
  } catch { return args }
}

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
  readOutput(args, value, seq) {
    const jobId = outputJobId(args)
    const footer = STATUS.exec(value)
    if (!jobId || !footer) return { value, failed: true }
    const job = this.job(jobId)
    const [, status, detail] = footer
    const body = value.slice(0, footer.index).trimEnd()
    const hasOutput = body && body !== '(no new output)'
    if (status === 'running' || status === 'stopping') {
      // 轮询只返回增量。保留首尾各两次有效读取的短原文，失败后才用作诊断。
      if (job.state === PENDING && hasOutput && Number.isSafeInteger(seq)) {
        const rows = job.diagnostics ??= []
        if (rows.length === DIAGNOSTICS_PER_END * 2) rows.splice(DIAGNOSTICS_PER_END, 1)
        rows.push({ seq, text: body.slice(0, MAX_DIAGNOSTIC) })
      }
      return
    }
    if (!passed(status, detail)) {
      this.failJob(jobId, job)
      if (job.reported) return
      job.reported = true
      return { jobId, value, failed: true }
    }
    if (job.state === FAILED || job.state === VERIFIED) return
    job.state = SETTLED
    if (!hasOutput) return
    job.state = VERIFIED
    return { jobId, value: body, failed: false }
  }

  add(call, message, event, turn) {
    const tool = call.name
    const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
    let value = extractTextContent(message.content ?? [], { trim: true })
    let failed = message.isError === true
    const key = tool + '\n' + executionArgs(tool, args)
    if (!failed && SHELL_TOOLS.has(tool)) {
      const id = (STARTED.exec(value) ?? PROMOTED.exec(value))?.[1]
      if (id) {
        this.job(id).launch = clip(args, MAX_ARGS)
        return
      }
      failed = FAILED_COMMAND.test(value)
    }
    if (!failed && DISPATCH_TOOLS.has(tool)) {
      this.failures.delete(key)
      return
    }
    let jobId
    let truncated = false
    if (!failed && tool === JOB_OUTPUT) {
      const preview = value.replace(SPILL_NOTICE, '')
      truncated = preview !== value
      const output = this.readOutput(args, preview, event?.seq)
      if (!output) return
      jobId = output.jobId
      failed = output.failed
      value = output.value
    }
    if (failed && !jobId) this.failures.set(key, this.count)
    if (!failed && tool !== TODO_TOOL) this.results++
    const result = clip(value, MAX_MESSAGE)
    const entry = { index: this.count++, tool, args: clip(args, MAX_ARGS), failed, result, turn }
    if (truncated) entry.truncated = true
    if (!failed && this.failures.has(key)) {
      entry.retryOf = this.failures.get(key)
      this.failures.delete(key)
      for (const row of this.entries) {
        if (row.key === key && row.retriedAt === undefined) row.retriedAt = entry.index
      }
    }
    const launch = this.jobs.get(jobId)?.launch
    if (launch) entry.launch = launch
    // 多轮回读不持有原始事件或附件。保留事件编号和被裁掉的长度，用于还原尾部引文位置。
    if (turn !== undefined) entry.seq = event.seq
    const source = turn === undefined ? { event } : { delta: value.length - result.length }
    if (this.entries.length === MAX_PAIRS) {
      // 首尾分别是最初调查和最终验证，优先从中间剔除已成功或已恢复的调用。
      const middle = MAX_PAIRS / 2
      const index = this.entries.findIndex((row, i) => i >= middle && !row.jobId &&
        row.entry.retryOf === undefined && !this.unresolved(row))
      this.entries.splice(index < 0 ? middle : index, 1)
    }
    this.entries.push({ entry, source, jobId, key: failed ? key : undefined })
  }

  unresolved({ key, entry, jobId }) {
    return (jobId && entry.failed) || (key !== undefined && this.failures.get(key) === entry.index)
  }

  prioritized() {
    const retries = []
    const candidates = new Set()
    const following = new Set()
    const earlier = []
    const later = new Map()
    // 同一工具连续报错时优先保留最近一次和随后的成功返回。是否覆盖原失败由模型核对。
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const row = this.entries[i]
      const { tool, failed } = row.entry
      if (row.entry.retryOf !== undefined) retries.push(row)
      if (row.jobId) candidates.add(row)
      const next = later.get(tool)
      if (!failed) {
        later.set(tool, [row, ...(next ?? [])].slice(0, FOLLOWING_RESULTS))
        continue
      }
      if (this.unresolved(row)) {
        if (next?.length === 0) earlier.push(row)
        else candidates.add(row)
        for (const result of next ?? []) following.add(result)
      }
      later.set(tool, [])
    }
    return [...retries, ...candidates, ...following, ...earlier]
  }

  snapshot() {
    const evidence = []
    const extras = []
    const sources = new Map()
    let budget = MAX_EVIDENCE
    let left = 0
    let right = this.entries.length - 1
    const candidates = new Set()
    if (right >= 0) candidates.add(this.entries[right--])
    if (left <= right && this.entries[left].retriedAt === undefined) candidates.add(this.entries[left++])
    const priority = new Set(this.prioritized())
    for (const row of priority) candidates.add(row)
    while (left <= right) {
      candidates.add(this.entries[right--])
      if (left <= right) candidates.add(this.entries[left++])
    }
    for (const row of candidates) {
      // 已有同一调用的成功返回时，不把早期失败孤立地交给模型。
      if (row.retriedAt !== undefined && !sources.has(row.retriedAt)) continue
      const { entry, source } = row
      const size = JSON.stringify(entry).length
      if (size > budget) {
        if (priority.has(row)) continue
        break
      }
      budget -= size
      const diagnostics = entry.failed && this.jobs.get(row.jobId)?.diagnostics
      if (diagnostics?.length) extras.push({ index: evidence.length, diagnostics })
      evidence.push(entry)
      sources.set(entry.index, source)
    }
    // 在剩余额度中附上诊断，不能挤掉终态和后续复测，快照也不能修改缓存中的原始条目。
    for (const { index, diagnostics } of extras) {
      for (let count = diagnostics.length; count > 0; count--) {
        const fields = { diagnostics: diagnostics.slice(0, count) }
        const extra = JSON.stringify(fields).length - 1
        if (extra > budget) continue
        evidence[index] = { ...evidence[index], ...fields }
        budget -= extra
        break
      }
    }
    evidence.sort((a, b) => a.index - b.index)
    const jobs = [...this.jobs.values()]
    return {
      results: this.results, failures: this.failures.size + jobs.filter(job => job.state === FAILED).length,
      hasJobs: jobs.length > 0, pending: jobs.filter(job => job.state === PENDING).length, missing: this.missing,
      omitted: this.count - evidence.length, evidence,
      locate(excerpt, verified) {
        const match = evidence.find(row => row.tool !== TODO_TOOL && (!verified || !row.failed) && row.result.includes(excerpt))
        if (!match && !verified) {
          for (const row of evidence) {
            const chunk = row.diagnostics?.find(item => item.text.includes(excerpt))
            if (chunk) return { resultIndex: row.index, seq: chunk.seq, offset: chunk.text.indexOf(excerpt), excerpt }
          }
        }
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
