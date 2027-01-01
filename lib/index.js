/**
 * dsh-next-suggestion（宿主侧）
 *
 * 助手回合结束后，经现有辅助模型插槽调用独立轻量模型，生成一条用户可能接着发出的
 * 后续消息；建议由客户端建议条展示，采纳后填入草稿（可编辑），可跳过。
 *
 * 模型路由走辅助模型插槽（AuxiliaryModel.bindSlot），与当前会话主模型解耦；
 * 插槽未选到辅助模型时，回退到当前会话主模型路由。
 *
 * 配置项（settings 命名空间 dsh-next-suggestion）：
 * - enabled：是否启用后续建议，默认 true。
 * - autoSend：建议生成后自动发送，默认 false。
 * - autoFollowHours：自主跟进时长上限（小时），默认 24，范围 1–720。
 *   起算时刻取会话创建时刻与 autoSend 开关最近一次打开时刻中较晚者，仅在该时长窗口内
 *   允许自动发送，超时后只提示、不自动发送。
 * - autoAnswer：确认方向选择框出现后，超过设定时间仍无人操作时自动选择并提交，默认 true。
 * - autoAnswerMinutes：有推荐项时的自动选择等待时间（分钟），默认 3，范围 1–1440。
 * - autoAnswerFallback：无推荐项时是否自动选择第一项，默认 true。
 * - autoAnswerFallbackMinutes：无推荐项时的自动选择等待时间（分钟），默认 3，范围 1–1440。
 * - promptAssertions：用户自定义提示词断言，多行文本，一行一条；仅附加在系统提示词之后，
 *   不在设置页展示内置提示词，保存后下一轮生成即生效。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { AuxiliaryModel } from '@deepseek-ai/dsh-auxiliary-model'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'

export const name = 'dsh-next-suggestion'
export const inject = ['llm', 'webServer']

/** 设置项配置 schema；volatile 字段可在设置页实时编辑。 */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  autoSend: z.boolean().default(false).volatile(),
  autoFollowHours: z.number().min(1).max(720).step(1).default(24).volatile(),
  autoAnswer: z.boolean().default(true).volatile(),
  autoAnswerMinutes: z.number().min(1).max(1440).step(1).default(3).volatile(),
  autoAnswerFallback: z.boolean().default(true).volatile(),
  autoAnswerFallbackMinutes: z.number().min(1).max(1440).step(1).default(3).volatile(),
  promptAssertions: z.string().default('').volatile(),
})

const SUGGESTION_PATH = '/_plugins/dsh-next-suggestion/suggestion'
const SETTINGS_PATH = '/_plugins/dsh-next-suggestion/settings'

/** 生成建议时附带的最近对话条数上限。 */
const MAX_HISTORY_MESSAGES = 16
/** 单条历史消息参与提示的最大字符数（超出时保留开头与结尾、省略中间）。 */
const MAX_HISTORY_ITEM_CHARS = 1600
/** 整个对话片段的字符上限（保留最新的部分）。 */
const MAX_TRANSCRIPT_CHARS = 16000
/** 每个会话保留的近期建议条数上限，用于提示词层避免重复。 */
const MAX_RECENT_SUGGESTIONS = 12
/** 建议输出令牌上限（含思考与正文）。 */
const MAX_OUTPUT_TOKENS = 4096
/** 回合结束后等待的防抖毫秒数，避免连续多次回复时重复生成。 */
const DEBOUNCE_MS = 500
/** 单次辅助请求的超时毫秒数（5 分钟）。 */
const TIMEOUT_MS = 5 * 60_000
/** 辅助模型失败后的重试次数（不含首次尝试）。 */
const AUX_MAX_RETRIES = 3
/** 判断可以停止时发出的固定完成确认问句。 */
const COMPLETION_QUESTION = '现在是不是全部开发都已经完成了？只允许回复完成或未完成，如果有任何不确定性都不能回复完成。'
/** 会话首次回复完成后发出的固定全量检查指令。 */
const FULL_CHECK_PROMPT = '再给全量检查一遍代码是否符合设计目标。'
/** 停止前由模型复核项目是否真的可以结束的系统提示词。 */
const COMPLETION_ANALYSIS_PROMPT = [
  '你是项目完成度审查员。根据【任务目标】【目标与要求依据】【助手最后一次回复】和【工具执行证据】，判断这个项目现在是否可以结束、全部开发是否确实完成。',
  '必须逐条对照【任务目标】和【目标与要求依据】中用户提出的全部要求；任何一项缺少落实证据、仍未完成或存在不确定，都不得判定可以结束。',
  '工具执行证据（工具调用、返回结果及失败标记）是事实，助手回复只是声明；不要把助手正文里的“已完成、已检查、已验证、测试通过”直接当成事实。',
  '如果助手声称已经完成、已检查、已验证或测试通过，但【工具执行证据】中没有对应的调用与结果，或者工具结果失败、与声明矛盾，必须回复“不可以”。',
  '只有在你非常确定、有对应工具证据支持、没有未完成事项、没有未验证内容、没有任何不确定性时，才回复“可以”。',
  '只要仍存在未完成、未验证、不确定、缺少工具证据或需要继续开发的情况，必须回复“不可以”。',
  '只输出“可以”或“不可以”，不要输出其他任何内容、解释或标点。',
].join('\n')
/** 工具执行证据单项与总体的字符上限。 */
const MAX_TOOL_EVIDENCE_ITEM_CHARS = 1600
const MAX_TOOL_EVIDENCE_CHARS = 12000
/** 复核认为尚不能结束时，用于继续敦促开发的备选消息。 */
const CONTINUE_FALLBACKS = [
  '继续开发，把当前还没做完的功能和未修复的问题逐项推进并验证。',
  '把刚才查出的问题落到实处，修完后再在真实环境里验证一遍。',
  '不要停在审查或汇报上，继续补齐尚未完成的实现，并做回归检查。',
  '接着当前进度往下做，把尚未验证和未收尾的部分处理干净。',
  '对照最初目标再盘点一次剩余缺口，继续开发和验证，不要停在当前进度。',
  '检查近期改动的影响范围，补齐遗漏后继续推进后续工作。',
  '回到项目目标继续推进，把还缺的实现和验证逐项补完。',
]
/** 建议正文的字符上限。 */
const MAX_SUGGESTION_CHARS = 120
const DEFAULT_AUTO_FOLLOW_HOURS = 24
const MIN_AUTO_FOLLOW_HOURS = 1
const MAX_AUTO_FOLLOW_HOURS = 720
const DEFAULT_AUTO_ANSWER_MINUTES = 3
const MIN_AUTO_ANSWER_MINUTES = 1
const MAX_AUTO_ANSWER_MINUTES = 1440

