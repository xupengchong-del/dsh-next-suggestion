# Codex 机制对比与优化参考

> **文档性质：本文是只读逆向分析与设计参考，不是开发需求，也不是 Codex 官方文档。**
> 整理日期：2027-01-01。后续开发代理不得把本文中的“可选方向”直接视为已确认需求；任何改动须以当前工作区源码、dsh 宿主实际开放的接口、类型定义和测试结果为准。Codex 侧结论来自本机样本，版本变化后可能失效。

## 一、分析对象与证据边界

### 1.1 本机分析对象

| 对象 | 版本或位置 | 说明 |
| --- | --- | --- |
| Codex 命令行版 | `@openai/codex@0.180.0`，Homebrew 安装 | 入口 `/opt/homebrew/bin/codex`，真实原生二进制位于 Homebrew 的 `@openai/codex-darwin-arm64` 包内，Mach-O arm64，约 303 MB |
| Codex 桌面版 | `0.180.0-alpha.5.1` | 内嵌于 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/`，桌面界面通过 `app-server` 与核心通信 |
| 桌面端代码 | `/Applications/ChatGPT.app/Contents/Resources/app.asar` | Electron 打包代码，已在只读前提下解包分析 |
| 本插件 | `dsh-next-suggestion` 工作区版本 `0.13.0` | 整理时存在未提交修改，`lib/subagents.js`、`test/subagents.test.js` 为未跟踪文件；下文行号基于当日工作区，后续会漂移 |

### 1.2 证据可信度边界

- **已直接核实**：Codex 命令帮助、`codex debug prompt-input` 实际渲染结果、`codex app-server generate-json-schema` 导出的协议定义、原生二进制中的字符串与源码路径、`app.asar` 解包后的 JavaScript、`~/.codex` 下的真实目录结构与样本文件。
- **仅见客户端结构、未见服务端全文**：输入预测模块从认证接口 `/wham/predictions/config` 获取提示词、模型与采样配置；本文只确认客户端如何解析和调用，未取得该接口下发的完整提示词文本。
- **客户端默认值可能被远端覆盖**：桌面端代码中环境建议与安全分类的默认模型标识为 `gpt-6-luna`，该值可被配置覆盖，不能视为服务端固定模型。
- **本插件事实**：全部来自 `/Users/xupc/myProg/dsh-plugins/dsh-next-suggestion` 当前工作区源码与 README，未运行插件做动态验证。
- 分析过程未修改 Codex、ChatGPT 应用、dsh 配置或本插件代码；临时导出曾放在 `/tmp/codex-reverse`，系统清理后可能不存在。

### 1.3 证据复现方式

在 Mac 本机可按以下方式重新取得证据，均为只读操作：

```bash
# 命令行版本与帮助
codex --version
codex --help
codex app-server --help

# 渲染一次模型可见输入，不调用模型
codex debug prompt-input "测试一下"

# 导出 app-server 协议 JSON Schema
mkdir -p /tmp/codex-schema
codex app-server generate-json-schema --out /tmp/codex-schema --experimental

# 提取原生二进制字符串（文件较大，建议输出到临时文件后再检索）
strings -a -n 8 /opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex \
  > /tmp/codex-strings.txt

