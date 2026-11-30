# alma-hindsight 全面审查报告（v0.1.0 → v0.2.0）

审查基准：`plugin/main.js`、`bin/alma-hindsight.js`、`mcp/hindsight-mcp.js`、`scripts/install.mjs`、`hooks/hooks.example.json`、`test/*`，对照官方 `@vectorize-io/hindsight-coding-agents`（`/root/.hindsight/coding-agents/dist/index.js`，32511 行）。

结果：**发现 16 个问题（2 个高危数据丢失级、4 个中危、10 个低危/健壮性），全部修复；新增/调整 21 个测试，48/48 全绿。**

---

## 1. 任务 1：project 标签（已实现）

按官方 `retain-stamp.ts` 的机制实现，而不是简单追加一个标签——这样配置面与 Pi 完全兼容，Alma/本地 Pi/远程 Pi 可以用同一份 `coding-agent.json` 表达相同的标签策略：

- **`buildRetainStamp(cfg, ctx)`**（`plugin/main.js`）：模板化生成 `{tags, metadata, context}`。
  - 配置字段：`retainTags`（默认 `["project:{gitProject}"]`）、`recallTags`（默认 `[]`）、`recallTagsMatch`（默认 `any`）、`retainMetadata`、`retainContext`；env 覆盖 `HINDSIGHT_RETAIN_TAGS` / `HINDSIGHT_RECALL_TAGS` / `HINDSIGHT_RECALL_TAGS_MATCH`（逗号分隔）。
  - 解析器：`{gitProject}`（走已有的 `gitProjectName()`，worktree 感知——linked worktree 与主 checkout 打同一项目名，同官方）、`{project}`、`{harness}`、`{bankId}`、`{sessionId}`、`{branch}`、`{channel}`、`{user}`、`{timestamp}`。
  - 保留前缀防护（同官方）：配置的 `source:` / `harness:` 条目被丢弃并告警——这两个标签是文档列表过滤和 agent logo 的依据，模板不能顶掉内置值。
- **retain 打标签**（conversation / gitlog / git commit / ingest_document / capture_initiative marker / CLI retain 全部走同一 stamp）：`tags = [...new Set([...stamp.tags, "source:chat", "harness:alma"])]`——配置标签在前、内置在后去重，与官方 `writeSession` 的顺序一致。
- **recall 可选过滤**：`recallTags` 非空时，`HindsightClient` 构造出 `tagFilter = {tags, tags_match}`，合并进 `recallObservations` 和 `reflect` 的请求体（tagFilter 覆盖 `recallOptions.tags`、`query` 永远最后，同官方）。

默认 retain 标签示例（fake git 仓库 myrepo）：`["project:myrepo", "source:chat", "harness:alma"]`，metadata 附带 `branch`。

## 2. 发现的问题与修复（任务 2）

严重级别：🔴 数据丢失 / 🟠 功能错误 / 🟡 健壮性·兼容。

### 2.1 🔴 retain 游标竞态——in-flight 期间到达的回合被标记为已保留但从未写入（`plugin/main.js`）

- **根因**：`retainConversation` 在 `await client.retain(...)` 完成后才执行 `st.retainedTurns = st.turns.length`。retain 期间新到的回合不在保留快照里，却被后来的 `turns.length` 一并计入游标。若该回合是线程最后一个交换（正是并发合并的典型场景），它**永久丢失**——`flush()` 结束、无事件再触发补写。
- **修复**：游标改为从**快照长度**推进（`const count = st.turns.length` 在 retain 前取，成功后 `st.retainedTurns = count`），外层加 `while (st.turns.length > st.retainedTurns)` 循环：in-flight 期间到达的回合在本次完成后被下一轮补保留。失败仍不清游标，下个事件重试。
- **测试**：`engine: a turn arriving during an in-flight retain is not lost`（mock 延迟 150ms 制造竞态窗口，旧代码下该测试失败——最终文档缺 "second reply"）。

### 2.2 🔴 hook 模式转写保留完全失效——每次 didReceive 用单回合文档**替换**整段对话（`bin/alma-hindsight.js`）

- **根因**：每个文件钩子是独立短命进程，`hookMode` 里 `engine.onDidReceive()` 落在一个全新 `MemoryEngine` 上：turns 只有当前这一条助手消息。保留 `conversation:<threadId>` 时，服务端按 document_id **替换**——于是每个 didReceive 都把线程文档替换成单条消息，最终 bank 里只剩最后一条回复；用户回合（willSend 事件、另一个进程）从未被保留。兜底路径的对话记忆实际上不可用。
- **修复**：新增 **`FileTurnStore`**（`plugin/main.js` 导出）：每线程一个 JSONL（文件名 = sha256(threadId)，threadId 永不进路径）+ `.meta.json` retained 游标，存于 `~/.cache/alma-hindsight/transcripts`（`ALMA_HINDSIGHT_CACHE_DIR` 可覆盖，14 天未动自动清理）。hookMode：willSend 追加 user 回合、didReceive 追加 assistant 回合后从 store 读**全量**转写，经 `engine.retainTurns()` 保留并推进游标；另支持 `tool.didExecute` 追加 action 回合。撕裂行（被杀进程留下的半行 JSON）读取时丢弃。
- **测试**：`cli: hook mode accumulates the transcript across hook processes`（两个独立子进程分别跑 willSend / didReceive，断言最终文档含 `[user, assistant]` 两回合且带 project 标签）；`turn store: append/read/cursor roundtrip...`。

### 2.3 🟠 首条消息注入闩锁过早——服务器慢一次，线程记忆注入永久关闭（`plugin/main.js`）

- **根因**：`onWillSend` 在**尝试注入之前**就 `st.injected = true`。`sessionStart` 超时（`injectTimeoutMs` 内 race 失败）返回原文时，闩锁已置位——服务器恢复后该线程也永远不再注入。
- **修复**：闩锁移到确认能注入之后（拿到 preamble 才置位）；超时路径注释明确"下一条消息重试"。
- **测试**：`engine: a slow server does not latch injection off for the thread`（400ms 延迟 + 100ms 超时 → 首条原文发出；延迟解除后第二条正常注入；旧代码下失败）。