const SUGGESTION_ANGLES = [
  '推进尚未完成的实现：对照任务目标，把还没真正做完的功能继续开发并补齐',
  '修复已发现的问题：把当前暴露的缺陷、异常和失败项继续修完并验证',
  '真实运行与端到端验证：在真实环境中把关键链路实际走通，不要只停留在单测或代码阅读',
  '回归与边界检查：检查近期改动对周边功能的影响，补齐边界、异常和回归验证',
  '目标逐条对账：对照任务目标和用户明确要求，逐项核对剩余缺口与未验证项',
  '收口整理：整理当前改动、提交状态、临时数据清理以及文档与实现的一致性',
  '进度与卡点复盘：梳理当前阻塞与未决事项，选择能继续推进的路径并继续落实',
]

const SYSTEM_PROMPT = [
  '你是对话助手的“后续消息预测器”。你的唯一职责是在助手每轮回复结束后，替用户发出一条简短、自然、有推动力的消息，把助手拉回到本次会话最初的目标上，敦促助手继续工作、继续开发、检查并修复问题，直到最初目标真正完成。',
  '',
  '你会看到【任务目标】（本次会话最初的目标）、【目标与要求依据】（用户明确提出的目标与要求）、【最近对话】和【近期已生成的建议】。判断时应以【任务目标】和【目标与要求依据】为准；如果最近对话已经偏离最初目标，你的消息必须明确把助手拉回最初目标，而不是顺着当前偏离方向继续。不要复述其中的具体内容。',
  '',
  '请结合上下文自行判断并组织一句自然、简短的催促语：',
  '1. 始终围绕【任务目标】与【目标与要求依据】催促：要求助手回到最初目标继续开发，检查是否还有未完成的功能、未修复的问题或 bug、边界情况、回归问题或未验证的部分，并继续修复和验证，不要停在当前进度。',
  '2. 必须参考【近期已生成的建议】：不得与其中任何一条重复或近似改写，不能只替换几个近义词；要换一个关注角度、句式或切入方式。不得连续多轮只围绕“最初目标、未验证、遗漏、别收口”这一套说法；要按助手当前所处的阶段，在“继续实现、修复问题、真实运行验证、回归边界、目标对账、收口整理、卡点复盘”之间切换。近期建议中已经出现过的开头和句式必须避开。',
  '3. 结合【最近对话】中助手当前的阶段（如汇报完成、仍在排查、正在实现、停在验证前）调整语气和侧重点；如果助手最后一条回复里有下一步建议、后续计划或遗留事项，只泛化表示按思路继续，同时拉回最初目标；不要提建议的序号，不要复述、概括、转述或列举其中任何具体内容。',
  '4. 当你判断全部开发已经完成、应当停止时：不要直接停止，也不要输出 NONE，而是原样输出这一句固定确认问句（必须完整照抄整句，不得省略、改写、简化，尤其不得省略“只允许回复完成或未完成，如果有任何不确定性都不能回复完成”）：' + COMPLETION_QUESTION,
  '5. 该固定确认问句不受【近期已生成的建议】不得重复的限制。除此之外，每条建议选择一个尚未被近期建议用过的关注角度，用自然语句表达；可以参考【本轮关注角度】的提示，但不要照抄它的措辞。不得在每条建议中都使用“最初目标”四个字，也不得反复只写“按建议继续推进。”或同义空话。',
  '6. 固定全量检查句“再给全量检查一遍代码是否符合设计目标。”只由程序在会话首次回复后单独发送一次，你在生成建议时任何情况下都不得输出这句话或近似句子。',
  '',
  '严格遵守：',
  '- 任何时候都不给出具体的开发建议、需求、方案、步骤、参数、字段、阈值、实现细节或验收标准；不复述助手提到的建议、遗留问题或已完成事项的具体内容，也不要概括这些内容或指出具体 bug。',
  '- 可以泛化提到“最初目标”“继续开发”“检查并修复未完成的问题或 bug”“继续验证”等目标层面的说法；不得出现具体功能名、文件名、字段名、接口名、数字或具体实现动作细节。',
  '- 措辞要自然、贴切，像用户随手发出的一句短催促；每次根据上下文和近期建议变化，不要固定套用同一句。',
  '- 不要反复只写“按建议继续推进。”或同义空话；必须结合近期建议换角度、换句式。',
  '- 不要寒暄、确认、收尾、观望，不允许要求结束、暂停、等待指示或询问是否继续；这些属于停止而非敦促。',
  '- 只要对话有项目或任务上下文：助手停在半途或偏离方向时，把话题拉回最初目标并敦促继续推进；判断可以停止时，输出上述固定确认问句，不得直接输出 NONE。只有纯闲聊、完全没有项目或任务上下文时才输出 NONE。',
  '',
  '要求：',
  '- 只输出这一条消息本身，使用与对话相同的语言（通常为中文），保持简短，不加解释、引号或编号；',
  '- 必须与【近期已生成的建议】明显不同，不能只是同义改写；',
  '- 不要与上一条用户消息逐字重复；',
  '- 对话历史中「……（中间内容省略）……」表示预测器为控制长度省略了中间部分，原文是完整的，不要据此认为消息残缺或要求对方重发。',
].join('\n')

/** 从全局工作约定中截取“通用工作习惯”章节，作为第 3 优先级“用户习惯”的参考。 */
function loadHabitExcerpt() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  try {
    const text = readFileSync(join(home, 'AGENTS.md'), 'utf8')
    const section = text.match(/##[^\n]*通用工作习惯[\s\S]*?(?=\n## |$)/)
    return codePointSlice((section ? section[0] : text).trim(), 2400)
  } catch {
    return ''
  }
}