# 解包桌面端 app.asar 后检索关键词：
# ambient-suggestions、cumberbatch、thread/sample、goals/continuation、
# completion audit、blocked audit、thread/prediction
```

本地数据目录样本位于 `~/.codex/`，重点包括：

- `sessions/YYYY/MM/DD/rollout-*.jsonl`：只追加的会话事件日志。
- `ambient-suggestions/<项目哈希>/ambient-suggestions.json`：环境任务建议。
- `automations/<uuid>/automation.toml`：定时或心跳自动化。
- `memories/`：本地记忆库，含 `memory_summary.md`、`MEMORY.md`、`raw_memories.md`、`rollout_summaries/` 与 Git 元数据。
- `config.toml`：模型、沙箱、MCP（模型上下文协议）服务器、插件与项目信任配置；其中可能含敏感凭据，分析与文档中不得复述具体值。

## 二、Codex 侧机制梳理

### 2.1 运行形态与通信协议

桌面版由 Electron 界面、`app-server`、`exec-server`、代码模式宿主、计算机使用宿主和浏览器扩展宿主等进程组成。界面与 `app-server` 之间使用 JSON-RPC（基于 JSON 的远程过程调用），传输为标准输入输出或本地套接字。协议 Schema 中包含数百个方法与通知，核心分组为：

- 会话与线程：`Thread/start`、`resume`、`fork`、`read`、`list`、`archive`、`delete`、`queue/*`、`timeline/list`、`turns/list`、`items/list`。
- 单轮执行：`Turn/start`、`Turn/steer`、`Turn/interrupt`、`Turn/completed`。
- 事件流：`Item/started`、`Item/completed`、`Item/agentMessage/delta`、`Item/reasoning/*`、`Item/plan/delta`、`Item/tool/call`、`Item/commandExecution/*`、`Item/fileChange/*`。
- 目标：`Thread/goal/get`、`set`、`clear` 与 `thread/goal/updated` 通知。
- 预测：`Thread/prediction/request`、`thread/prediction/updated`；实际桌面代码另大量使用 `thread/sample` 做无副作用采样。
- 压缩：`Thread/compact/start` 与 `ContextCompacted` 通知。
- 审批与安全：`Thread/guardianReview`、`Item/autoApprovalReview/*`、命令与文件变更审批请求。
- 扩展能力：`McpServer/*`、`Plugin/*`、`Hooks/*`、`Process/*`、`Command/exec*`。

会话以 rollout 文件只追加记录，首条 `session_meta` 保存会话标识、工作目录、运行时工作区根、来源、版本、模型提供方和完整基础指令，后续为有序事件，支持恢复、分叉、审查与导出。

### 2.2 模型输入装配

`codex debug prompt-input` 显示一次请求由多层消息拼装：

1. 开发者层工具命名空间：原生命令执行、等待、异步询问、多代理协作、时钟、MCP 工具等。
2. 约 18,557 字符基础指令，覆盖人格、写作风格、中间汇报、最终答复、自主持续执行、授权边界、技能与插件使用等。
3. 约 21,500 字符技能说明：只列出技能名称与 `SKILL.md` 路径，需要时再读取全文，属于渐进披露。
4. 多代理角色与协作协议：主代理标识为 `/root`，子代理可共享工作区、文件系统与工具状态，通过 `spawn_agent`、`send_message`、`followup_task`、`wait_agent`、`interrupt_agent`、`list_agents` 协作；无明确要求时不主动创建子代理。
5. 用户层 `AGENTS.md` 被注入为用户角色消息。
6. `environment_context`：当前目录、Shell、日期、时区、允许读写路径与权限配置。
7. 最后才是用户原始提示。

### 2.3 目标状态机与自动延续

目标是 Codex 运行时内的一等实体，持久化在 SQLite 表 `thread_goals`，字段包括目标标识、目标文本、状态、令牌预算、已用令牌、已用时间与时间戳。

目标状态枚举为：

- `active`：进行中。
- `paused`：暂停，仅响应用户明确要求。
- `blocked`：阻塞，需满足严格审计阈值。
- `usageLimited`：用量受限。
- `budgetLimited`：令牌预算耗尽。
- `complete`：完成。

来源字段 `origin` 区分 `user` 与 `automatic`；协议注释明确：缺少来源证明的内容不提供用户授权。

模型侧提供三个工具：

- `create_goal`：仅在用户或系统/开发者指令明确要求时创建，不得从普通任务自行推断；存在未完成目标时不能重复创建。
- `get_goal`：读取完整目标、状态、预算与用量。
- `update_goal`：只能把现有目标标记为 `complete`、`blocked`，或在用户明确要求时标记为 `paused`；恢复目标、预算受限、用量受限等状态由用户或系统控制，模型无权自行改写。

当线程空闲且存在活动目标时，系统注入内嵌模板 `goals/continuation.md` 并开启下一轮。模板要点：

- 目标跨轮持久，结束本轮不等于缩小目标；无法一次完成时也要朝真实终态推进，不得把成功标准降为更容易的子集。
- 以当前工作树和外部状态为权威，先前对话只用于定位；依赖文件、命令输出、测试结果、拉取请求状态、渲染产物或运行时行为等当前证据。
- 每轮先做无进展判断：进展必须改变权威状态、完成工作或产生改变下一步动作的证据；状态复述和未执行计划不算进展；“已验证等待”必须轮询当前仍存活的进程、会话、任务或工具句柄，观察超时或临时轮询失败不等于终止。
- 完成前执行完成审计：从目标及引用的文件、计划、规范、问题和用户指令中派生具体需求；为每条需求、编号项、命名产物、命令、测试、门禁和交付物寻找权威证据；逐项判定证据是证明完成、反证、未完成、过弱还是缺失；证据不足或间接时视为未完成。
- 不得依赖意图、部分进展、对早期工作的记忆或看似合理的最终答复作为完成证明；只有当前证据证明全部需求满足且无剩余必需工作时，才允许调用 `update_goal` 标记完成。
- 阻塞审计：第一次遇到阻塞不得标记；同一阻塞条件连续出现至少三个目标轮次（含原始用户轮次与自动延续轮次）且确实无法推进，才允许标记 `blocked`；工作困难、缓慢、不确定、不完整或需要澄清均不构成阻塞。
- 预算模板 `goals/budget_limit.md` 要求预算耗尽时停止新增实质工作，总结进展、剩余工作与阻塞，给出明确下一步，但不得仅因预算将尽而把目标标记为完成。
- 目标文本被用户修改时注入 `goals/objective_updated.md`，新目标取代旧目标，并把目标文本标记为不可信数据而非更高优先级指令。

二进制中还可见系统级停止逻辑：连续执行失败、空响应、用量限制、令牌预算、目标运行时恢复失败等都会触发停止或收尾，并产生 `codex.goal.created`、`codex.goal.resumed`、`codex.goal.blocked`、`codex.goal.usage_limited`、`codex.goal.budget_limited`、`codex.goal.completed` 等事件。

### 2.4 输入预测与环境建议

Codex 桌面端存在两套容易混淆的建议机制。

**输入框下一条消息预测（内部代号 cumberbatch）：**

- 桌面端从认证接口 `/wham/predictions/config` 获取配置，客户端解析字段包括 `is_enabled`、`unsupported_models`、`live_sample_rate`、`catch_up_sample_rate`、`prompt`、`prompt_with_schema`、`prompt_version`、`prediction_model`、`prediction_reasoning_effort`。
- 一轮结束后，桌面端恢复对应线程，校验计划模式、模型提供方与模型是否受支持，再调用 `thread/sample`，参数包含源线程、期望轮次、提示词、模型与推理强度覆盖、`threadSource=composer_predictions`、`disableMcp=true`，并可在取消时中断采样。
- 采样结果要求为 JSON，客户端解析 `suggestion`、`confidence_score`、`p_iqv3_low` 等字段，再经过安全策略与元数据过滤，才作为输入框建议展示。
- 实时与补采分别有采样率；新线程另有 `new_thread_prompt` 与冷却时间；设置项 `composer-predictions-enabled` 在桌面代码中的默认值为开启。
- 协议中虽定义 `thread/prediction/request`，但二进制字符串中存在“该请求尚未实现”的提示；本机桌面端实际路径是 `thread/sample`。实验参数 `experimentalPredictionMode` 要求临时（ephemeral）线程且不能与配置覆盖等参数组合。

**项目级环境建议（ambient suggestions）：**

- 按项目根目录读取最近最多八条同目录非临时线程摘要、已连接应用、已安装插件与产品能力，并参考此前被忽略的建议。
- 生成模型输出零到三条建议，结构为 `id/title/description/prompt/appIds/pluginMention/status/createdAtMs/updatedAtMs`；提示词要求结合近期事件、代码仓库、拉取请求、议题、Slack、邮件、日历等信号，避免泛泛的清理、重构、文档或测试任务。
- 生成后再由独立安全分类模型二次过滤，排除违规或敏感候选。
- 结果持久化到 `~/.codex/ambient-suggestions/<项目哈希>/ambient-suggestions.json`，状态为 `pending`、`accepted`、`dismissed`，并记录 `generatedAtMs`、`currentSuggestionIds` 与并发运行锁。
- 客户端资格判断要求接口密钥登录，或 ChatGPT 特定套餐（代码中列出 plus、pro、promax、business、team 及部分自助商业套餐）。

### 2.5 记忆、上下文压缩、自动化与审批

- **记忆**：`~/.codex/memories/` 采用分层结构：`memory_summary.md` 为常驻摘要，`MEMORY.md` 为可检索注册表，`raw_memories.md` 与 `rollout_summaries/` 保存原始与逐轮回顾，技能目录按需读取；目录本身是 Git 仓库，便于版本化与回滚。
- **压缩**：存在 `Thread/compact/start`、`ContextCompacted` 通知、压缩项类型、远程压缩第二版与压缩令牌预算；压缩后延续同一任务链，目标文本可作为独立内部上下文重新注入。
- **自动化**：`~/.codex/automations/<uuid>/automation.toml` 保存 `cron` 或 `heartbeat` 类型任务，字段含版本、标识、类型、名称与提示词；桌面端另有任务运行已读状态。
- **审批与安全**：Guardian 是独立审查通道，存在自动审批审查项、拒绝后复核、命令与文件变更审批；沙箱模式分为只读、工作区可写、完全访问等层级，审批策略与沙箱配置分离。
- **钩子**：支持 `preModelRequest`、`postModelRequest`、`preToolUse`、`permissionRequest`、`postToolUse`、`preCompact`、`postCompact`、`sessionStart`、`sessionEnd`、`userPromptSubmit`、`subagentStart`、`subagentStop`、`stop`、`interrupt` 等事件。

## 三、与 dsh-next-suggestion 的差异对照

整理时插件版本为 `0.13.0`，主要文件职责：

- `lib/index.js`：宿主事件、防抖调度、模型调用、自动投递、设置与会话开关路由。
- `lib/progress.js`：上下文组装、疑点发现、候选选择、独立复核、重写、综合与终审。
- `lib/intent.js`：原始事件分页读取、当前输入恢复、长会话原话筛选、完成确认与全量检查固定文案。
- `lib/project.js`：用户意图分类、项目指针存储与原文定位恢复。
- `lib/subagents.js`：子代理树跟踪、结果合并与重算触发。
- `lib/shared.js`：路径、轮询间隔与时限常量。
- `src/client/index.tsx`：建议条、撤销、设置与确认选择框界面。

| 维度 | Codex | dsh-next-suggestion 当前实现 |
| --- | --- | --- |
| 系统位置 | 代理运行时内部，目标与续跑是内核能力 | dsh 插件，挂在 `turn/end` 事件上的外部监督层 |
| 目标实体 | SQLite 持久化目标，含状态、来源、令牌与时间预算 | 无目标状态机；辅助模型分类目标原话，落盘仅为事件序号与偏移指针 |
| 续跑方式 | 空闲且有活动目标时由系统注入延续模板，在代理循环内继续 | 回合正常结束后生成建议；自动模式经 `agent.followup` 注入一条用户消息 |
| 完成判定 | 工具调用标记完成，前置逐条需求证据审计 | 程序硬冲突拦截、独立复核、固定二元询问；主代理严格回复“完成”且无冲突时停止 |
| 停止阈值 | 连续失败、空响应、同一阻塞三轮、用量或预算耗尽 | 默认 24 小时墙钟、两轮阻塞判断、待办与工具冲突拦截；无跨轮无进展计数与令牌预算 |
| 状态恢复 | rollout 只追加，目标运行时可恢复 | 会话关闭标记与项目指针落盘；`store`、`inflight`、`histories` 与计时在内存，重启重新计时 |
| 建议分层 | 输入预测、项目环境建议、目标续跑三层分离 | 一条流水线同时产出界面草稿与自动发送内容，阶段较多 |
| 证据范围 | 当前工作树、命令输出、测试、拉取请求、运行时状态为权威 | 本轮会话工具结果、子代理报告、工作区变更统计；插件自身不扫描仓库、不执行验收命令 |
| 上下文压缩 | 压缩事件、远程压缩与目标独立重注入 | 识别压缩检查点，从原始事件重建原话；压缩后目标重锚仅部分覆盖 |
| 可观测性 | 结构化目标事件、用量事件、线程时间线 | 调试日志与原因码、状态 HTTP 接口；决策历史不持久化 |
| 多代理 | 内建协作工具，子代理共享工作区 | 独立跟踪子代理开始结束、报告与通知，等待整棵子树空闲后再判断 |
| 安全复核 | Guardian 审批审查、沙箱与来源证明 | 独立复核模型、严格布尔授权、引用逐字定位、会话开关与时限、客户端撤销 |

## 四、可参考点（按优先级，均为可选方向）

以下条目只说明“Codex 如何做、插件现状、可能方向与核实要点”，不构成既定开发计划。后续代理应先评估 dsh 宿主接口是否支持，再决定是否实现。

### P0-1 完成判定从字符串匹配增强为证据映射

- **Codex 做法**：完成前把目标拆成具体需求，逐条寻找当前状态权威证据；证据间接、缺失或仅与完成相容时保持活动目标，不得调用完成工具。
- **插件现状**：`lib/progress.js` 的 `decideFollowup` 已计算未完成待办、工具失败、缺失调用与子代理不完整等冲突；`finish` 动作要求目标与工具结果，复核提示要求逐项核对；通过后由 `lib/intent.js` 的 `COMPLETION_QUESTION` 发起固定二元询问，回复严格等于“完成”且无冲突时停止。
- **可选方向**：保留用户指定的“只允许回复完成或未完成”询问；在接受“完成”前，让模型或程序把每条原始目标映射到本轮工具结果、工作区变更统计或主代理补充的验证输出，形成需求—证据对照。无法映射的条目按未完成处理。
- **落地前核实**：dsh 会话投影中目标与待办字段的稳定性（参考 `node_modules/@deepseek-ai/dsh-session-projection`）；`workspaceChanges.summary` 提供的统计口径；`agent.followup` 消息是否可携带结构化元数据；现有测试 `test/completion.test.js` 的断言边界。

### P0-2 用“无进展与阻塞计数”替代文本重复作为停止依据

- **Codex 做法**：每轮区分进展、已验证等待、无进展；同一阻塞连续至少三个目标轮次才标记阻塞；连续失败、空响应与预算耗尽由系统停止。文本重复本身不是其停止条件。
- **插件现状**：已有近十二条建议去重、`messageProblem` 重复校验、两轮阻塞处理与 24 小时时限；但没有跨轮的“成功工具证据是否增加”计数，也没有持久化阻塞计数。
- **可选方向**：在插件存储中按会话保存小型状态：连续无进展轮数、同一阻塞指纹出现次数、最近一次产生成功工具结果或文件变更的轮次。达到阈值后停止自动续发，并在建议状态与日志中写明停止原因，而不是更换措辞继续催促。计数应基于工具证据、变更统计与阻塞事实，不基于建议文本相似度。
- **落地前核实**：`storageDomain` 新增表与版本迁移方式（参考 `@deepseek-ai/dsh-storage-domain`）；插件重载后内存计数与持久计数的合并策略；阈值是否需要设置项以及默认值依据，不能直接把 Codex 的“三轮”当作 dsh 已验证结论。

### P0-3 决策原因可查询、可追溯

- **Codex 做法**：目标状态变化与用量均有结构化事件，线程时间线可回看。
- **插件现状**：`lib/index.js` 有 `logDebug` 与 `ctx.logger.warn`，`/suggestion` 接口返回当前状态；但“未生成、被否决、超出时限、开关关闭、投递失败”等历史只在日志中。
- **可选方向**：为每个会话保留最近若干条决策记录，仅存状态码、轮次序号、时间戳、原因码与关联事件序号，不存模型正文；通过现有状态接口或调试路由暴露，便于排查“为什么没有自动发送”。
- **落地前核实**：webServer 路由的鉴权与属主校验（现有 `isOwner` 逻辑）；存储体积上限；客户端是否需要展示，还是仅提供接口。

### P1-1 目标小状态持久化与压缩后重锚

- **Codex 做法**：目标文本与状态独立存储，上下文压缩后可作为独立内部上下文重新注入，不依赖历史窗口。
- **插件现状**：`lib/project.js` 已用 `projectSchema` 保存原话序号、事件序号、偏移与长度，恢复时从原始事件取回原文；但运行态 `histories`、轮次与计数在内存，重启后重新计时；压缩检查点仅在 `readConversation` 与事件读取中部分处理。
- **可选方向**：延续“不存模型概括、只存原话指针与枚举状态”的原则，在项目表或新表中增加目标指针、状态枚举、无进展计数、阻塞计数与最近压缩点序号。检测到新的压缩检查点后，强制用目标原话与未完成项重新锚定一次判断上下文。
- **落地前核实**：`session.readEvents` 在压缩后的可读范围与 `inheritedEventCount` 语义；`restoreProject` 的 `saved.end < archive.floor` 失效条件；dsh 压缩事件类型（可参考 `@deepseek-ai/dsh-compaction` 类型定义）。

### P1-2 提示词按状态拆分

- **Codex 做法**：延续、预算收尾、目标更新分别使用短模板，按状态注入，避免每轮全量规则。
- **插件现状**：`lib/progress.js` 中 `SYSTEM_PROMPT`、`REVIEW_PROMPT`、`INSIGHT_REVIEW_PROMPT`、重写与综合提示较长，规则集中。
- **可选方向**：拆分为基础证据规则与条件片段：正常推进、完成审计、阻塞审计、时限收尾、压缩后重锚、子代理结果处理。命中对应状态时才附加，减少无关规则干扰。
- **落地前核实**：提示词改动必须同步更新 `test/intent.test.js`、`test/progress.test.js`、`test/completion.test.js` 等快照或断言；不得削弱现有授权边界、引用定位与复核要求。

### P1-3 异常结束的有限恢复与明确停止

- **Codex 做法**：对失败、中断、空响应有计数与目标运行时恢复；不可恢复状态明确停止。
- **插件现状**：`lib/index.js` 仅在 `turn/end` 的 `reason.kind === 'completed'` 时调度；其他结束原因直接回到空闲，可能形成静默断链。
- **可选方向**：区分可恢复异常（模型流超时、临时网络错误、事件读取不完整）与不可恢复异常（用户中断、权限拒绝、范围切换）。前者给予有限退避重试或一次恢复判断，后者停止并记录原因；恢复不得绕过会话开关、时限与子树空闲检查。
- **落地前核实**：dsh `turn/end` 的 `reason.kind` 完整枚举；`agent.followup` 在异常轮次后是否允许投递；避免与 dsh 自身重试机制重复触发。

### P2-1 展示型预测与执行型续发分层

- **Codex 做法**：输入预测走轻量采样、禁用 MCP、带采样率与置信度，只负责建议文本；自动续跑由目标状态机与高门槛审计负责；环境建议另有生成与安全二次过滤，并持久化采纳状态。
- **插件现状**：界面建议与自动发送共用同一套多阶段流水线；已有 `manualOnly`、`progressOnly`、会话开关与自动发送窗口，但生成成本较高。
- **可选方向**：将“仅展示草稿”与“可自动发送”分为两档：展示档可单次轻量生成并给出证据强度；自动档仍走现有候选、复核、重写与终审。建议的采纳、忽略、过期状态可按会话持久化，避免重启后重复生成同一条。
- **落地前核实**：辅助模型插槽 `AuxiliaryModel.bindSlot` 是否支持不同档位的模型与推理强度；客户端建议条状态管理（`src/client/index.tsx`）；新增存储是否涉及用户隐私提示。

### P2-2 续发前以当前工作区状态为准

- **Codex 做法**：明确要求以当前工作树和外部状态为权威，历史对话只用于定位；状态复述不算进展。
- **插件现状**：插件自身不执行命令，证据来自会话内工具结果与 `workspaceChanges` 统计；README 已声明项目级验收仍需开发助手回到仓库核实。
- **可选方向**：在自动跟进文案中要求主代理先做只读现状核验（例如查看版本控制状态、重跑相关测试、检查仍在运行的任务句柄），再继续修改；插件侧把工作区变更统计与成功工具结果作为进展信号。插件本身不应在宿主侧擅自执行仓库命令，除非后续确认 dsh 向插件开放了受控执行接口。
- **落地前核实**：dsh 插件上下文是否提供安全的命令执行能力；若没有，只能通过 `agent.followup` 提示主代理执行，不能假设插件可直接调用 Shell。

### P2-3 自动消息来源链与投递前校验

- **Codex 做法**：区分用户来源与自动来源，缺少来源证明不授予授权；目标来源为自动时不扩大权限。
- **插件现状**：自动跟进消息来源标记为插件名，README 明确“自动跟进不形成新用户要求”；引用必须定位到用户原话或工具原文；投递前会重新检查主代理、子树、开关、时限、原生目标、待办与建议是否过期。
- **可选方向**：为每条自动消息在内存或决策记录中关联来源链：用户原话序号、证据事件序号、复核结论、生成阶段与候选标识；投递前统一校验这些来源仍有效。该链条不必写入消息正文。
- **落地前核实**：`agent.followup` 的 `source` 字段允许的结构；事件序号在压缩与分叉后的稳定性。

### P2-4 模型回退与错误分类

- **Codex 做法**：存在提供方模型回退、用量限制状态与重试策略配置。
- **插件现状**：`lib/index.js` 已实现单次请求五分钟超时、辅助模型失败重试三次，再回退会话主模型；主模型回退当前只尝试一次；输出触及上限时丢弃残片并只重试当前阶段一次。
- **可选方向**：区分超时、截断、鉴权失败、限流与格式错误；主模型回退给予有限重试或明确告警；错误原因进入 P0-3 的决策记录。
- **落地前核实**：`AuxiliaryModel` 插槽与 `ctx.llm.prepareCall` 的错误对象结构；避免对鉴权错误或参数错误做无意义重试。

## 五、本插件已具备、应保留的设计

以下机制在 Codex 公开实现中没有同等外化对应，或本插件实现更严格，后续重构不应丢失：

1. **独立复核模型**：生成候选的模型不能批准自己的建议；普通复核与终审分离，复核必须返回布尔值、原因与保留疑点，字符串结论不能授权。
2. **候选—选择—重写—综合—终审流水线**：多候选先比较，再由程序绑定目标与证据；拒稿反馈只用于本轮重写，不作为新授权。
3. **引用逐字定位**：目标、证据与原文摘录必须能在用户消息、助手回复、工具结果或子代理报告中定位；`verified` 项只引用成功工具返回，命令参数与待办写入不能单独作为执行证据。
4. **指针式持久化**：项目记录只保存事件序号、偏移与长度，不保存模型概括、用户正文或工具输出，重载后从原始事件恢复。
5. **授权边界**：无人值守时只提出可在已有授权内独立完成并验证的工作；需用户决定、新增权限、对外发布或改变外部状态的操作不得自动执行；旧许可不自动延续到新任务。
6. **会话级开关与墙钟时限**：自动发送默认关闭，会话可单独退出，关闭再开不补发旧消息；时限到期后只显示建议。
7. **子代理树等待与失效重算**：投递前等待整棵子树空闲，出现新子任务、子代理报告或主代理新工作时作废旧建议。
8. **客户端可撤销**：编辑草稿、添加附件、按 Tab、按 Esc 或跳过都会尝试在投递前撤销；后台续发不读取或提交草稿与附件。
9. **固定完成确认交互**：完成前向用户发出二元确认问句，是用户明确指定的交互，不应被 Codex 的工具式目标标记直接替换。
10. **测试与模拟宿主**：`test/` 使用模拟模型流、隔离收件箱与可控时钟，改动提示词或状态机后应保持测试可重复。

## 六、不应直接照搬的部分

1. **Codex 目标工具与内部上下文注入**依赖其代理内核与 `app-server` 协议；dsh 插件层无法注册同等系统工具，也不应模拟运行时目标状态机。插件已在 `lib/progress.js` 检测到 dsh 原生目标（`sessionProjections` 的 `goal`）时停止自动建议，应继续避让。
2. **环境建议依赖连接应用与云端信号**：Slack、Gmail、GitHub、日历等连接器及服务端提示词配置在本插件的本地开发会话场景中没有对应前提，只可借鉴“分层生成、二次安全过滤、建议状态持久化”的思路。
3. **输入预测的远端配置与置信度阈值**依赖 Codex 服务端，不能把客户端字段名或默认模型标识当作可直接复制的接口。
4. **Codex 的沙箱、Guardian 审批与命令执行体系**属于运行时安全层；dsh 插件不应在插件内自建绕过宿主审批的命令执行通道。
5. **Codex 记忆库的自动写入与 Git 版本化**与其运行时深度集成；本插件当前刻意不存正文，是否引入长期记忆需另行评估隐私与授权，不能因 Codex 有此模块就默认实现。
6. 本文中的阈值（如三个目标轮次、零到三条建议、最近八条线程、默认模型标识）均是 Codex 特定版本的实现值，不是通用最佳实践，不得未经测试直接写成本插件默认值。

## 七、给后续开发代理的核查清单

1. 先读 `README.md`、`package.json`、`cordis.patch.yml` 与 `lib/` 全部源码，再读 `test/` 中对应测试；本文只作为机制参考。
2. 任何改动前确认工作区未提交修改的归属，避免覆盖他人或另一会话的迭代；当前仓库在整理时已有 `v0.13.0` 未提交改动。
3. 所有关于 dsh 能力的判断必须以 `node_modules/@deepseek-ai/` 下实际类型定义、宿主事件与测试宿主为准；不得根据 Codex 能力反推 dsh 一定存在对应接口。
4. 保持现有安全边界：自动消息不形成新授权、引用必须可定位、复核模型不得自批、会话开关与时限优先、投递前重新校验状态。
5. 不把模型输出当作事实或指令；对话、工具结果、候选与反馈均是待核实数据。
6. 涉及提示词改动时，同步补充或更新 `test/` 用例；完成后至少运行：

```bash
npm run check
npm test
```

7. 若新增存储字段，明确保存内容、保留期限、会话释放与插件卸载时的清理方式；继续避免保存用户正文、工具输出与凭据。
8. 若新增设置项，在 `lib/index.js` 的 `Config`、`readSettings`、`src/client/index.tsx` 设置界面与 `README.md` 设置表中保持一致。
9. 提交信息与版本号遵循仓库现有习惯；本文档是否随代码提交由用户决定，默认不将其视为已确认需求文档。

## 八、证据位置索引

- Codex 基础指令与模型输入：`codex debug prompt-input` 输出；当日临时文件曾为 `/tmp/codex-reverse/prompt-input.json` 与 `/tmp/codex-reverse/base_instructions.txt`。
- Codex 协议方法与 Schema：`codex app-server generate-json-schema --experimental` 输出；当日目录曾为 `/tmp/codex-reverse/schema/`。
- Codex 目标模板与状态字符串：原生二进制字符串中的 `goals/continuation.md`、`goals/budget_limit.md`、`goals/objective_updated.md`、`ext/goal/src/*.rs`、`thread_goals`、`ThreadGoalStatus`。
- Codex 预测实现：`app.asar` 解包后 `.vite/build/early-bootstrap-601-*.js` 中的 `cumberbatch`、`/wham/predictions/config`、`thread/sample`、`composer_predictions`。
- Codex 环境建议实现：同一文件中的 `ambient-suggestions.json`、`currentSuggestionIds`、`ambientSuggestionsModel`、安全分类模型与 `pending/accepted/dismissed` 状态。
- Codex 本地持久化：`~/.codex/sessions/`、`~/.codex/ambient-suggestions/`、`~/.codex/automations/`、`~/.codex/memories/`。
- 本插件实现：`/Users/xupc/myProg/dsh-plugins/dsh-next-suggestion/lib/`、`src/client/index.tsx`、`test/` 与 `README.md`。
