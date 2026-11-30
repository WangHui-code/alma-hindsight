# alma-hindsight vs 官方 @vectorize-io/hindsight-coding-agents

对比基准：
- **官方**：`@vectorize-io/hindsight-coding-agents` **v0.9.0**，`dist/index.js` 1.2 MB 单文件，58 个 dist 入口（每个 harness 一套 hook）
- **本插件**：`alma-hindsight` **v0.3.3**，`main.js` ~95 KB，3 个入口（plugin / mcp / bin）

官方仓库：https://github.com/vectorize-io/hindsight（`hindsight-integrations/coding-agents`）

---

## 1. 一句话结论

官方是**通用 harness 适配层**（支持 opencode / claude-code / codex / cursor / copilot / antigravity / cline / codebuddy / prime 等 10+ 个宿主），因此 1.2 MB 里绝大部分是**各宿主的事件契约适配代码**。

本插件只服务 Alma 一个宿主，所以能用 95 KB 做到工具面完全对齐（8/8 官方工具 + 多 1 个），并把精力放在 Alma 特有的坑上（payload 契约、workspace 解析、tools.register 签名）。

**核心能力差距集中在三块**：后台增量引擎、codebase survey、pages 自动维护。

---

## 2. 工具面：完全对齐（略优）

| 工具 | 官方 | 本插件 |
|---|---|---|
| `hindsight_sync_status` | ✅ | ✅ |
| `hindsight_diagnose` | ✅ | ✅ |
| `hindsight_search_pages` | ✅ | ✅ |
| `hindsight_list_pages` | ✅ | ✅ |
| `hindsight_read_page` | ✅ | ✅ |
| `hindsight_reflect` | ✅ | ✅ |
| `hindsight_capture_initiative` | ✅ | ✅ |
| `hindsight_ingest_document` | ✅ | ✅ |
| `hindsight_recall` | ❌ | ✅ **多一个** |

官方没有裸 recall 工具（它把 recall 藏在 `autoInject` 模式里）。我们保留了 `hindsight_recall`，因为 Alma 的 agent 需要能主动查原始观测。

---

## 3. 配置面：官方 44 项 vs 我们 22 项

### 3.1 两边都有（语义一致）

`apiUrl` · `apiToken` · `bankId` · `bankIdTemplate` · `dynamicBankId` · `mapPathToBank` · `retainTags` · `recallTags` · `recallTagsMatch` · `retainMetadata` · `retainContext` · `recallOptions` · `autoSeed` · `seedLimit` · `manageBankConfig` · `injectTimeoutMs` · `injectQueryMaxChars` · `reflectTimeoutMs` · `reflectBudget` · `disabled`

### 3.2 官方有、我们没有

| 配置 | 作用 | 我们缺的原因 |
|---|---|---|
| `autoInject` | **4 种注入模式**：`reflect` / `pages` / `recall` / `none` | 我们固定为「pages 前言 + recall 观测」的混合，没有模式选择 |
| `codebaseSurvey` | 首次开仓时用**外部 AI agent** 做只读结构扫描并灌入记忆 | Alma 里无法递归调用自己；且需外部 CLI |
| `surveyModel` / `surveyBudgetUsd` / `surveyRefreshCommits` | survey 的模型、预算、刷新阈值 | 同上 |
| `daemon*`（3 项） | 常驻后台引擎，增量补 commit / 会话 / 页面 | 未实现（见 §4.2） |
| `maxParallelRetains` | 并发 retain 上限（默认 10） | 我们只有 deepen 用了并发 3 |
| `optInOnly` / `optInPaths` | 只在白名单路径下工作 | 未实现 |
| `resolveWorktrees` | worktree 是否归到主仓库 | 我们硬编码「总是归主仓库」 |
| `retainSessions` | 是否写回会话 | 我们总是写回 |
| `pageRefreshEveryTurns` | 每 N 轮刷新 pages | 未实现 |
| `pageTriggerType` / `pageTriggerCron` | page 刷新触发方式 | 只支持 cron |
| `pages` / `customPages` | 页面模板 | 硬编码 5 类 |
| `pageScope` | page 的作用域描述 | 未实现 |
| `pageSearchLimit` | search 返回条数 | 硬编码 8 |
| `writeTools` | 是否暴露写工具 | 未实现（总是全部暴露） |
| `keepToolInputs` | 哪些工具参数要保留进转写 | 我们统一截断到 8000 字符 |
| `sessionContext` | 会话上下文模板 | 未实现 |
| `toolGuideExtra` / `toolGuideMoments` | 注入文案定制 | 硬编码 |
| `apiHeaders` | 自定义请求头 | 未实现 |
| `harness` | 宿主标识 | 硬编码 `"alma"` |
| `gitIngest` | `message` / `full` / `none` | 我们分 `seedLimit` + `deepenLimit` 两段控制 |
| `retainExtractionMode` | 抽取模式 | 硬编码 `"concise"` |
| `skipOriginators` | 跳过某些来源 | 未实现 |
| `embed*`（2 项） | 嵌入式运行时 | 不适用（Alma 用系统 Node） |