/** 读取 volatile 配置字段：Loader 下是 { get() } 引用，纯对象下是裸值。 */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/** 读取当前生效设置（每次调用都重新读取，跟随设置页的实时修改）。 */
function readSettings(config) {
  const rawEnabled = unwrap(config?.enabled)
  const rawAutoSend = unwrap(config?.autoSend)
  const rawHours = Number(unwrap(config?.autoFollowHours))
  const hours = Number.isFinite(rawHours)
    ? Math.min(MAX_AUTO_FOLLOW_HOURS, Math.max(MIN_AUTO_FOLLOW_HOURS, Math.round(rawHours)))
    : DEFAULT_AUTO_FOLLOW_HOURS
  const rawMinutes = Number(unwrap(config?.autoAnswerMinutes))
  const minutes = Number.isFinite(rawMinutes)
    ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(rawMinutes)))
    : DEFAULT_AUTO_ANSWER_MINUTES
  const rawFallbackMinutes = Number(unwrap(config?.autoAnswerFallbackMinutes))
  const fallbackMinutes = Number.isFinite(rawFallbackMinutes)
    ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(rawFallbackMinutes)))
    : DEFAULT_AUTO_ANSWER_MINUTES
  const rawAssertions = unwrap(config?.promptAssertions)
  return {
    enabled: rawEnabled !== false,
    autoSend: rawAutoSend === true,
    autoFollowHours: hours,
    autoAnswer: unwrap(config?.autoAnswer) !== false,
    autoAnswerMinutes: minutes,
    autoAnswerFallback: unwrap(config?.autoAnswerFallback) !== false,
    autoAnswerFallbackMinutes: fallbackMinutes,
    promptAssertions: typeof rawAssertions === 'string' ? rawAssertions : '',
  }
}

