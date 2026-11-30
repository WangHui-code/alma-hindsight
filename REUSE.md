# 可复用性分析：官方插件哪些能直接用

实测结论：**官方包零依赖、可 import、CLI 可执行、MCP server 可用我们的配置跑，且 `HINDSIGHT_MCP_HARNESS=alma` 直接被接受（没有白名单校验）。**

---

## 1. 结论速查

| 官方资产 | 能否直接复用 | 怎么用 | 能替掉我们什么 |
|---|---|---|---|
| `dist/mcp-server.js` | ✅ **能** | `HINDSIGHT_MCP_HARNESS=alma node mcp-server.js` | **整个 `mcp/` + 9 个工具实现（约 400 行）** |
| `dist/status.js` | ✅ **能** | `node status.js --repo <p> --api-url U --api-token T` | `hindsight_sync_status` 的 CLI 版 |
| `dist/deepen.js` | ✅ **能** | `--git-ingest message\|full\|none` | `seedGitLog` + `deepenRecentCommits`（约 200 行） |
| `dist/hindsight-seed.js` | ✅ **能** | `seed --repo <dir>` | 同上（更简版） |
| `dist/daemon-start.js` | ⚠️ 需评估 | 常驻后台 | 我们的 `refreshGitlogIfStale` |
| `dist/survey-supervisor.js` | ⚠️ 需评估 | 4 KB，调度外部 agent | **Codebase survey 缺口** |
| `dist/index.js` 导出的插件对象 | ❌ 不能 | 只接受 opencode 的 `input` 形状 | — |
| 内部 `HindsightClient` / `RuntimeCore` | ❌ 不能 | **未导出**，bundle 内部符号 | — |
| 52 个 `*-hook.js` | ❌ 用不上 | 各宿主的事件契约 | — |

---

## 2. 最重要的三个

### 2.1 `dist/mcp-server.js` —— 直接替掉我们的 MCP 层

**实测**：

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"alma","version":"1"}}}' \
  | HINDSIGHT_MCP_HARNESS=alma node dist/mcp-server.js
# → initialize OK
```

`tools/call hindsight_diagnose` 返回：

```json
{"harness":"alma","bank":"coding-agent::<repo>","workspace":"<repo>","config":"~/.hindsight/coding-agent.json"}
```

**harness 标成 `alma`** —— 和我们的 `HARNESS = "alma"` 完全一致，所以 `harness:alma` 标签自动正确。读的也是同一份 `~/.hindsight/coding-agent.json`。

**能替掉**：
- `mcp/hindsight-mcp.js`（128 行）
- `toolSpecs()` 里的 9 个工具定义（约 380 行）
- 我们手写的 JSON-RPC 帧校验、响应大小限制、EPIPE 保护 —— 官方版是完整的 MCP SDK 实现（1.35 MB）

**代价**：多 1.35 MB 依赖。但它带 schema 校验、`execution.taskSupport`、完整的 annotations，比我们的手写版健壮。

**注意**：官方 MCP 没有 `hindsight_recall`（8 个工具 vs 我们 9 个）。如果要用裸 recall，得保留我们自己的。

### 2.2 `dist/deepen.js` —— 一次跑完四件事（最超值）

**实测输出**：

```
[bank] applied to coding-agent::connect-github: retain_strategies
[bank] pages seeded on coding-agent::connect-github: 5 created, 0 re-synced, 0 unchanged
[chat] no sessions; skipping
[gitlog] no commits found — skipping
[deepen] waiting for 5 server-side op(s) to settle …
```

它一条命令做了 **四件事**：

| 做的事 | 我们自己的实现 |
|---|---|
| bank 配置（`retain_strategies`） | `configureBankSettings()` |
| **建 5 个默认页面** | ❌ **完全没有**（P1 缺口） |
| 会话摄取 | ❌ 没有（我们只 retain 当前会话） |
| git 摄取 + deepen | `seedGitLog` + `deepenRecentCommits` |

**实测验证**：跑完后 pages 树里真的有 5 个页：

```
📄 Component map
📄 Conventions and patterns
📄 Core concepts
📄 Initiatives and enhancements
📄 Key decisions and rationale
```

这正是 COMPARISON.md 里列为 **P1 的「默认页面创建」** —— 不用自己实现，跑一次官方 CLI 就有了。

**⚠️ 一个限制**：`deepen.js` 有 **harness 白名单**（22 个名字，没有 `alma`）：

```
deepen failed: unknown harness 'alma'.
available: opencode, opencode2, kilo, cline-cli, dsh, pi, prime-agent, claude-code,
           cursor-cli, codex, dcode, antigravity-cli, devin-cli, copilot-cli,
           grok-build, qwen-code, factory-droid, zcode, traecode, kimi-code,
           workbuddy, codebuddy