### 3.3 我们有、官方没有

| 配置 | 作用 |
|---|---|
| `deepenLimit` | 单独控制「按 commit 抓 diff」的数量（官方用 `gitIngest: "full"` + `surveyRefreshCommits`） |
| `injectQueryMaxChars` 的独立钳制 | 官方共用，我们单独限 1–100k |

---

## 4. 能力差距（三块硬缺口）

### 4.1 🔴 Codebase Survey —— 完全缺失

**官方做法**：首次打开仓库时，起一个受限的**外部 agent**（默认 `claude` + `haiku` 模型，预算 $2）执行只读扫描：

```js
SURVEY_AGENT_CONFIG = {
  description: "One-time read-only structural survey that seeds this repository's Hindsight memory.",
  permission: { "*": "deny", read: "allow", grep: "allow", glob: "allow",
                hindsight_ingest_document: "allow" }
}
```

它读代码结构 → 调用 `hindsight_ingest_document` 把「这个仓库是干什么的、模块划分、关键约定」写成记忆。

**我们缺什么**：全新仓库的库里只有 commit message，**没有任何关于代码结构的记忆**。第一次问「这个项目怎么组织」只能靠翻代码。

**为什么没做**：Alma 里调用外部 agent 会递归（Alma 自己就是 agent），且需要用户装 claude/codex CLI。

**可行的替代**：用 Alma 自己的子 agent 跑一次受限扫描，或者做一个 `hindsight_seed_survey` 工具让用户手动触发一次。

### 4.2 🟠 后台增量引擎（daemon）—— 缺失

**官方做法**：常驻后台，按 `daemonIdleTimeout` 空闲后启动，增量做三件事：
1. 补新 commit（`surveyRefreshCommits` 阈值）
2. 补新会话
3. 刷新 5 个页面（`pageRefreshEveryTurns`）

**我们的做法**：只在 `sessionStart` 检查一次「冷库 → seed」，之后不再增量。新 commit 要等下次开新线程才可能被扫到（而且 `hasGitlog` 为真就直接跳过）。

**实际影响**：一个活跃仓库，今天的 commit 可能永远不进记忆，除非手动跑 `alma-hindsight seed`。

**这是最值得补的一块**——不需要 daemon，可以在 `sessionStart` 里加一个「距上次 seed 超过 N 小时 / 落后 M 个 commit 就增量」的判断。

### 4.3 🟠 Pages 自动维护 —— 缺失

**官方**：pages 有 `trigger`（cron 或每 N 轮），服务端按 trigger 自动重算页面内容。客户端只需要保证 trigger 配对了。

**我们**：`pageTriggerFor` 只在 `captureInitiative` 创建页面时设一次 trigger，之后不管。而且我们自己**不创建**那 5 个默认页面（官方会建）。

**实际影响**：`hindsight_list_pages` 在多数项目里返回空——因为我们从不建页。

### 4.4 🟡 其他小差距

| 差距 | 影响 |
|---|---|
| `autoInject` 无模式选择 | 官方可以选 `reflect`（深度合成，质量更高但慢）；我们固定 recall（快但浅） |
| `optInOnly` | 官方可以只在指定目录工作；我们全盘生效 |
| `writeTools: false` | 官方可只读模式；我们总是暴露写工具 |
| `keepToolInputs` | 官方可按工具保留完整参数；我们统一截断 |
| `resolveWorktrees` | 官方可配置；我们硬编码归主仓库 |