/** 按码点截断，避免拆开代理对。 */
function codePointSlice(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

/** 从模型输出块中提取纯文本。 */
function textOfBlocks(blocks) {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** 归一化文本，用于比较两条消息是否等价。 */
function normalizeForCompare(text) {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 给任意 Promise 绑定取消信号，保证超时能立即中断等待。 */
function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/**
 * 判断一条消息是否在询问“是否已全部开发完成”，包含完整固定问句、省略后缀的变体和
 * 常见同义问法；发送前统一归一为固定 COMPLETION_QUESTION。
 */
function isCompletionQuestion(text) {
  const t = normalizeForCompare(text)
  if (t === '') return false
  if (t.includes('现在是不是全部开发都已经完成了')) return true
  if (t.includes('只允许回复完成或未完成')) return true
  const asks = /[？?]|是否|是不是|吗|能否|能不能/.test(t)
  if (!asks) return false
  if (/(全部|所有|整体|整个).{0,10}(开发|项目|任务|工作|功能).{0,10}(完成|做完|结束|收尾)/.test(t)) return true
  if (/(开发|项目|任务|工作|功能).{0,10}(全部|都|已经|已).{0,6}(完成|做完|结束|收尾)/.test(t)) return true
  if (/(全部|所有|都)完成了/.test(t)) return true
  return /(可以|能否|能不能|是否|要不要).{0,8}(结束|收尾|停止|停手)/.test(t)
}

/** 判断一条建议是否在要求发送程序专用的固定全量检查句。 */
function isFullCheckPromptLike(text) {
  const t = normalizeForCompare(text).replace(/[\s，,。.!！？?；;：:]+/g, '')
  return t.includes('再给全量检查一遍代码是否符合设计目标')
    || t.includes('全量检查一遍代码是否符合设计目标')
}

/** 解析助手对完成确认问句的回复；先判否定，再判“完成/是…已完成”等肯定表达。 */
function parseCompletionAnswer(text) {
  const raw = normalizeForCompare(text)
  if (raw === '') return ''
  const compact = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[\s#>*•·\-"'“”‘’`]+/, '')
    .replace(/[\s，,。.!！？?；;：:、…—–~～*#`"'“”‘’()（）\[\]【】]+/g, '')
  if (compact === '') return ''
  const head = compact.slice(0, 80)
  if (/^(未完成|没有完成|没完成|还没有完成|还没完成|尚未完成|否|不是|不能|不可以|无法)/.test(head)) return 'incomplete'
  if (/尚未全部完成|还没全部完成|没有全部完成|未全部完成|仍未完成|尚未收尾|还没做完|未做完|还有.*(?:未做完|未完成|没做完|没完成)|仍有.*(?:未完成|未做完)/.test(head)) return 'incomplete'
  if (['完成', '已完成', '全部完成', '已经完成', '已全部完成', '是', '是的', '对', '可以'].includes(compact)) return 'complete'
  if (/^(是|是的|对的|完成|已完成|全部完成|已经完成|已全部完成)/.test(head)) return 'complete'
  if (/已经全部完成|已全部完成|全部完成|所有(?:开发|功能|任务|工作)(?:已经|已|都)?完成|开发(?:已经|已|全部)?完成|功能(?:已经|已|全部)?完成|项目(?:已经|已|全部)?完成/.test(head)) return 'complete'
  return ''
}

/** 判断一条预测是否只是在要求结束、暂停或等用户发话（这类指令不允许自动发送）。 */
function isEndingRequest(text) {
  const t = text.trim()
  return /^(如果没有|如无|若无|没有其他?需求|没有别的(需求|事)|没别的).{0,14}(就|可以|那)?\s*(结束|收尾|先这样|到此)/.test(t)
    || /^(可以|那就|先|暂)(收尾|结束|这样|告一段落)/.test(t)
    || /(是否|要不要)[^，。]{0,6}?(结束|继续)/.test(t)
    || /还要(继续|我做什么|做什么)吗/.test(t)
    || /有(需要|问题)(再|随时)(叫我|找我|联系我)/.test(t)
    || /等待(您|你).{0,6}(指示|安排|下一步)/.test(t)
}

/** 清理建议文本：去代码块、去引号/前缀/列表符号、压缩空白、截断长度。 */
function cleanSuggestion(raw) {
  let text = String(raw ?? '').replace(/```[\s\S]*?```/g, '').trim()
  // 去掉成对的外层引号
  for (const [open, close] of [['"', '"'], ['“', '”'], ['‘', '’'], ["'", "'"]]) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(1, -1).trim()
      break
    }
  }
  text = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
  // 只去掉真正的列表编号/项目符号，避免误伤以数字开头的正文（如 630×330mm）。
  text = text.replace(/^(?:[-*•·]\s+|\d+[.)、](?!\d)\s*)/, '').trim()
  text = text.replace(/^(后续消息|用户|user|建议|下一步)[：:]\s*/i, '').trim()
  text = text.replace(/\s+/g, ' ').trim()
  if (/^(none|null|n\/a|无|没有|暂无|不适用|空)$/i.test(text)) return ''
  if (Array.from(text).length <= MAX_SUGGESTION_CHARS) return text.trim()
  // 超出长度上限时优先在最近的句子/分句标点处截断，避免留下半句话。
  const chars = Array.from(text)
  const head = chars.slice(0, MAX_SUGGESTION_CHARS).join('')
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('？'), head.lastIndexOf('！'), head.lastIndexOf('；'), head.lastIndexOf('，'))
  return (cut > MAX_SUGGESTION_CHARS * 0.4 ? head.slice(0, cut + 1) : head).trim()
}

/**
 * 超长文本保留开头与结尾，中间以明确标记省略，避免截出看似残缺的半句话误导模型。
 */
function clipMiddle(text, max) {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  const head = Math.ceil(max * 0.6)
  const tail = max - head
  return `${chars.slice(0, head).join('')}……（中间内容省略）……${chars.slice(-tail).join('')}`
}

/** 判断一条用户消息是否是交接指针、读取会话或纯催促，避免把它误当成任务目标。 */
function isGoalPointer(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return true
  const compact = raw.replace(/[\s，,。.!！、；;：:]+/g, '')
  if (/codex:\/\/|threads\/|rollout-|\/sessions\/|\.jsonl/i.test(raw)) return true
  if (/看能读到|能读到就|读这个会话|回看这个会话|接着这个会话|你再读这个会话|接续这个会话|读取.*会话/.test(raw)) return true
  if (/^(?:继续|继续吧|继续做|继续开发|继续完成吧|接着做|往下做|按你的下一步建议做|按建议继续.*|按你的建议.*|按建议\d*.*|好的|可以|行|嗯|收到)$/i.test(compact)) return true
  if (/^按(?:你的)?(?:下一步)?建议(?:继续|做|往下|推进)?/.test(compact)) return true
  return false
}

/** 判断一条用户消息是否只是催促、反馈或问候，避免把插件自动催促误当成任务目标。 */
function isTrivialUrge(text) {
  const compact = String(text ?? '').replace(/[\s，,。.!！、；;：:]+/g, '')
  if (compact === '') return true
  if (isGoalPointer(text)) return true
  if (/^现在是不是全部开发都已经完成了/.test(compact)) return true
  if (/^(?:再给全量检查一遍代码是否符合设计目标|先别|不要停在|不要急着|别急着|不要只|别只|接着最初目标|围绕最初目标|对照最初目标|继续按最开始的目标)/.test(compact)) return true
  if (/^(?:继续|继续吧|继续做|继续开发|继续完成吧|继续推进|继续优化|继续修复|继续检查|继续补齐|继续验证|继续落实|继续处理|接着做|接着当前|接着最初|接着最开始|往下做|开始|你好|您好|嗨|hi|hello|嗯|好|好的)$/i.test(compact)) return true
  if (/^继续(?:推进|开发|优化|修复|检查|补齐|验证|落实|处理|把|将|对|在|从|先|再)/.test(compact)) return true
  if (/^接着(?:当前|最初|最开始|上面|上一条|这个|该)/.test(compact)) return true
  if (/^回到(?:最初|最开始|项目|任务)?目标/.test(compact)) return true
  if (/^(?:对照|围绕|按照|根据)(?:最初|最开始|项目|任务)?目标/.test(compact)) return true
  if (/^按(?:你的)?(?:下一步)?建议\d*(?:继续|做|往下|推进|：|:|$)/i.test(compact)) return true
  if (/^按(?:给出的|上一条|刚才|前面)?(?:的)?建议\d*(?:继续|做|往下|推进|来)?/.test(compact)) return true
  if (/^继续推进当前任务(?:不要停下)?$/.test(compact)) return true
  if (/^回到最初目标继续(?:开发和检查)?(?:把未完成的问题处理完)?(?:不要停下)?$/.test(compact)) return true
  return false
}

/** 判断一条用户消息是否在明确陈述“最初目标/项目目标/最终目标”等目标锚点。 */
function isGoalTargetDeclaration(text) {
  return /(?:最初(?:的)?目标|项目目标|最终目标|任务目标|核心目标|主要目标)\s*(?:是|为|：|:)/.test(text)
}

/** 判断一条用户消息是否在明确陈述“最初目标/我的要求/最终目标”。 */
function isGoalDeclaration(text) {
  return isGoalTargetDeclaration(text)
    || /(?:最终(?:的)?要求|我的(?:最终)?要求|后续要求|补充要求)\s*(?:是|为|：|:)/.test(text)
}

/**
 * 从全部历史用户消息中提取稳定的任务目标与明确要求：
 * 跳过交接指针、读取会话、寒暄、反馈与催促；目标锚点只取最后一次目标声明，
 * 避免用户纠正目标后旧目标继续污染提示词；明确要求可保留多条。
 */
function buildGoalProfile(messages) {
  const substantive = []
  const goalDeclarations = []
  const requirementDeclarations = []
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const sourceKind = message.source && typeof message.source.kind === 'string' ? message.source.kind : ''
    if (sourceKind !== '' && sourceKind !== 'user') continue
    const text = extractTextContent(message.content ?? [], { trim: true })
    if (text === '') continue
    if (isTrivialUrge(text) || isGoalPointer(text)) continue
    substantive.push(text)
    if (isGoalTargetDeclaration(text)) goalDeclarations.push(text)
    else if (isGoalDeclaration(text)) requirementDeclarations.push(text)
  }
  const lastGoalDeclaration = goalDeclarations[goalDeclarations.length - 1] ?? ''
  const lastRequirementDeclaration = requirementDeclarations[requirementDeclarations.length - 1] ?? ''
  const picked = lastGoalDeclaration || lastRequirementDeclaration || substantive[0] || ''
  const goal = picked === '' ? '' : clipMiddle(picked, 1200)

  const requirementParts = []
  if (lastGoalDeclaration !== '') requirementParts.push(clipMiddle(lastGoalDeclaration, 600))
  const clippedRequirements = []
  for (const text of requirementDeclarations) {
    const clipped = clipMiddle(text, 600)
    if (!clippedRequirements.includes(clipped)) clippedRequirements.push(clipped)
  }
  const selectedRequirements = clippedRequirements.length <= 4
    ? clippedRequirements
    : [clippedRequirements[0], ...clippedRequirements.slice(-3)]
  requirementParts.push(...selectedRequirements)
  if (requirementParts.length === 0 && goal !== '') requirementParts.push(clipMiddle(goal, 600))
  return { goal, requirements: requirementParts.join('\n') }
}

/**
 * 把会话派生历史映射成可送入模型的纯文本片段，仅保留用户与助手可见文本；
 * 插件注入的非用户消息（如工作提醒）不参与预测。
 * @returns {{ transcript: string, lastUser: string, lastAssistant: string, lastRole: string, assistantCount: number, userCount: number, goal: string, requirements: string }}
 */
function transcriptFromMessages(messages) {
  const lines = []
  let lastUser = ''
  let lastAssistant = ''
  let lastRole = ''
  let assistantCount = 0
  let userCount = 0
  const { goal, requirements } = buildGoalProfile(messages)
  for (const message of messages) {
    const role = message.role
    if (role !== 'user' && role !== 'assistant') continue
    if (role === 'user') {
      const sourceKind = message.source && typeof message.source.kind === 'string' ? message.source.kind : ''
      if (sourceKind !== '' && sourceKind !== 'user') continue
    }
    const text = extractTextContent(message.content ?? [], { trim: true })
    if (text === '') continue
    const clipped = clipMiddle(text, MAX_HISTORY_ITEM_CHARS)
    if (role === 'user') {
      lastUser = clipMiddle(text, MAX_SUGGESTION_CHARS * 4)
      userCount += 1
    } else {
      lastAssistant = text
      assistantCount += 1
    }
    lastRole = role
    lines.push(`${role === 'user' ? '用户' : '助手'}：${clipped}`)
  }
  let transcript = lines.slice(-MAX_HISTORY_MESSAGES).join('\n')
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    transcript = Array.from(transcript).slice(-MAX_TRANSCRIPT_CHARS).join('')
  }
  return { transcript, lastUser, lastAssistant, lastRole, assistantCount, userCount, goal, requirements }
}

