# alma-hindsight

[![test](https://github.com/WangHui-code/alma-hindsight/actions/workflows/test.yml/badge.svg)](https://github.com/WangHui-code/alma-hindsight/actions/workflows/test.yml)

**给 Alma 加上跨会话的长期记忆。**

Alma 每次开新对话都从零开始——不记得上个线程里定过的方案、踩过的坑、你纠正过它什么。这个插件把每一轮对话、每条 git commit、每份笔记都写进一个 [Hindsight](https://github.com/vectorize-io/hindsight) 记忆库，下次开口之前先把相关记忆递到它面前。

和 Pi 的官方 `@vectorize-io/hindsight-coding-agents` 插件**共用同一份配置和同一批记忆库**，所以在 Pi 里聊过的项目、在 Alma 里接着聊，记忆是通的。

零依赖、无构建步骤：纯 ESM，Node ≥ 18 直接跑。

---

## 它能做什么

| 能力 | 触发时机 | 效果 |
|---|---|---|
| **会话召回注入** | 每个线程的第一条消息 | 把项目页面索引 + 相关记忆拼在你的提问前面 |
| **对话自动保留** | 每轮回复结束 | 写进 `conversation:<threadId>`，不用手动"保存" |
| **按仓库分库** | 自动 | 每个 git 仓库一个独立记忆库，互不污染 |
| **git 历史入库** | 冷库首次访问 + HEAD 变化时 | commit message 聚合 + 最近 commit 的完整 diff |
| **默认页面** | 冷库首次访问 | 自动建 5 个持续更新的知识页（见下） |
| **9 个记忆工具** | 模型主动调用 | 搜索、读取、反思、写入、纠正 |

### 自动建的那 5 个页面

| 页面 | 回答的问题 |
|---|---|
| Component map | 有哪些模块，各自负责什么，怎么互相依赖 |
| Core concepts | 领域术语和关键实体，新人必须懂的词汇表 |
| Conventions and patterns | 这个项目怎么做测试、错误处理、命名 |
| Key decisions and rationale | 哪些重要决定，以及"为什么当初这么做" |
| Initiatives and enhancements | 做过哪些功能，演进脉络是什么 |

页面内容由服务端根据库里的记忆自动生成并持续刷新，插件只负责建页和设触发条件。

### 9 个工具

`hindsight_search_pages` · `hindsight_list_pages` · `hindsight_read_page` · `hindsight_recall` · `hindsight_reflect` · `hindsight_ingest_document` · `hindsight_capture_initiative` · `hindsight_sync_status` · `hindsight_diagnose`

其中 `hindsight_recall` 是 Pi 官方插件没有的——直接查原始观测，不用先绕到页面。

---

## 安装

**前置**：Node ≥ 18；一个能访问的 Hindsight 服务端。

```bash
git clone <this-repo>
cd alma-hindsight-plugin
npm run install:plugin
```

然后**重启 Alma**（或在 Settings → Plugins 里启用 `alma-hindsight`）。

装到 `~/.config/alma/plugins/alma-hindsight/`。`ALMA_CONFIG_DIR` 可改根目录。

> 安装脚本会同时把 `manifest.json` / `main.js` 复制到插件根目录——Alma 只扫 `plugins/<id>/manifest.json`，留在 `plugin/` 子目录会导致插件静默不加载。它也会清掉旧版本遗留在 `~/.config/alma/hooks.json` 的条目。

卸载：

```bash
npm run uninstall:plugin
```

---

## 配置

**必填两项**：服务端地址和 token。写进 `~/.hindsight/coding-agent.json`（和 Pi 官方插件共用，配一次两边生效）：

```json
{
  "apiUrl": "https://your-hindsight-server.example.com",
  "apiToken": "your-token"
}
```

就这两行就能跑。其余都有合理默认值。

**没有内置服务器**：`apiUrl` 必须自己填。缺 `apiUrl` 或 `apiToken` 时插件会**自动禁用**并在日志里说明缺哪个——不会往任何地方发数据。

### 常用可选项

```json
{
  "apiUrl": "https://your-server",
  "apiToken": "your-token",

  "bankId": "my-bank",
  "injectTimeoutMs": 15000,
  "reflectTimeoutMs": 60000,
  "seedLimit": 300,
  "deepenLimit": 50,
  "autoSeed": true
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `apiUrl` | **无（必填）** | Hindsight API 地址，结尾斜杠会剥掉 |
| `apiToken` | **无（必填）** | 缺失则插件自动禁用 |
| `bankId` | — | 固定库名；留空则按 git 仓库动态路由 |
| `bankIdTemplate` | `coding-agent::{gitProject}` | 动态库名模板 |
| `mapPathToBank` | `{}` | 路径前缀 → 库名映射，最长前缀优先 |
| `injectTimeoutMs` | 15000 | 注入（recall + pages）总超时 |
| `reflectTimeoutMs` | 60000 | reflect 超时 |
| `reflectBudget` | `mid` | reflect 预算：`low` / `mid` / `high` |
| `recallOptions` | `{types:["observation"], budget:"low", max_tokens:2000}` | 透传给 recall |
| `retainTags` | `["project:{gitProject}"]` | retain 标签模板 |
| `recallTags` | `[]` | 按标签过滤 recall 结果（空 = 不过滤） |
| `recallTagsMatch` | `any` | `any` / `all` / `any_strict` / `all_strict` |
| `retainMetadata` | `{}` | 附加 metadata（字符串值） |
| `retainContext` | 内置 | 自定义 retain 上下文描述 |
| `injectQueryMaxChars` | 4000 | 注入查询截断长度 |
| `seedLimit` | 300 | gitlog seed 条数上限 |
| `deepenLimit` | 50 | 冷启动深化最近 N 个 commit（0 = 关闭） |
| `autoSeed` | true | 会话启动时后台 seed git |
| `manageBankConfig` | true | 自动补全库配置（幂等，不覆盖已有） |
| `disabled` | false | 总开关 |

`retainTags` 可用占位符：`{gitProject}` `{project}` `{harness}` `{bankId}` `{sessionId}` `{branch}` `{channel}` `{user}` `{timestamp}`。
`source:` / `harness:` 前缀保留给内置，配置里写会被丢弃。

### 环境变量（优先于配置文件）

`HINDSIGHT_CONFIG` · `HINDSIGHT_API_URL` · `HINDSIGHT_API_TOKEN` · `HINDSIGHT_BANK` · `HINDSIGHT_RETAIN_TAGS` · `HINDSIGHT_RECALL_TAGS` · `HINDSIGHT_RECALL_TAGS_MATCH` · `HINDSIGHT_DISABLE` / `ALMA_HINDSIGHT_DISABLE` · `ALMA_CONFIG_DIR` · `ALMA_HINDSIGHT_CACHE_DIR`

---

## 怎么确认它在工作

```bash
# 库路由 + 页面数 + 同步状态
node bin/alma-hindsight.js status
```

在 Alma 里也可以直接问模型「用 `hindsight_sync_status` 看下这个项目的记忆状态」，或者 `hindsight_diagnose` 看完整运行时诊断（不返回 token）。

日志：Alma 的 `native.log` 里筛 `Plugin:alma-hindsight`。

---

## 命令行

```bash
node bin/alma-hindsight.js status                  # 库、页面、同步状态
node bin/alma-hindsight.js recall "query"          # 查原始记忆
node bin/alma-hindsight.js reflect "why ..."       # 深度归因（慢，但答"为什么"）
node bin/alma-hindsight.js pages list              # 列出页面
node bin/alma-hindsight.js pages search "query"    # 搜页面
node bin/alma-hindsight.js pages read <page-id>    # 读整页
node bin/alma-hindsight.js retain --title T --file a.md   # 写入一份文档
node bin/alma-hindsight.js capture-initiative --title T --summary S
node bin/alma-hindsight.js seed --repo . --limit 300 --deepen 50
node bin/alma-hindsight.js inject                  # stdin 消息 → stdout 注入后消息
node bin/alma-hindsight.js tools                   # 列出工具
```

---

## 它和 Pi 官方插件的关系

| | Pi 官方 coding-agents | alma-hindsight |
|---|---|---|
| 支持宿主 | 10+（opencode / claude-code / cursor / codex / …） | **Alma** |
| 体积 | 1.2 MB（大部分是各宿主适配层） | 95 KB |
| 工具数 | 8 | **9**（多 `hindsight_recall`） |
| 会话转写 | 依赖宿主原生 transcript | 自带 JSONL 持久化，Alma 重启不丢 |
| 失败恢复 | 后台 daemon 下次 tick | 显式指数退避 |
| codebase survey | ✅ 起外部 agent 扫描 | ❌ Alma 里无法递归调用自己 |
| 后台 daemon | ✅ 常驻增量 | ❌ 只在 sessionStart 检查 |

**共享的部分**：配置文件、bank 路由规则、标签约定（`harness:alma` / `harness:pi` / `project:<name>`）、页面定义。同一个项目在两边看到的是同一个库。

---

## 已知限制

- **没有 codebase survey**：全新仓库的库里有 commit message，但没有"这个项目是干什么的"的结构化描述。官方插件靠起一个外部 AI agent 扫描代码来做这件事，Alma 里做不了（会递归调用自己）。缓解：跑几次对话后页面会自然长出来。
- **没有后台 daemon**：只在会话启动时检查一次 git 是否有新 commit。长时间不切线程的话，新 commit 要等下次开会话才入库。
- **实机验证范围**：功能开发与端到端实测都在 Windows + 真实 Hindsight 服务端上完成。Linux/macOS 靠 CI 的单元测试覆盖，没有跑过真实的 Alma 端到端流程。

---

## 开发

```bash
npm test    # 64 个测试，无网络依赖，无需服务端
```

测试用本地 mock server，覆盖：事件契约、转写持久化、bank 路由、git seed 增量判定、页面创建幂等、MCP 协议帧校验、配置钳制、安装/卸载。

CI 在 Ubuntu / macOS / Windows × Node 18 / 20 / 22 上跑（见 `.github/workflows/test.yml`），并额外验证「零依赖」「无配置时干净禁用」「安装后 manifest 在插件根目录」三件事。

仓库里另外三份文档是开发过程中的审查记录，不是使用文档：

- `REVIEW.md` —— 四轮设计缺陷审查（582 行，60 条问题与修法）
- `COMPARISON.md` —— 与 Pi 官方插件的逐项对比
- `REUSE.md` —— 官方包里哪些能直接复用

---

## License

MIT