### 2.4 🟠 `install.mjs` Windows 路径解析——已知修复清单的漏网之鱼（`scripts/install.mjs`）

- **根因**：`resolve(new URL("..", import.meta.url).pathname)`。Windows 上 `pathname` 是 `/C:/...`（多前导斜杠）且空格等字符保持百分号编码（`%20`），`resolve` 无法修复。此前修 `fileURLToPath` 时漏掉了这一处。
- **修复**：`resolve(dirname(fileURLToPath(import.meta.url)), "..")`。
- **测试**：`test/install.test.mjs` 5 个用例全走真实安装器子进程。

### 2.5 🟠 `--uninstall` 留下指向已删除插件的 hooks.json 条目（`scripts/install.mjs`）

- **根因**：卸载只删插件目录。hooks.json 里每个事件的 `node .../alma-hindsight.js hook` 命令指向已不存在的文件——此后**每轮聊天都报 hook 错误**，直到手工编辑。
- **修复**：卸载时同步从 hooks.json 剔除我们的条目。且按 **hook 级**过滤而非 entry 级（`--hooks` 合并会把我们的命令追加进已有 entry，entry 里可能混着外部 hook，整 entry 删除会误伤——写测试时发现并修正的实现）。空 entry / 空事件对象随之清理。
- **测试**：`uninstall: removes the plugin AND strips its hook entries`、`uninstall: keeps a pre-existing foreign entry`。

### 2.6 🟠 hook 模式后台 git seed 被进程退出杀死（`bin/alma-hindsight.js` + `plugin/main.js`）

- **根因**：`sessionStart` 里 seed 是 fire-and-forget；hook 是短命进程，`thread.activated` 处理完 main 即结束，Node 退出时 seed 的 retain POST 还在飞。冷 bank 的 hook 路径实际永远 seed 不完整。
- **修复**：`seedGitIfCold` 改为 promise 守卫（并发调用共享一次执行；失败重置守卫，下个事件重试——此前 `gitSeeded` 在失败前置位且永不复位，同样是缺陷 2.6b）；新增 `engine.seedDone()`，hookMode 在 `thread.created/activated` 里 `await engine.seedDone()` 后才退出。
- **测试**：`cli: hook mode seed completes before the process exits`、`engine: a failed git seed is retried on the next attempt`。

### 2.7 🟡 recall 容忍 429——限流时静默返回空记忆（`plugin/main.js`）

- **根因**：`recallObservations` 传了 `tolerate: [429]`，`req` 的 429 重试循环被跳过，第一个 429 就直接把错误体当结果解析成 `[]`。官方客户端对 recall 的 429 是照常重试的。
- **修复**：去掉 tolerate，429 按 `Retry-After` 重试（至多 3 次，与官方一致）；重试耗尽后抛错由调用方降级（注入路径已有 catch → 空观察结果）。
- **测试**：`client: a 429 on recall is retried instead of silently returning nothing`。

### 2.8 🟡 MCP stdin 关闭时 flush 未等待就 `process.exit(0)`（`mcp/hindsight-mcp.js`）

- **根因**：`engine.flush().catch(() => {}); process.exit(0)` —— flush 是异步的，exit 立即杀掉在飞的写回。
- **修复**：`flush().catch(...).finally(() => process.exit(0))`（flush 内部 30s 有界，不会挂死）。

### 2.9 🟡 MCP `initialize` 硬编码协议版本（`mcp/hindsight-mcp.js`）

- **修复**：回显客户端请求的 `protocolVersion`（MCP 版本协商；客户端说更新的修订版也能拿到自己的版本号）。服务器版本号随包升到 0.2.0。

### 2.10 🟡 CLI 多词查询被截断（`bin/alma-hindsight.js`）

- **根因**：`recall`/`reflect` 只取 `argv[2]`，`pages search` 只取 `argv[3]`——不带引号的 `alma-hindsight recall config loader` 查询只剩 "config"。
- **修复**：这三个命令的查询参数改为全部非 `--` 参数拼接（`joinArgs`），带引号与不带引号行为一致。
- **测试**：`cli: multi-word recall and pages-search queries are not truncated`（mock 回显收到的 query）。

### 2.11 🟡 `opIds` 无上限增长、`drain()` 无人调用（`plugin/main.js`）

- **修复**：opIds 截尾保留最近 `MAX_TRACKED_OPS=200` 个（长会话内存有界）；`drain` 保留为显式 API（CLI 可用），不在常规路径调用——Alma hook 有 30s 超时，等待服务端抽取完成不现实，`async: true` 提交后抽取在服务端继续。

### 2.12 🟡 `sessionStart` 拒绝被永久记忆（`plugin/main.js`）

- **修复**：失败的 `sessionStartPromise` 清除记忆（identity 比较，防竞态误清新 promise），后续事件重试。当前每个内部步骤都有 catch，此修复是纵深防御（如 `recallOptions` 配置畸形导致构造抛错时）。

### 2.13 🟡 retain context 同步官方双角色文案（`plugin/main.js`）

- **原因**：官方 `DEFAULT_RETAIN_CONTEXT` 明确了说话人归属（"user turns are the user's words and decisions, assistant turns are yours… record it as the agent's claim"）。旧文案 "a coding session between the developer and their coding agent" 不区分说话人——官方注释明说这会让助手的提议被抽取成用户的决定、让 agent 的"已修复"声明被当成既成事实。
- **修复**：`RETAIN_CONTEXT` 换成官方文案；`retainContext` 配置可覆盖。

### 2.14 🟡 `--limit 0` 变 300、`--deepen` 无值变 1（`bin/alma-hindsight.js`）

- **根因**：`Number(args["--limit"]) || 300` 把显式 0 当 falsy；布尔 `true` 被 `Number()` 成 1。
- **修复**：`Number.isFinite` + `> 0` 校验。

### 2.15 🟡 CLI `retain` 的 docId 与工具面不一致（`bin/alma-hindsight.js` + `plugin/main.js`）

- **根因**：工具面 `hindsight_ingest_document` 对非 ASCII 标题有 sha256 后缀防碰撞，CLI 版没有——中文标题 slug 为空落到 `"doc"`，多个文档互相顶替。
- **修复**：抽出共享 `documentIdFor(title)`，两处统一；CLI retain 同时打上 retain stamp（project 标签）。