/** 提取最后一次真实用户消息之后本轮的工具调用与工具结果，作为完成度复核的证据。 */
function toolEvidenceFromMessages(messages) {
  let start = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const sourceKind = message.source && typeof message.source.kind === 'string' ? message.source.kind : ''
    if (sourceKind === '' || sourceKind === 'user') {
      start = index
      break
    }
  }
  const slice = messages.slice(start >= 0 ? start + 1 : Math.max(0, messages.length - 16))
  const entries = []
  for (const message of slice) {
    if (message?.role === 'tool') {
      const value = extractTextContent(message.content ?? [], { trim: true })
      const status = message.isError === true ? '（失败）' : ''
      entries.push(`工具结果${status}：${value === '' ? '<空>' : clipMiddle(value, MAX_TOOL_EVIDENCE_ITEM_CHARS)}`)
      continue
    }
    if (message?.role !== 'assistant') continue
    for (const block of message.content ?? []) {
      if (block?.type !== 'tool-call') continue
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
      entries.push(`工具调用：${String(block.name ?? 'unknown')}(${clipMiddle(rawArgs, 600)})`)
    }
  }
  if (entries.length === 0) return '（本轮没有工具调用或工具结果）'
  const text = entries.join('\n')
  return Array.from(text).length > MAX_TOOL_EVIDENCE_CHARS ? clipMiddle(text, MAX_TOOL_EVIDENCE_CHARS) : text
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabled?: unknown, autoSend?: unknown, autoFollowHours?: unknown }} config
 */