```

所以只能用 `--harness dcode` 之类的假名，代价是它 retain 的文档会打上 **`harness:dcode`** 而不是 `harness:alma` —— 会污染按 harness 过滤的逻辑。

**对比**：`mcp-server.js` 的 `resolveHarness` **没有白名单**（只检查变量是否存在），所以 `HINDSIGHT_MCP_HARNESS=alma` 直接用。

### 2.2b `dist/deepen.js` —— 直接替掉 git 摄取

**实测**：

```bash
node dist/deepen.js --repo <path> --api-url https://api.woniu.eu.org --api-token $KEY \
  --git-ingest full --gitlog-limit 300
```

支持 `--harness <name>`（22 个 harness 名，含自定义），`--config <path>`，`--git-ingest message|full|none`。

**能替掉**：
- `seedGitLog()`（约 60 行）
- `deepenRecentCommits()` / `deepenCommit()`（约 80 行）
- `parseGitLogRecords()` / `GITLOG_FORMAT` 常量
- 我们的 `MAX_DIFF_CHARS` / `MAX_GITLOG_CHARS` 截断逻辑（官方有自己的处理）

**好处**：官方版处理了我们踩过的所有坑（Windows `--show-toplevel`、worktree 归主仓库、限流重试）。而且是他们持续维护的。

### 2.3 `dist/status.js` —— 直接替掉 sync_status

**实测**：

```bash
node dist/status.js --repo "C:/.../connect-github" --api-url https://api.woniu.eu.org --api-token $KEY
# {"bank":"coding-agent::connect-github","gitlogPresent":false,"gitDiffDocs":0,
#  "chatDocs":1,"pagesCount":0,"surveyBaseline":null,"surveyDocs":0,
#  "surveyCommitsBehind":null,"activeOps":0,"synced":false}
```

比我们的 `hindsight_sync_status` 多返回：`surveyBaseline` / `surveyDocs` / `surveyCommitsBehind`（survey 状态）。

---

## 3. 不能复用的（重要）

### 3.1 内部 `HindsightClient` / `RuntimeCore` 未导出

```js
const m = await import('./dist/index.js');
Object.keys(m);  // ['HindsightCodingAgentsPlugin', 'default']
```

bundle 里有 `HindsightClient`、`RuntimeCore`、`BankResolutionError` 等类，但**全都没 export**。所以不能 `import { HindsightClient } from '@vectorize-io/...'`。

### 3.2 导出的插件对象是 opencode 形状

```js
HindsightCodingAgentsPlugin = async (input) => {
  const projectDir = resolveProjectDirectory(input);   // ← opencode 的 input
  const { cfg, bankId, client } = resolveHostMemory(harness, dir);
  const core = new RuntimeCore(client, bankId, cfg, harness, dir);
  ...
}
```

它的 `input` 是 opencode 的 project 对象，返回的是 opencode 的 hook 表。Alma 的事件形状完全不同，套不上。

### 3.3 52 个 `*-hook.js` 全是宿主适配

`claude-hook.js`（200 KB）、`cursor-sessionstart-hook.js`（236 KB）……每个宿主三个。这些文件各自 bundle 了一份完整核心（所以每个都 200 KB+）。Alma 不在列表里，用不上。

---

## 4. 建议的复用方案

### 方案 A：只换 MCP + git（推荐）

**改动**：
1. 删除 `mcp/hindsight-mcp.js`，manifest 的 MCP 配置改指向官方 `dist/mcp-server.js`，env 加 `HINDSIGHT_MCP_HARNESS=alma`
2. `seedGitLog` / `deepenRecentCommits` 改为 spawn `dist/deepen.js`
3. 保留 `main.js` 的事件层（`willSend` 注入、`didReceive` retain）——**这层官方没有，必须自己写**

**收益**：删掉约 500 行自维护代码，换来官方持续维护的 MCP + git 实现。
**代价**：`hindsight_recall` 工具会丢（官方没有）——除非我们自己补一个 MCP tool 注册。

### 方案 B：全部保留现状，只借鉴

**理由**：我们的实现已经过 4 轮审查、61 个测试，且解决了 Alma 特有的 6 个致命问题。引入 1.35 MB 外部依赖换来的是「不用自己维护」，但也失去了「完全可控」。

### 方案 C：混合（最稳）

- **MCP 层**：用官方的（`dist/mcp-server.js`），因为 MCP 协议细节多、我们自己写容易漏（已经补了 E4–E7 四个协议 bug）
- **git 摄取**：用官方的（`dist/deepen.js`），因为我们重写的那套本质是抄它
- **事件层**：保留自己的（官方没有 Alma 支持）
- **`hindsight_recall`**：自己补一个轻量 MCP 转发，或者干脆去掉（`autoInject` 的 recall 已覆盖大部分场景）

---

## 5. 一个关键判断

**我们重写的部分，有多少是「必须自己写」的？**

| 模块 | 是否必须自写 | 理由 |
|---|---|---|
| 事件层（willSend/didReceive/tool） | ✅ **必须** | Alma 特有契约，官方没有 |
| bank 路由 | ❌ 官方有 | 但已集成在 bundle 内部，无法单独 import |
| MCP server | ❌ 官方有 | 可直接 spawn |
| git 摄取 | ❌ 官方有 | 可直接 spawn |
| pages 工具 | ❌ 官方有 | 已包含在 MCP server 里 |
| recall/reflect | ❌ 官方有 | 同上（但无裸 recall） |
| 注入文案 | ⚠️ 部分 | 官方有完整版，可抄文案 |

**结论**：除了事件层，其余几乎都能复用或抄文案。我们之前「重新造轮子」的部分主要在 MCP 和 git —— 这两块正好是官方最强的。

---

## 6. 下一步

如果决定复用，最小改动路径：

```js
// plugin/main.js 里替换 git 摄取
async function runOfficialDeepen(repo, cfg) {
  const { spawn } = await import("node:child_process");
  const bin = join(homedir(), ".hindsight", "coding-agents", "dist", "deepen.js");
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [
      bin, "--repo", repo,
      "--api-url", cfg.apiUrl,
      "--api-token", cfg.apiToken,
      "--harness", "alma",
      "--git-ingest", "full",
      "--gitlog-limit", String(cfg.seedLimit),
    ], { stdio: "ignore" });
    p.on("exit", (c) => c === 0 ? resolve() : reject(new Error(`deepen exit ${c}`)));
    p.on("error", reject);
  });
}
```

但这需要**用户机器上装了官方包**。如果没装，得 fallback 回我们自己的实现 —— 那还不如不换。

**所以关键问题是：官方包是不是一定会装？**

如果 Alma 和 Pi 共用这套记忆，用户装了 Pi 插件就自然有官方包 —— 那就可以复用。如果 Alma 要独立工作，就得自带实现。

我倾向 **方案 C 的变体**：
- **检测到官方包 → spawn 它**
- **没检测到 → 用我们自己的**
- MCP 层保持自己的（因为要支持 `hindsight_recall`）

这样既不重造轮子，也不会因为依赖缺失而瘫痪。

---

## 7. 实测发现汇总（2026-11-30 18:30）

### 直接可用 ✅

| 命令 | 实测结果 |
|---|---|
| `HINDSIGHT_MCP_HARNESS=alma node dist/mcp-server.js` | ✅ initialize + tools/list + tools/call 全通，harness 正确标为 `alma` |
| `node dist/status.js --repo P --api-url U --api-token T` | ✅ 返回完整 JSON（含 survey 状态字段） |
| `node dist/deepen.js --repo P --harness dcode ...` | ✅ 跑通，但 harness 只能是白名单内的名字 |

### `deepen.js` 一次做四件事（最大收获）

实测一条命令完成：

1. `[bank] applied ... retain_strategies` —— bank 配置
2. `[bank] pages seeded ... 5 created` —— **建 5 个默认页面**
3. `[chat] no sessions; skipping` —— 会话摄取
4. `[gitlog] ... [deepen]` —— git 摄取 + 深化

跑完后 pages 树里确实有 5 个页，带完整的 `source_query`：

```
kp-0eb25a15… Component map              — From this project's commit history…
kp-b9626f4e… Conventions and patterns   — What conventions, idioms…
kp-cbb14607… Core concepts              — What are the core concepts…
kp-1 881c6c… Initiatives and enhancements
kp-43d60a7d… Key decisions and rationale
```

**这就是 COMPARISON.md 里 P1「默认页面创建」缺口的现成解。**

### 关键限制：两个 CLI 的 harness 校验不一致

| 入口 | 校验方式 | 能否用 `alma` |
|---|---|---|
| `mcp-server.js` | 只检查变量是否存在 | ✅ **可以** |
| `deepen.js` | **22 个名字的白名单** | ❌ 只能用 `dcode` 等假名 |

用假名的代价：它 retain 的文档带 `harness:dcode` 而不是 `harness:alma`。如果按 harness 过滤，这些文档会被当成 Pi 的。

### 零风险验证

我用 `--harness dcode` 在 `coding-agent::connect-github` 上跑了一次：

- **没有污染**：没有 commit 时 `[gitlog] no commits found — skipping`，库里文档数仍是 2
- **留下收益**：5 个默认页面保留下来了（这是我们本来就缺的）
- 唯一的痕迹：pages 的 `source_query` 是官方模板，不影响使用

---

## 8. 最终建议（修订）

考虑到 `deepen.js` 的 harness 白名单问题，建议：

| 项 | 建议 | 理由 |
|---|---|---|
| **MCP 层** | 用官方的 | harness 无白名单，直接 `=alma`；省 500 行 |
| **页面创建** | 用官方的（一次性） | 跑一次 `deepen.js` 就有 5 页，不用自己写 |
| **git 摄取** | 保留自己的 | 官方版 harness 标签会错；我们已有增量判据 |
| **事件层** | 保留自己的 | 官方没有 Alma 支持 |
| **`hindsight_recall`** | 保留自己的 | 官方没有 |

**最省事的做法**：在 `activate()` 里检测官方包是否存在，存在就在冷库时 spawn 一次 `deepen.js --harness dcode`（只为建页面），git 摄取仍走自己的实现。

---

# 附录：v0.3.5 —— 落地了什么、没落地什么（18:50）

用户同意「复用而不是造轮子」。实际落地时做了取舍。

## ✅ 已落地：默认页面创建（P1 缺口）

**没有 spawn 官方 CLI**，而是把 `PAGE_TAXONOMY` 的 5 条定义**抄进 `main.js`**。

理由：`deepen.js` 的 harness 白名单强制用 `dcode`，会让它写的文档带 `harness:dcode` —— 按 harness 过滤时会被误判成 Pi 的记忆。为了建 5 个页而污染标签，不值。

实现（`MemoryEngine.seedDefaultPages`）：
- 先 `client.tree()` 读现有页面，按名字去重（大小写不敏感）
- 只建缺失的，每个带 `source_query` + `tags` + `trigger`
- 在 `sessionStart` 里、`listPages` **之前**调用 —— 这样新库的 preamble 第一轮就能列出页面
- 失败只记 warn，不影响 recall

**验证**：
- 单元测试 3 个（建 5 页 / 幂等不重复 / pages 挂了不致命）
- 真实库：`connect-github` 跑完仍是 5 个页，**没有重复建**

## ❌ 没落地：换 MCP 层

调研后放弃。三个理由：

1. **Alma 内部不用 MCP**。我们的 9 个工具是通过 `context.tools.register` 进程内注册的，`mcp/hindsight-mcp.js` 只对**第三方 MCP 客户端**有意义。换它对 Alma 自身的记忆功能零影响。
2. **会丢 `hindsight_recall`**。实测官方 MCP 只有 8 个工具，没有裸 recall。而 Alma 的 agent 需要主动查原始观测。
3. **收益不对等**。省 128 行代码，换来 1.35 MB 外部依赖 + 丢失一个工具。

**结论**：`mcp/` 保留现状。如果将来有第三方客户端要用，再单独指向官方 `dist/mcp-server.js`（`HINDSIGHT_MCP_HARNESS=alma` 直接可用，已验证）。

## ❌ 没落地：git 摄取换官方

同 harness 白名单问题。保留我们自己的实现（已有增量判据 `refreshGitlogIfStale`）。

## 结论

| 项 | 决定 | 实际动作 |
|---|---|---|
| 默认页面 | ✅ 复用**定义** | 抄 `PAGE_TAXONOMY` 进 `main.js`，自己实现建页 |
| MCP 层 | ❌ 不换 | Alma 内部不用 MCP；换了丢 recall |
| git 摄取 | ❌ 不换 | harness 标签会错 |
| 事件层 | ❌ 不换 | 官方没有 Alma 支持 |

**净收益**：补上了 P1 的页面缺口（此前 `hindsight_list_pages` 在多数项目返回空），代价是约 60 行常量 + 40 行方法。