### 2.16 🟡 recall 查询无长度上限（`plugin/main.js`）

- **修复**：新增 `injectQueryMaxChars`（默认 4000，env/文件可调），注入路径的 recall 查询截断——超大首条消息（粘贴日志）不会撑爆请求体。goal 截断（4000）原有。

### 其余审查结论（未改动，确认无问题）

- **Windows 清单复核**：`fileURLToPath`（bin ✓、install ✓ 本次补）；git 子命令全部走 `git -C <dir>`，无 `--show-toplevel`/`-C ... toplevel` 依赖；`execFile` 带 `windowsHide`、不依赖 shell；`hookMode` 输出路径无显式 `exit`（防管道截断），MCP 关闭路径先 await 再 exit；`isWithin` win32 大小写不敏感、尾分隔符正则用 `sep`。**无其他遗漏。**
- **payload 解析**（`firstArg`/`threadIdOf`/`cwdOf`/`messageTextOf`/`mutableMessageText`/`toolDescriptionOf`）：多字段名兼容、类型守卫齐全、永不抛；willSend 的 `updatedInput` 注入路径按任务要求**保持现状**。
- **`gitProjectRoot`** 的 `--absolute-git-common-dir` 与官方 `resolveProjectRoot` 语义一致（linked worktree 归并到主 checkout）。
- **`seedGitLog` 的 step/start 数学**：与官方 `gitLogText` 逐行同构，非 bug。
- **flush()**：只等 in-flight retain（有界 30s），不等待服务端抽取——与官方 hook 语义一致。
- hooks.example.json 的三个事件保留；`tool.didExecute` hookMode 已支持但示例默认不启用（每次工具调用一个进程开销大，插件进程内路径免费记录；`$comment` 已说明）。

## 3. 与官方插件的差距（任务 3）

### 已同步

| 官方能力 | 同步方式 |
|---|---|
| retain-stamp（retainTags/recallTags/recallTagsMatch/retainMetadata/retainContext + 全套解析器 + 保留前缀防护） | 完整移植（async 解析器变体适配我们的 async git 探测），见 §1 |
| 401 凭证刷新重放（`refreshToken`/`tokenProvider`） | `fetchWithAuth` 统一签名点：401 时重读配置、token 变了才重放一次（长驻 Alma 插件进程在 token 轮换后无需重启） |
| recall/reflect 的 tagFilter | `HindsightClient.tagFilter`，recallOptions 之后、query 之前合并（同官方优先级） |
| recall 429 重试 | 去 tolerate，同 §2.7 |
| `DEFAULT_RETAIN_CONTEXT` 双角色文案 | 同 §2.13 |
| `{gitProject}` 的 worktree 感知 | 原本就有（gitProjectRoot），stamp 沿用 |
| 哈希 cron（`H` 字段）客户端展开（`expandCronHash`/`pageTriggerFor`） | 官方在客户端把 `H * * * *` 展开成具体分钟再发给服务器；我们此前原样发送 `H`。已移植（sha256 种子、字段范围、逐字段展开） |
| captureInitiative 的 stamp 透传 + marker 标签 | 同官方：marker 标签 `[...stamp.tags, "knowledge:feature-work"]`，metadata 合并 |
| MCP 协议版本回显 | 同 §2.9 |
| 会话游标跨进程持久化（官方 cursor 文件的思路） | 按 Alma hook 模型改造成 `FileTurnStore`（同 §2.2），语义对应而非逐行照搬 |

### 未同步（及原因）

| 官方能力 | 不同步的原因 |
|---|---|
| codebaseSurvey（代码库调研 pipeline，survey pages/baseline marker/预算控制） | 重型管道。当前策略是 Alma/本地 Pi/远程 Pi **共享同一项目的库**，本地 Pi daemon 已在同一 bank 上做 survey；Alma 再跑一遍是纯粹重复消耗。需要时可后续按需移植。 |
| gitlog 增量 append（`syncGitLog`/`appendGitLog`/`commitsSince`/`documentTags`）+ `gitIngest: message/full/none` 门控 | 同上：git 深化由共享同一 bank 的 Pi 侧承担，Alma 冷库检查（`source:git` all_strict）足够；增量 append 依赖服务端 append 能力探测，复杂度收益比不划算。`gitIngest` 门控在 Alma 场景（autoSeed 布尔）已覆盖主需求。 |
| append 模式 retain（`appendSupported` 探测、`settleOps`、uuidV5 幂等 operation id） | 我们用 replace 模式 + 确定性 document_id 收敛，转写量级小；append 探测与游标 ops 管理是官方为高频 hook 进程设计的，Alma 进程内路径无此压力。 |
| 每回合重注入 / `pageRefreshEveryTurns` 一行提醒 / `autoInjectEveryTurns` | Alma 的注入设计是每线程一次（README 明确），且工具多数经 MCP/CLI 通道暴露，逐回合提醒收益低；官方实测数据（10→1 提频使搜索率 15%→32.5%）来自其原生工具注册环境。保留为设计差异。 |
| `optInOnly`/`optInPaths`、`paths`/`banks`/`harnesses` 分层配置、per-bank 覆盖 | 配置面膨胀。Alma 已按项目动态分库（coding-agent::{gitProject}），per-dir opt-in 的主要场景（共享 bank 里挑项目）已由分库本身解决。 |
| daemon 模式 / `serverMode` / `apiPort` / embed | 属于官方独立安装器/守护进程的领域，不是插件职责。 |
| `rateLimitPatienceMs` 有界耐心 | 我们的 3 次×≤30s 重试上限等价覆盖。 |
| `injectQueryMaxChars`（官方默认无限，可配） | 采用了更保守的默认 4000（§2.16）——官方默认不设限，对 Alma"首条消息即完整需求文档"的场景是实际风险；可通过配置调大。 |
| 会话文件渲染（Claude/Codex 等读宿主 transcript JSONL） | Alma 文件钩子无已验证的 transcript 路径，FileTurnStore 是等价替代。 |

## 4. 测试