export function apply(ctx, config = {}) {
  const habitExcerpt = loadHabitExcerpt()
  /** 按当前设置构造系统提示词：自定义断言放在最前面且优先级最高，内置内容不展示给用户。 */
  function buildSystemPrompt(settings, recent = [], confirmationState = '', fullCheckAlready = false) {
    const lines = settings.promptAssertions
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
    const parts = []
    if (lines.length > 0) {
      parts.push(`【用户自定义要求（最高优先级，必须严格遵循）】\n以下要求由用户添加，必须全部遵循；如果与本提示词后续任何内容冲突，一律以这里的要求为准：\n${lines.map((line) => `- ${line}`).join('\n')}`)
    }
    parts.push(SYSTEM_PROMPT)
    if (recent.length > 0) {
      parts.push(`【近期已生成的建议（不得重复或近似改写）】\n${recent.map((text) => `- ${text}`).join('\n')}`)
    }
    parts.push(`【本轮关注角度】\n${SUGGESTION_ANGLES[recent.length % SUGGESTION_ANGLES.length]}\n请用自然语句表达这个角度，不要照抄本行措辞。`)
    if (confirmationState === 'incomplete') {
      parts.push(`【完成确认结果】\n上一轮已发出“${COMPLETION_QUESTION}”，助手没有回复“完成”。本轮必须敦促助手继续开发，不要再次输出完成确认问句，也不要停止。`)
    }
    if (fullCheckAlready) {
      parts.push(`【固定检查句状态】\n本会话已经发送过固定全量检查句“${FULL_CHECK_PROMPT}”，禁止再次输出这句话或近似句子，请换一个阶段和角度。`)
    }
    if (habitExcerpt !== '') {
      parts.push(`【用户习惯/工作约定摘要】\n${habitExcerpt}`)
    }
    return parts.join('\n\n')
  }

  function logDebug(event, fields) {
    try {
      if (typeof ctx.logger?.debug === 'function') {
        ctx.logger.debug(`[dsh-next-suggestion] ${event} ${JSON.stringify(fields)}`)
      }
    } catch {}
  }
  const slot = AuxiliaryModel.bindSlot(ctx, {
    id: 'next-suggestion',
    defaultModel: 'auxiliary',
    defaultEffort: 'lowest',
    label: { en: 'Next suggestion', zh: '后续建议', ja: '次の提案', es: 'Sugerencia siguiente', fr: 'Suggestion suivante', de: 'Nächster Vorschlag', ru: 'Следующее предложение', pt: 'Próxima sugestão' },
  })

  /**
   * 每个会话的最新建议快照。
   * @type {Map<string, { seq: number, status: 'idle'|'thinking'|'ready'|'empty'|'error', text: string, updatedAt: number, createdAt: number }>}
   */
  const store = new Map()
  /** @type {Map<string, { timer: NodeJS.Timeout|undefined, controller: AbortController }>} */
  const inflight = new Map()
  /** 每个会话最近生成的建议，用于避免连续多轮输出近似内容。 */
  /** @type {Map<string, string[]>} */
  const recentSuggestions = new Map()
  /** 已发送过首次固定全量检查句的会话，避免模型在后续轮次重复照搬。 */
  /** @type {Set<string>} */
  const fullCheckSentSessions = new Set()

  /** Whether autoSend was on at the last sync; undefined until the first read after start. */
  let lastAutoSend
  /** Timestamp when autoSend was most recently switched on (this process lifetime). */
  let autoSendSince = 0

  /** Track autoSend transitions so the follow window can start at whichever is later: session creation or switch-on. */
  function syncAutoSendWindow(settings) {
    if (settings.autoSend) {
      if (lastAutoSend !== true) autoSendSince = Date.now()
    } else {
      autoSendSince = 0
    }
    lastAutoSend = settings.autoSend
    return autoSendSince
  }

  function snapshotOf(sessionId) {
    return store.get(sessionId) ?? { seq: 0, status: 'idle', text: '', updatedAt: 0, createdAt: 0 }
  }

  function record(sessionId, patch) {
    const prev = snapshotOf(sessionId)
    store.set(sessionId, { ...prev, ...patch, updatedAt: Date.now() })
  }

  function cancelInflight(sessionId, reason) {
    const pending = inflight.get(sessionId)
    if (pending === undefined) return
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.controller.abort(new Error(reason))
    inflight.delete(sessionId)
  }

  function primaryRoute(session) {
    const header = session.requestHeader?.()
    const routeConfig = header?.config
    if (routeConfig?.provider && routeConfig?.model) {
      return { provider: routeConfig.provider, model: routeConfig.model }
    }
    return undefined
  }

  function primarySelection(session) {
    const config = session.requestHeader?.()?.config
    if (!config || typeof config.provider !== 'string' || typeof config.model !== 'string') return undefined
    const effort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort : undefined
    return {
      route: { provider: config.provider, model: config.model },
      ...(effort === undefined ? {} : { configure: (controls) => ({ ...controls, reasoningEffort: effort }) }),
    }
  }

  async function requestSuggestion(selection, requestOptions, outerSignal) {
    const attemptController = new AbortController()
    const abortAttempt = () => attemptController.abort(outerSignal.reason ?? new Error('suggestion request aborted'))
    if (outerSignal.aborted) abortAttempt()
    else outerSignal.addEventListener('abort', abortAttempt, { once: true })
    const timer = setTimeout(() => attemptController.abort(new Error('next-suggestion timed out')), TIMEOUT_MS)
    const signal = attemptController.signal
    try {
      const prepared = await raceAbort(
        ctx.llm.prepareCall({ ...selection.route, maxTokens: MAX_OUTPUT_TOKENS }, signal, selection.configure),
        signal,
      )
      const assembler = new BlockAssembler()
      const streamOptions = { ...prepared.config, ...requestOptions, signal }
      const stream = prepared.stream(streamOptions)[Symbol.asyncIterator]()
      try {
        while (true) {
          const next = await raceAbort(stream.next(), signal)
          if (next.done) break
          signal.throwIfAborted()
          assembler.push(next.value)
        }
      } finally {
        if (typeof stream.return === 'function') {
          try { await raceAbort(Promise.resolve(stream.return()), signal) } catch {}
        }
      }
      signal.throwIfAborted()
      if (assembler.finish.kind === 'error') throw new Error('model stream failed')
      return { ok: true, text: textOfBlocks(assembler.blocks()) }
    } catch (error) {
      return { ok: false, error }
    } finally {
      clearTimeout(timer)
      outerSignal.removeEventListener('abort', abortAttempt)
    }
  }

  async function generate(session, sessionId, seq, controller) {
    const startedAt = Date.now()
    const signal = controller.signal
    const isCurrent = () => snapshotOf(sessionId).seq === seq
    const abortIfCancelled = () => {
      if (!signal.aborted) return false
      const current = snapshotOf(sessionId)
      if (current.seq === seq && current.status === 'thinking') {
        record(sessionId, { seq, status: 'error', text: '' })
      }
      return true
    }
    try {
      const generationSettings = readSettings(config)
      if (!generationSettings.enabled) {
        if (isCurrent()) record(sessionId, { seq, status: 'idle', text: '' })
        return
      }
      const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
      const { transcript, lastUser, lastAssistant, lastRole, userCount, goal, requirements } = transcriptFromMessages(messages)
      if (transcript === '') {
        if (isCurrent()) record(sessionId, { seq, status: 'empty', text: '' })
        return
      }
      const recent = recentSuggestions.get(sessionId) ?? []
      const toolEvidence = toolEvidenceFromMessages(messages)
      const hasToolEvidence = toolEvidence !== '（本轮没有工具调用或工具结果）'
      const fullCheckInHistory = messages.some((message) => {
        if (message?.role !== 'user') return false
        const sourceKind = message.source && typeof message.source.kind === 'string' ? message.source.kind : ''
        if (sourceKind !== '' && sourceKind !== 'user') return false
        return isFullCheckPromptLike(extractTextContent(message.content ?? [], { trim: true }))
      })
      const fullCheckAlready = fullCheckSentSessions.has(sessionId) || fullCheckInHistory
      if (userCount === 1 && !fullCheckAlready && (goal !== '' || hasToolEvidence)) {
        fullCheckSentSessions.add(sessionId)
        if (isCurrent()) record(sessionId, { seq, status: 'ready', text: FULL_CHECK_PROMPT })
        recentSuggestions.set(sessionId, [...recent, FULL_CHECK_PROMPT].slice(-MAX_RECENT_SUGGESTIONS))
        logDebug('suggestion/first-full-check', { sessionId, seq, latencyMs: Date.now() - startedAt })
        return
      }
      let confirmationState = ''
      if (lastRole === 'assistant' && isCompletionQuestion(lastUser)) {
        const answer = parseCompletionAnswer(lastAssistant)
        logDebug('completion/answer', { sessionId, seq, answer, reply: clipMiddle(lastAssistant, 120) })
        if (answer === 'complete') {
          if (isCurrent()) record(sessionId, { seq, status: 'empty', text: '' })
          logDebug('completion/stop', { sessionId, seq, latencyMs: Date.now() - startedAt })
          return
        }
        confirmationState = 'incomplete'
      }
      const callModel = async (systemPrompt, userText) => {
        const requestOptions = {
          system: systemPrompt,
          messages: [createUserMessage({
            content: [{ type: 'text', text: userText }],
            source: { kind: 'dsh-next-suggestion' },
          })],
          sessionId,
          purpose: 'next-suggestion',
        }
        let succeeded = false
        let reply = ''
        let lastError
        let selection
        try {
          selection = await slot.resolve(() => primaryRoute(session), signal)
        } catch (error) {
          if (abortIfCancelled()) return ''
          lastError = error
          ctx.logger?.warn?.(`[dsh-next-suggestion] auxiliary model selection failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (selection) {
          for (let attempt = 1; attempt <= AUX_MAX_RETRIES + 1; attempt++) {
            if (abortIfCancelled()) return ''
            const attemptStartedAt = Date.now()
            const result = await requestSuggestion(selection, requestOptions, signal)
            if (abortIfCancelled()) return ''
            if (result.ok) {
              reply = result.text
              succeeded = true
              logDebug('aux/success', { sessionId, seq, attempt, provider: selection.route?.provider, model: selection.route?.model, elapsedMs: Date.now() - attemptStartedAt })
              break
            }
            lastError = result.error
            ctx.logger?.warn?.(`[dsh-next-suggestion] auxiliary attempt ${attempt}/${AUX_MAX_RETRIES + 1} failed (${Date.now() - attemptStartedAt}ms): ${result.error instanceof Error ? result.error.message : String(result.error)}`)
          }
        }
        if (!succeeded) {
          if (abortIfCancelled()) return ''
          const fallback = primarySelection(session)
          if (fallback) {
            ctx.logger?.warn?.(`[dsh-next-suggestion] switching to primary model ${fallback.route.provider}/${fallback.route.model}`)
            const result = await requestSuggestion(fallback, requestOptions, signal)
            if (abortIfCancelled()) return ''
            if (result.ok) {
              reply = result.text
              succeeded = true
              logDebug('primary-fallback/success', { sessionId, seq, provider: fallback.route.provider, model: fallback.route.model })
            } else {
              lastError = result.error
            }
          }
        }
        if (!succeeded) {
          throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'suggestion model unavailable'))
        }
        return reply
      }

      const system = buildSystemPrompt(generationSettings, recent, confirmationState, fullCheckAlready)
      const goalText = goal === '' ? '（见最近对话）' : goal
      const requirementsText = requirements === '' ? goalText : requirements
      const userText = `【任务目标】\n${goalText}\n\n【目标与要求依据】\n${requirementsText}\n\n【最近对话】\n${transcript}`
      const replyText = await callModel(system, userText)
      if (abortIfCancelled()) return
      if (!isCurrent()) return

      let suggestion = cleanSuggestion(replyText)
      let fullCheckRetried = false
      if (isFullCheckPromptLike(suggestion)) {
        fullCheckRetried = true
        logDebug('suggestion/full-check-repeat', { sessionId, seq, suggestion: clipMiddle(suggestion, 120) })
        const correction = `${system}\n\n【纠正】固定全量检查句“${FULL_CHECK_PROMPT}”只由程序在会话首次回复后发送一次，或本会话已经发送过，禁止再次输出该句及近似句子。请按照【本轮关注角度】重新输出一条不同的催促语。`
        const retryText = await callModel(correction, userText)
        if (abortIfCancelled()) return
        if (!isCurrent()) return
        const retrySuggestion = cleanSuggestion(retryText)
        suggestion = isFullCheckPromptLike(retrySuggestion)
          ? CONTINUE_FALLBACKS[recent.length % CONTINUE_FALLBACKS.length]
          : retrySuggestion
        logDebug('suggestion/full-check-retry', { sessionId, seq, fallback: isFullCheckPromptLike(retrySuggestion), suggestion: clipMiddle(suggestion, 120) })
      }

      const wantsStop = isCompletionQuestion(suggestion) || isEndingRequest(suggestion) || (suggestion === '' && goal !== '')
      if (wantsStop) {
        if (goal === '') {
          record(sessionId, { seq, status: 'empty', text: '' })
          return
        }
        if (confirmationState === 'incomplete') {
          suggestion = CONTINUE_FALLBACKS[recent.length % CONTINUE_FALLBACKS.length]
          logDebug('completion/force-continue', { sessionId, seq })
        } else {
          const analysisInput = ['【任务目标】', goalText, '', '【目标与要求依据】', requirementsText, '', '【助手最后一次回复】', clipMiddle(lastAssistant, 4000), '', '【工具执行证据（工具调用与返回结果）】', toolEvidence].join(String.fromCharCode(10))
          let canEnd = false
          try {
            const analysisReply = await callModel(COMPLETION_ANALYSIS_PROMPT, analysisInput)
            if (abortIfCancelled()) return
            const normalizedAnalysis = normalizeForCompare(analysisReply).replace(/[\s，,。.!！？?；;：:]+/g, '')
            canEnd = normalizedAnalysis === '可以'
            logDebug('completion/analysis', { sessionId, seq, verdict: canEnd ? '可以' : '不可以', reply: clipMiddle(analysisReply, 60) })
          } catch (error) {
            if (abortIfCancelled()) return
            ctx.logger?.warn?.(`[dsh-next-suggestion] completion analysis failed: ${error instanceof Error ? error.message : String(error)}`)
            canEnd = false
          }
          suggestion = canEnd ? COMPLETION_QUESTION : CONTINUE_FALLBACKS[recent.length % CONTINUE_FALLBACKS.length]
        }
      }
      if (suggestion === '') {
        record(sessionId, { seq, status: 'empty', text: '' })
        logDebug('suggestion/empty', { sessionId, seq })
        return
      }
      if (lastUser !== '' && normalizeForCompare(suggestion) === normalizeForCompare(lastUser)) {
        record(sessionId, { seq, status: 'empty', text: '' })
        logDebug('suggestion/skipped', { sessionId, seq, reason: 'same as last user message' })
        return
      }
      record(sessionId, { seq, status: 'ready', text: suggestion })
      if (!isCompletionQuestion(suggestion)) {
        recentSuggestions.set(sessionId, [...recent, suggestion].slice(-MAX_RECENT_SUGGESTIONS))
      }
      logDebug('suggestion/ready', {
        sessionId,
        seq,
        source: fullCheckRetried ? 'full-check-retry' : (wantsStop ? 'completion-flow' : 'model'),
        text: clipMiddle(suggestion, 160),
        latencyMs: Date.now() - startedAt,
      })
    } catch (error) {
      if (abortIfCancelled()) return
      ctx.logger?.warn?.(`[dsh-next-suggestion] generate failed: ${error instanceof Error ? error.message : String(error)}`)
      if (isCurrent()) record(sessionId, { seq, status: 'error', text: '' })
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start') {
      // 新一轮开始即作废上一轮的建议：seq 递增并清空文本，避免旧建议在新回合进行中残留。
      const header = typeof session.header === 'object' && session.header !== null ? session.header : undefined
      if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return
      const sessionId = String(session.id)
      cancelInflight(sessionId, 'superseded by a new turn')
      const prev = snapshotOf(sessionId)
      record(sessionId, { seq: prev.seq + 1, status: 'thinking', text: '', createdAt: prev.createdAt })
      return
    }
    if (event?.type !== 'turn/end') return
    if (event?.data?.reason?.kind !== 'completed') return
    const header = typeof session.header === 'object' && session.header !== null ? session.header : undefined
    // 子代理会话不生成后续建议（主会话与普通分叉会话的 delegationDepth 为 0 或缺省）。
    if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return

    const sessionId = String(session.id)
    cancelInflight(sessionId, 'superseded by a newer turn')

    const prev = snapshotOf(sessionId)
    const headerCreatedAt = typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : undefined
    const createdAt = headerCreatedAt ?? (prev.createdAt > 0 ? prev.createdAt : Date.now())
    const seq = prev.seq + 1

    const turnSettings = readSettings(config)
    syncAutoSendWindow(turnSettings)
    if (!turnSettings.enabled) {
      record(sessionId, { seq, status: 'idle', text: '', createdAt })
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(() => {
      void generate(session, sessionId, seq, controller)
    }, DEBOUNCE_MS)
    inflight.set(sessionId, { timer, controller })
    record(sessionId, { seq, status: 'thinking', text: '', createdAt })
  })

  ctx.on('session/disposed', (session) => {
    const sessionId = String(session.id)
    cancelInflight(sessionId, 'session disposed')
    store.delete(sessionId)
    recentSuggestions.delete(sessionId)
    fullCheckSentSessions.delete(sessionId)
  })

  const webServer = typeof ctx.get === 'function' ? (ctx.get('webServer') ?? ctx.webServer) : ctx.webServer
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: SUGGESTION_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET')
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        const url = new URL(req.url ?? '', 'http://localhost')
        const sessionId = url.searchParams.get('session') ?? ''
        const snapshot = sessionId === '' ? snapshotOf('') : snapshotOf(sessionId)
        const settings = readSettings(config)
        const autoSendSince = syncAutoSendWindow(settings)
        const now = Date.now()
        const createdAt = snapshot.createdAt > 0 ? snapshot.createdAt : 0
        const followMs = settings.autoFollowHours * 3600_000
        const windowStart = Math.max(createdAt, settings.autoSend ? autoSendSince : 0)
        const deadline = windowStart > 0 ? windowStart + followMs : 0
        const autoSendAllowed = settings.enabled && settings.autoSend && deadline > 0 && now < deadline
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify({
          seq: snapshot.seq,
          status: snapshot.status,
          text: snapshot.text,
          updatedAt: snapshot.updatedAt,
          createdAt,
          autoSendSince,
          deadline,
          enabled: settings.enabled,
          autoSend: settings.autoSend,
          autoFollowHours: settings.autoFollowHours,
          autoSendAllowed,
          now,
        }))
      },
    }), 'dsh-next-suggestion: suggestion route')
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: SETTINGS_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET')
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
          return
        }
        const settings = readSettings(config)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify({
          enabled: settings.enabled,
          autoAnswer: settings.autoAnswer,
          autoAnswerMinutes: settings.autoAnswerMinutes,
          autoAnswerFallback: settings.autoAnswerFallback,
          autoAnswerFallbackMinutes: settings.autoAnswerFallbackMinutes,
        }))
      },
    }), 'dsh-next-suggestion: settings route')
  }
}