---

## 5. 架构差异

| 维度 | 官方 | 本插件 |
|---|---|---|
| 宿主数 | 10+ | 1（Alma） |
| 入口数 | 58 个 dist 文件 | 3（plugin/mcp/bin） |
| 事件机制 | 各宿主 hook 契约 + 转换层 | Alma `context.events` |
| 会话转写 | 宿主原生 transcript 文件 | 自己维护 FileTurnStore（JSONL） |
| 注入方式 | hook stdout / `updatedInput` | `state.content` / `state.parts`（Alma 特有） |
| 工具注册 | MCP server | `context.tools.register` + 自带 MCP server |
| 失败恢复 | daemon 下次 tick 补 | 每次 sessionStart 检查 + 退避重试 |
| 代码量 | 1.2 MB | 95 KB |

**值得注意**：官方那 58 个 dist 文件里，大部分是 `*-hook.js` / `*-sessionstart-hook.js` / `*-stop-hook.js`——每个宿主三件套。去掉这些，核心逻辑大概在 300–400 KB。

---

## 6. 本插件做得比官方好的地方

1. **`hindsight_recall` 工具**：官方没有裸 recall，只能通过 `autoInject` 间接用。
2. **Alma 契约适配**：官方完全没有 Alma 支持（Alma 不在它的 harness 列表里）。
3. **transcript 持久化**：我们的 `FileTurnStore` 在 Alma 重启后能恢复；官方的 turn store 依赖宿主原生 transcript 文件。
4. **失败退避**：官方靠 daemon 下次 tick；我们有显式指数退避 + flush 绕过。
5. **无界增长防护**：`MAX_TRANSCRIPT_TURNS` / `MAX_TURN_CHARS` / `MAX_DIFF_CHARS` / `MAX_GITLOG_CHARS` / `MAX_DOCUMENT_CHARS` 五道闸门。官方没有看到对应限制（它靠 daemon 分片）。

---

## 7. 优先级建议

| 优先级 | 项 | 理由 | 工作量 |
|---|---|---|---|
| ~~P0~~ ✅ | ~~增量 git 摄取~~ | **v0.3.4 已修**：用 `gitlog-head:<sha>` 标签比对当前 HEAD，stale 则重 seed | 已完成 |
| **P1** | 默认页面创建 | `list_pages` 返回空让工具看起来像坏的 | 小（seed 时建 5 个页） |
| **P1** | `autoInject` 模式 | 让用户能选 `reflect` 换取更高质量注入 | 中 |
| **P2** | codebase survey | 全新仓库的记忆质量提升明显，但需要 agent 调用方案 | 大（需设计） |
| **P3** | `optInOnly` / `writeTools` / `keepToolInputs` | 配置灵活性，非必需 | 小 |
| **P3** | daemon 常驻 | 我们的 sessionStart 检查已覆盖 80% 场景 | 大 |

---

## 8. 结论

**工具面和配置核心面对齐度很高**，缺的是「后台自动维护」这一层。

官方的设计哲学是「**agent 什么都不用做，记忆自己长**」——daemon 持续补 commit、刷新页面、survey 代码结构。我们的哲学是「**agent 触发时才干活**」——更省资源，但记忆会随时间变陈旧。

对 Alma 的实际使用场景（用户主动对话），我们的模式其实够用；但**增量 git 摄取**必须补，否则「这个项目最近改了什么」永远答不出来。

---

# 附录：v0.3.4 —— P0 增量摄取已修复

对比过程中发现的功能性缺陷（新 commit 永不进记忆）已修：

- 新增 `HindsightClient.listDocuments()` —— 带 tags 的文档列表（原 `listDocumentIds` 只返 id）
- 新增 `MemoryEngine.refreshGitlogIfStale()` —— 读 gitlog 文档上的 `gitlog-head:<sha>` 标签，与仓库当前 HEAD 比对；不一致则重 seed
- 判据用的是**我们早就写入但从没读过**的那个标签（`GITLOG_HEAD_TAG`）—— 一处「写了不用」的死代码，正好就是缺失的增量判据

测试：新增 `engine: a warm bank is re-seeded when the repo has moved past its HEAD`（61/61）。

剩余差距（P1 及以下）见 §7。