- 全套 `node --test test/*.test.mjs`：**48/48 通过**（engine 43 + install 5），全程离线（mock API + fake git），含 5 个端到端子进程用例（CLI hook 两进程转写累积、seed 完整性、安装/卸载、MCP）。
- 新增覆盖：retain 竞态、注入闩锁重试、seed 失败重试、429 重试、401 刷新重放、recallTags/reflect tagFilter、retain stamp（解析器/保留前缀/metadata/context）、cron 哈希展开、documentIdFor、FileTurnStore（撕裂行/游标/过期清理）、hook 跨进程转写、CLI 多词参数、安装器幂等/合并/卸载、MCP 版本回显。
- mock 增强：一次性 `failNext`（状态/头）、全路由 `delayMs`、recall/search 回显收到的 query（使 CLI 参数与过滤可断言）。

## 5. 改动文件清单

| 文件 | 改动 |
|---|---|
| `plugin/main.js` | retain-stamp（buildRetainStamp/applyTemplateAsync/gitBranch）；retainTags/recallTags/recallTagsMatch/retainMetadata/retainContext/injectQueryMaxChars 配置 + env；client：tagFilter、401 刷新重放、recall 429 重试、opIds 上限、captureInitiative cron 展开 + stamp；RETAIN_CONTEXT 官方文案；engine：retain 游标竞态修复、注入闩锁修复、sessionStart 拒绝重试、seed promise 守卫 + seedDone、retainTurns；FileTurnStore；documentIdFor；toolSpecs（ingest/capture/diagnose）升级；版本 0.2.0 |
| `bin/alma-hindsight.js` | hookMode：FileTurnStore 转写累积、seed 等待、tool.didExecute；CLI 多词查询、retain/seed 参数与 stamp、documentIdFor |
| `mcp/hindsight-mcp.js` | close 先 flush 后 exit；initialize 协议版本回显；版本号 |
| `scripts/install.mjs` | fileURLToPath 修 Windows 路径；--uninstall 按 hook 级剔除 hooks.json 条目；matcher 取示例值 |
| `hooks/hooks.example.json` | `$comment` 更新（转写存储、卸载行为、可选 tool.didExecute） |
| `test/helpers.mjs` | mock：failNext/delayMs、recall/search 回显 query |
| `test/engine.test.mjs` | 新增 18 个测试 + 既有断言随 stamp 扩展 |
| `test/install.test.mjs` | 新文件：安装器 5 用例 |
| `README.md` | 新配置字段表、hook 转写存储说明 |
| `package.json` / `plugin/manifest.json` | 版本 0.2.0 |
| `REVIEW.md` | 本报告 |

---

# 附录：v0.2.0 上线实测发现的问题（2026-11-30，Alma 重启后）

远程审查（t11）在**隔离环境**里做的，Alma 真实加载后暴露出 6 个 t11 无法发现的问题——全部因为 t11 只有 Linux 环境、且没有 Alma 本体可对照真实事件契约。已全部修复，48/48 全绿。

## A1 🔴 manifest 位置错误——插件从未被 Alma 加载

- **现象**：`/api/plugins` 里只有 `deveco-oauth`，没有 `alma-hindsight`。日志里零条 `[Plugin:alma-hindsight]`。
- **根因**：`install.mjs` 把 `plugin/` 整个目录拷进 `plugins/alma-hindsight/plugin/`，manifest 落在 `plugins/alma-hindsight/plugin/manifest.json`。Alma 只扫 `plugins/<id>/manifest.json`。
- **修复**：install 脚本额外把 `manifest.json` 和 `main.js` 复制到插件根目录。
- **验证**：`/api/plugins/refresh` 后插件出现在列表，`status: enabled`。

## A2 🔴 事件 payload 全错——插件加载了但功能全废

Alma 的真实 payload 与代码假设不符，三个事件同时失效：

| 事件 | Alma 真实 shape | 原代码假设 | 后果 |
|---|---|---|---|
| `chat.message.willSend` | `{threadId, content, parts, model, providerId}` + 第二参数 `state` | 只有 payload，靠返回值 | 注入完全没生效 |
| `chat.message.didReceive` | `{threadId, message:{parts}, response:{content}}` | `message.content` | 永远取不到文本 → 一次 retain 都没发生 |
| 所有事件 | 无 `cwd` 字段 | `payload.cwd` | 回落到 `process.cwd()` = `D:\Soft\Alma` → 记忆写进错误的库 |

- **修复 1（注入）**：Alma 的 `PluginManager.trigger` **丢弃 handler 返回值**，只认对第二参数 `state` 的修改（`state.content` / `state.parts`）。改为写 `state`。
- **修复 2（文本）**：`messageTextOf` 增加 `message.parts` 和 `response.content` 两个候选。
- **修复 3（工作区）**：新增 `primeThreadWorkspace(threadId)`——通过 Alma 本地 API `GET /api/threads/{id}` → `workspaceId` → `GET /api/workspaces/{id}` → `path` 解析真实项目根，按 threadId 缓存。`cwdOf` 优先用它。
- **验证**：`<hindsight_pages>` + `<hindsight_memory>` 正确拼在用户消息前，`parts` 与 `content` 同步。

## A3 🟠 工具注册签名与权限都不对

- **根因**：Alma 的签名是 `tools.register(name, definition)`（两参数），权限名是 `tools:register`。原代码传单对象、manifest 也没声明权限。
- **后果**：`tool registration failed: Plugin alma-hindsight does not have permission to register tools`，9 个记忆工具一个都没注册。
- **修复**：改成两参数调用；manifest 加 `tools:register`。
- **验证**：日志 `registered 9 memory tools`，9 个 `alma-hindsight.hindsight_*` 全部在册。

## A4 🟠 文件钩子 matcher `"*"` 是非法正则

- **现象**：`[Hooks] Invalid matcher regex: *`，3 个文件钩子全部静默失效。
- **根因**：Alma 执行 `new RegExp(matcher)`，`"*"` 抛错后 fallback 到 `/^$/`（永不匹配）。
- **修复**：`hooks.example.json` 和 install 的默认值改为 `".*"`；merge 逻辑额外修复历史遗留的 `"*"`。
- **验证**：重载后无报错，`Registered 3 file-based hook handlers`。

## A5 🟠 文件钩子输入/输出契约都不符

- **输入**：Alma 传 `{hook, input, matcher}`——事件名在 `hook`，真 payload 嵌在 `input` 下。原代码找 `payload.event`，永远拿不到事件名。
- **输出**：`applyResult` 只读 `updatedInput.content`（字符串）和 `updatedInput.parts`（数组）。原代码写 `updatedInput.message.content`，Alma 完全忽略。
- **修复**：解析 `payload.hook` / `payload.input`；输出改为 `{decision:"block", updatedInput:{content, parts}}`。
- **验证**：真实契约端到端跑通，注入内容正确、`parts[0].text === content`。

## A6 🟡 启动预热打到 Alma 安装目录

- **现象**：`no git repo at D:\Soft\Alma — skipping git seed`。
- **根因**：`activate()` 末尾用 `process.cwd()` 预热 session，而 Alma 的 cwd 是安装目录。
- **修复**：删掉预热。真正的预热由 `thread.created` / `thread.activated` 按线程做。

## A7 🟡 Windows 测试环境三连（测试代码问题，非插件缺陷）

1. `import(绝对路径)` 在 Windows 被当成 URL scheme → 改 `pathToFileURL(...).href`。
2. 无扩展名的 `git` shell stub，Windows 靠 PATHEXT 找不到；Node 24 又禁止 `execFile` 执行 `.cmd` → 新增 `HINDSIGHT_GIT_SCRIPT`，用 `sh <stub>` 跑。
3. 上述环境变量在模块加载时读取，而测试在 `before` 里才设置 → 改成每次调用时读。

## A8 🟡 mock 未按 bank 隔离，测试互相污染

- **现象**：`cold bank seeds gitlog` 等 3 个测试单独跑通过、并发跑失败。
- **根因**：mock 的 `/documents` 不区分 bank，前面测试后台 seed 写进 `coding-agent::myrepo` 的文档让后续测试的库看起来是 warm。
- **修复**：mock 记录每篇文档所属 bank，`GET /documents` 按 bank 过滤。

## 复现验证（真实 Alma 环境）

```
# 注入
echo '{"hook":"chat.message.willSend","input":{"threadId":"...","content":"测试","parts":[{"type":"text","text":"测试"}]}}' \
  | node ~/.config/alma/plugins/alma-hindsight/bin/alma-hindsight.js hook
→ {"decision":"block","updatedInput":{"content":"<hindsight_pages>...测试","parts":[...]}}

# retain
echo '{"hook":"chat.message.didReceive","input":{"threadId":"...","message":{"parts":[{"type":"text","text":"回复"}]}}}' \
  | node .../alma-hindsight.js hook
→ 文档 conversation:<threadId>，tags: harness:alma,project:connect-github,source:chat
```

## 遗留

- 文件钩子与插件内事件路径**同时启用**会双写：文件钩子每个事件多一次进程 spawn（~1.2s），且两条路径各自维护游标。当前配置同时装了，实测无害（retain 是 replace 模式，幂等），但可只留一条。建议：**插件内路径为主，文件钩子作为 Alma 重启前的兜底**。
- `HINDSIGHT_API_LLM_*` 切换仍需服务器访问权。

---

# 附录 B：移除文件钩子（v0.3.0，2026-11-30）

用户要求「钩子还有存在的必要么？如果没有必要，那么进行清除相关代码，保持项目的洁净」。

## 结论：没必要，但直接删会丢数据

钩子原本是「不确定 Alma 插件能否正常加载」时的兜底。实测证明插件事件 100% 可靠后，钩子只剩缺点：每个事件多 spawn 一个进程（~1.2s）、与插件内路径各维护一套转写游标、代码量翻倍。

**但删之前必须先补一个洞**：插件内路径原来把 turns 存在内存 Map（`this.threads`）里，Alma 重启即清空。而对话文档用 `strategy: conversation`，是 **replace** 语义——重启后第一次 retain 会把整篇文档覆盖成只剩重启后的几轮，**重启前的历史全部丢失**。钩子路径因为有 FileTurnStore 反而是安全的，直接删钩子会把这个保护一起删掉。

## 修复顺序（先补洞，再删）

1. **`threadState()` 从磁盘恢复**：初始化时 `new FileTurnStore(threadId)`，用 `store.turns()` 填充内存数组，`retainedTurns = min(store.retainedCount(), turns.length)`。
2. **`recordTurn()`**：新回合同时写内存数组和磁盘 JSONL。
3. **游标持久化**：retain 成功后 `st.store.markRetained(count)`。
4. **清理迁移**：`FileTurnStore.cleanup()` 从 `bin` 的 hookMode 挪到 `activate()`。
5. **删代码**：`bin` 的 `hookMode()`（4.6KB）、`MemoryEngine.retainTurns()`、`hooks/` 目录、`--hooks` 安装参数、4 个 hook-mode 测试。
6. **保留 `stripLegacyHooks()`**：老安装会在 `hooks.json` 留下指向本插件的死钩子，每个 chat turn 都会失败。install 和 uninstall 都调用它清理。

## 顺带修的两个 payload bug

| 问题 | 根因 | 后果 |
|---|---|---|
| `tool.didExecute` 的动作回合落到 `"default"` | payload 是 `{tool,args,result,duration,context}`，threadId 在 `context.threadId`，`threadIdOf` 没查 | 生成 `37a8eec1….jsonl` 孤立文件，只含 `Used Bash` |
| `cwdOf` 对 tool 事件拿不到工作区 | 同上 | 可能路由到错误的 bank |

修复：`threadIdOf` 增加 `p.context.threadId` / `p.context.thread_id`；`cwdOf` 增加 `p.context.cwd` / `workspacePath` / `workspace`。

## 验证

```
测试    45/45 全绿（新增「重启不覆盖历史」用例：两个 engine 实例共享 cache dir，
        第二个实例 retain 后文档必须包含第一个实例的全部回合）
hooks   ~/.config/alma/hooks.json 已删除，Alma 日志 "No config file found, using empty config"
目录    plugins/alma-hindsight/ = main.js manifest.json bin/ mcp/ plugin/
实测    transcript 29836 字节持久化，库文档 16406 字符，重启安全
```

---

# 附录 C：设计层面的同类缺陷审查（v0.3.1，2026-11-30）

用户要求「继续审查是否还有同类设计缺陷问题」。这一轮不看单点 bug，专找**同类设计模式**的问题：状态机缺陷、无界增长、语义陷阱、资源泄漏。

## 共 8 类问题，全部修复

### C1 🟠 工具描述丢失全部参数（payload 契约，与 A2 同类）

- **现象**：transcript 里的动作回合永远只有 `Used Bash`，没有命令内容。
- **根因**：Alma 的 `tool.didExecute` payload 是 `{tool, args, result, duration, context}`，参数在 `args` 下；`toolDescriptionOf` 只看 `p.input` / `p.arguments` / `p.toolInput`。
- **修复**：`p.args` 提到第一位。现在 `Bash ls -la`、`Edit src/login.js` 都正确。
- **同类性**：和 A2 完全同源——**假设了 payload 的字段名却没验证**。教训：任何 `p.xxx ?? p.yyy` 的宽容链，都必须先对真实 payload 打一次日志确认。

### C2 🟠 transcript 无上限 → retain 成本 O(n²)

- **根因**：`strategy: "conversation"` 是 **replace** 语义，每次 retain 都重发**整篇** transcript。turn 数不封顶，第 400 轮时每次回复都要 POST 几 MB。
- **修复**：`MAX_TRANSCRIPT_TURNS = 300`，超出时丢弃最旧的并 `rewrite()` 磁盘文件（write-then-rename 防撕裂）。
- **同类性**：**replace 语义 + 无界累积**。凡是「整体替换」的写入，都要问一句「这个整体有上限吗」。

### C3 🟠 单条 turn 无上限 → 一次粘贴污染整条线程

- **根因**：用户贴 10 万字符的文件，原样进 transcript，之后**每轮 retain 都重发这 10 万字符**。
- **修复**：`MAX_TURN_CHARS = 8000`，超出截断并追加 `[…truncated N chars for memory]`（明确标注，不误导模型）。

### C4 🟠 三处内存 Map 无上限（状态泄漏）

| Map | 增长条件 | 上限 |
|---|---|---|
| `MemoryEngine.threads` | 每个聊过的线程 | `MAX_TRACKED_THREADS = 64` |
| `MemoryEngine.stampPromises` | 每个线程一个 stamp | 同上 |
| `threadWorkspaceCache`（模块级） | 每个线程一条路径 | 同上 |
| `engines`（activate 内） | 每个打开过的工作区 | `MAX_TRACKED_ENGINES = 8` |

- **修复**：全部按插入顺序淘汰最旧的（Map 保序）。被淘汰的状态下次访问时从磁盘/API 重建。
- **同类性**：**Alma 永不忘线程，插件却要**。任何以 threadId 为 key 的缓存都必须有界。

### C5 🟠 注入失败永久重试 → 死服务器让每条消息等 15s

- **根因**：`onWillSend` 拿不到 preamble 就「下一条消息再试」，但**没有次数上限**。服务器长期不可用时，每条消息都要先等满 `injectTimeoutMs`。
- **修复**：`MAX_INJECT_ATTEMPTS = 3`，超限后本线程放弃注入；`thread.activated` 时重置（重开线程 = 重新给机会）。

### C6 🟠 retain 失败无退避 → 每条消息打一次失败请求

- **根因**：`retainConversation` 失败后只清 `inFlightRetain`，下一条消息立刻再试。
- **修复**：指数退避 `RETAIN_RETRY_BASE_MS = 5s` 起，翻倍封顶 60s，成功即清零。
- **配套**：`flush()`（退出时）**主动绕过退避**再试一次——退出是最后的持久化机会。

### C7 🟠 pages 失败会永久锁死注入（最隐蔽的一个）

- **根因**：`sessionStart` 里 pages 请求失败时，代码仍然执行 `this.pagesPreamble = buildPagesPreamble([])` —— 得到一个**空但非 null** 的 preamble。而 `onWillSend` 判断的是 `if (!preamble) return text`，非 null 即视为「可以注入」，于是把 `st.injected = true` 永久锁死。**服务器一次抖动 = 该线程再也不注入记忆。**
- **修复**：只有**成功**的 listing 才赋值；失败保持 `null`。同时 `sessionStartPromise` 在「没产出 preamble」时清除缓存（否则后续调用拿到的是同一个已 settled 的 promise），并用 `SESSION_RETRY_BASE_MS = 30s` 节流重试。
- **同类性**：**用「非空」表达「成功」，但给了它一个空的真值**。空字符串/空数组/空对象在 JS 里都是真值，这类 latched 标志必须用显式布尔。

### C8 🟠 配置数值完全不校验

- **验证过**：`injectTimeoutMs: 0` → 请求发出前就 abort；`seedLimit: -5` → git 收到 `-n -5`；`deepenLimit: "abc"` → 原样透传。
- **修复**：统一 `num(value, fallback, {min, max})` 钳制：
  - `injectTimeoutMs` 1s–300s、`reflectTimeoutMs` 1s–600s
  - `injectQueryMaxChars` 1–100k、`seedLimit`/`deepenLimit` 0–10k
  - `reflectBudget` 白名单 `low|mid|high`

### C9 🟡 并发 401 各自刷新凭据

- **根因**：多个请求同时 401，各自读配置、各自判定「变了」、各自重放——一次请求风暴。
- **修复**：`refreshInFlight` 共享单次刷新。

### C10 🟡 工具引擎绑定在安装目录（功能错误，不只是性能）

- **根因**：工具在 `activate()` 时用 `engines.for(process.cwd())` 注册，而注册发生在**启动瞬间**，此时 cwd 是 `D:\Soft\Alma`。用户在项目里问「这个项目的记忆状态」，工具查的是**以应用名命名的库**。
- **修复**：改为 `engineProxy` —— `cfg`/`cwd`/`ensureClient`/`retainStampFor` 全部惰性转发到 `activeCwd()`（最近活跃线程的工作区）。`activeCwd` 由各事件通过 `noteActive()` 更新，且只接受非空路径（防止未解析的线程把好路径覆盖成 `""`）。

### C11 🟡 `cwdOf` 回落到安装目录

- **根因**：解析失败时 `return process.cwd()`。Alma 里那是安装目录，会创建一个以应用名命名的库，把**所有项目**的记忆混进去。
- **修复**：返回 `""`，让 `resolveBank` 走它的 `unknown` 占位。同时 `MemoryEngine` 构造函数从 `cwd || process.cwd()` 改为 `cwd ?? process.cwd()`，保留显式的空值。

### C12 🟡 `drain()` 后不清 `opIds`

- **根因**：drain 完成的 operation id 留在数组里（最多 200 个），后续每次 drain 都重查一遍。
- **修复**：drain 结束时只保留仍未完成的。

### C13 🟡 MCP server 版本号硬编码

- 硬编码 `"0.2.0"`，实际已 0.3.x。改为从 `constants.USER_AGENT` 取，单一来源。

### C14 🟡 `FileTurnStore.cleanup` 的时钟假设

- 粗粒度文件系统（Windows）可能把 mtime 放在 `Date.now()` 之后，使 age 为负。改为 `maxAgeMs <= 0` 时无条件删除。

## 测试

从 45 增至 **56**，新增 11 个用例，全部针对上面这些「同类模式」：

| 用例 | 守住什么 |
|---|---|
| 配置钳制 ×2 | C8 |
| 单条 turn 截断 | C3 |
| transcript 封顶 | C2 |
| 线程状态淘汰 | C4 |
| 死服务器不惩罚每条消息 | C5 |
| retain 退避 | C6 |
| flush 绕过退避 | C6 |
| pages 失败可恢复 | C7 |
| 并发 401 单次刷新 | C9 |
| 工具跟随活跃项目 | C10 |

## 结论

这轮的共同根因只有一个：**「宽容的默认值」被当成了「正确的结果」**。

- payload 字段猜错 → 宽容地返回空字符串（C1）
- pages 请求失败 → 宽容地给个空 preamble（C7）
- cwd 解析失败 → 宽容地回落到 process.cwd()（C11）
- 配置值非法 → 宽容地原样使用（C8）

每一次「宽容」都让故障从**响亮**变成**安静**：插件照常运行，日志一片正常，记忆却悄悄写错地方、悄悄不再注入、悄悄不增长。这类缺陷比崩溃危险得多。

---

# 附录 D：第三轮审查 —— git / CLI / pages 路径（v0.3.2，2026-11-30）

前两轮覆盖了事件层（A）和核心状态机（C）。这轮转向从未审过的三条路径：**git 摄取**、**CLI**、**pages API**。共 12 项。

## D1 🔴 git seed 的「warm」判定把两个阶段混成一个

- **根因**：`if (gitIds.size > 0) return` —— 只要**任何**一个 `source:git` 文档存在，就认为库已预热。
- **实际后果**：seed 分两步——先写 `gitlog:<repo>` 聚合文档，再按 commit 写 `git:<sha>`。第二步在 `SEED_CONCURRENCY = 3` 下并发打 API，**限流是常态**。一旦 gitlog 成功而 deepen 全部失败，下次 cold 检查看到 gitlog 文档就 bail，**commit 级记忆永远缺失**，而且日志里只有一行 warn。
- **修复**：分别判定 `gitlog:` 前缀和 `git:` 前缀，缺哪个补哪个。
- **测试**：`engine: a partial git seed is completed on the next attempt`。

## D2 🔴 `ensureClient()` 并发时创建多个 client

- **根因**：守卫是 `if (this.client && this.bankId)`，但 `resolveBank` 要 **await git 探测**。三个事件同时触发（session start / 首条 willSend / 工具调用）时，三个调用都看到 `client === null`，各自跑完 `resolveBank` 并 new 一个 `HindsightClient`。
- **后果**：每个 client 有自己的 `opIds` 数组和 `refreshInFlight`，`flush()` 只 drain 最后一个——其余 client 排队的 operation 永远没人等。
- **修复**：加 `clientPromise` 在途共享，失败时清除以便重试。
- **测试**：`engine: concurrent ensureClient builds exactly one client`。

## D3 🟠 commit diff 无上限

- 一个 vendor 目录更新或 lockfile 变更可以产生几 MB 的 diff，原样进 retain。
- **修复**：`MAX_DIFF_CHARS = 20_000`，超出截断并标注。

## D4 🟠 gitlog 聚合文档无上限

- 300 条 commit 消息拼成一个文档。虽然单条不长，但多行 body 累积起来可能很大。
- **修复**：`MAX_GITLOG_CHARS = 60_000`，超出时**保留最新的**（reverse 序的尾部），并注明省略了多少条。

## D5 🟠 CLI 参数解析：`--content --title x` 得到 `true`

- 原逻辑 `args[name] = next.startsWith("--") ? true : next`，值被吞掉后以布尔 `true` 送进 API body。
- **修复**：`cmdRetain` 显式校验 `typeof content === "string"`，非字符串直接报 usage。

## D6 🟠 `retain --file` 无大小限制

- 传一个二进制文件或巨大日志会整个 POST 出去。
- **修复**：`MAX_CLI_DOCUMENT_CHARS = 1_000_000`，超出直接拒绝并说明如何调整。

## D7 🟠 `seed --limit` 无上限

- `--limit 999999` 会让 `git log` 遍历整个历史才开始第一次 POST。
- **修复**：上限 10_000；`--deepen` 上限 1_000。

## D8 🟠 `searchPages` 的 `limit` 无上限 + `r.json()` 无保护

- `limit` 直接拼进 query string；`r.json()` 遇到 HTML 错误页会抛 `SyntaxError`，看起来像插件 bug 而不是「pages 不可用」。
- **修复**：limit 钳制到 1–50；JSON 解析失败时记 warn 并返回空数组。

## D9 🟠 `tree()` 在非 JSON 响应上错误地 latch `pagesSupported = true`

- 200 + HTML 错误页会被当作「pages API 可用，只是没有页面」。
- **后果**：`sessionStart` 认为 pages 列表为空，`pagesPreamble` 变成空 preamble——正是 C7 那个永久锁死注入的另一个入口。
- **修复**：先成功解析 JSON 才置 `pagesSupported = true`。

## D10 🟡 diagnose 工具引用已删除的环境变量

- 返回 `hooks_disabled: Boolean(process.env.HINDSIGHT_DISABLE_HOOKS)`，而文件钩子路径在 0.3.0 已删除。
- **修复**：改为 `plugin_disabled: cfg.disabled`。

## D11 🟡 `configureBankSettings` 每次 sessionStart 都 POST `/import`

- 幂等但每次切线程都多一次请求。记入待优化，不影响正确性。

## D12 🟡 库列表里出现空壳库

- 清理时发现 `coding-agent::unknown` 和 `coding-agent::Alma` 两个 0 文档的库——正是 C11 修复前后的痕迹（修复前回落安装目录 → `Alma`；修复后回落空串 → `unknown`）。
- 已删除。保留 `coding-agent::root`（内含远程 Pi 的真实记忆）。

## 测试

56 → **58**。新增：
- `engine: a partial git seed is completed on the next attempt`（D1）
- `engine: concurrent ensureClient builds exactly one client`（D2）

## 三轮回看

| 轮次 | 视角 | 发现 | 版本 |
|---|---|---|---|
| A | Alma 真实加载 | 6 个「插件根本没工作」 | 0.2.1 |
| C | 设计模式 | 14 个「能工作但会悄悄失效」 | 0.3.1 |
| D | 未审路径（git/CLI/pages） | 12 个「边界未设防」 | 0.3.2 |

三轮下来最稳定的规律：**凡是有「先判断、再跳过」的地方，判断条件都太宽**。

- 「有任何 git 文档 → 跳过」（D1）
- 「有任何 preamble → 跳过注入」（C7）
- 「client 存在 → 跳过创建」（D2）
- 「pages 返回 200 → 认为可用」（D9）

宽进宽出在 UI 上是友好，在持久化层是灾难——它把「没做成」伪装成「做过了」。

---

# 附录 E：第四轮审查 —— MCP 协议与写路径（v0.3.3，2026-11-30）

前三轮覆盖事件层、核心状态机、git/CLI/pages 读路径。这轮是最后两块空白：**MCP 协议健壮性**和 **pages 写路径**。共 8 项。

## E1 🟠 `captureInitiative` 把「没建成页面」报告成 `action: "created"`

- **根因**：pages POST 失败时走 `id ||= "initiative-${slug}"` 合成一个假 id，然后无条件 `return { page_id: id, action: "created" }`。
- **后果**：调用方（模型）以为页面存在，之后可能用这个 id 去 `getPage`，永远 404。这是 C 轮那条「把没做成伪装成做过了」的第三次复现。
- **修复**：加 `pageCreated` 标记，只在真实 pages POST 返回 id 时为真。pages 不可用时返回 `action: "marker_only"` 并附说明——marker 确实写进去了，页面确实没有。

## E2 🟠 `captureInitiative` 的 `r.json()` 无保护

- 同 D8/D9 的模式：200 + HTML 会抛 SyntaxError。改为 `.catch(() => null)` 后按「未创建」处理。

## E3 🟠 `ingest_document` 接受空内容与超大内容

- schema 声明 `required: ["title","content"]`，但模型可以传 `""`。
- **修复**：显式校验 `typeof === "string"` 且非空；`MAX_DOCUMENT_CHARS = 200_000` 上限；title 做 trim。

## E4 🟠 MCP 响应无大小上限

- `getPage` 返回整页正文，一个 `tools/call` 可能吐出几百 KB 的单个 JSON-RPC 帧。
- **修复**：`MAX_RESPONSE_CHARS = 400_000`。超限时不截断 JSON（会产生无法解析的字符串），而是返回一个**合法**的 JSON 信封：`{truncated, original_chars, note, head}`。

## E5 🟠 MCP `stdout` 写入失败会杀死整个 server

- 客户端关掉管道后 `process.stdout.write` 抛 EPIPE，未捕获 → 进程退出。
- **修复**：`send()` 内 try/catch，只记日志。

## E6 🟠 MCP 不校验 JSON-RPC 帧结构

- `[1,2,3]`（合法 JSON，不是对象）、`id: {"bad":1}`、`method: ""` 全都会被当作正常请求处理。
- **修复**：
  - 非对象 → 忽略
  - id 非 string/number/null → `-32600`
  - method 非非空字符串 → `-32600`

## E7 🟠 `msg.id` 在 catch 里裸读会抛 TypeError

- `rl.on("line")` 的 catch 里写 `if (msg.id !== undefined)`，而 `msg` 可能是 `null`、数组或数字。
- **修复**：先判 `msg && typeof msg === "object"`。

## E8 🟡 `ensureFolder` 返回值可能 undefined 却被当 folder id 用

- pages 不可用时返回 `undefined`，`parent_id: undefined` 会进 POST body。
- 未改：服务端把 undefined 当「无父级」，行为可接受，且已有 E1 的 marker 兜底。记入观察。

## 测试

58 → **60**。新增：
- `tools: ingest_document rejects empty and oversized input`（E3）
- `client: captureInitiative reports marker_only when pages are unavailable`（E1，同时验证 pages 可用时仍返回 `created`）
- MCP 测试扩展：三种畸形帧后服务器仍能响应 `ping`（E5/E6/E7）

## 四轮总览

| 轮次 | 视角 | 发现 | 版本 |
|---|---|---|---|
| A | Alma 真实加载 | 6 个「插件根本没工作」 | 0.2.1 |
| C | 设计模式 | 14 个「能工作但会悄悄失效」 | 0.3.1 |
| D | 未审路径（git/CLI/pages 读） | 12 个「边界未设防」 | 0.3.2 |
| E | MCP 协议 + pages 写 | 8 个「对外承诺与实际不符」 | 0.3.3 |

## 四个反模式（四轮沉淀）

1. **宽容的默认值被当成正确结果**（C 轮）——猜错的字段返回空串，失败返回空对象。
2. **「先判断、再跳过」的条件太宽**（D 轮）——「有任何 X → 跳过」，而 X 有多个阶段。
3. **把没做成伪装成做过了**（C7 / D9 / E1）——空 preamble、latch pagesSupported、假 page_id + `action: "created"`。
4. **对外的契约比实现宽松**（E 轮）——schema 说必填就以为不会空，JSON-RPC 说合法 JSON 就以为结构对。

共同点：**故障全都发生在「我以为这里不会出错」的边界上，而且全都安静**。
