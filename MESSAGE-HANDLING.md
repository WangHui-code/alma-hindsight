# 消息处理：官方 vs 本插件，逐项对比

范围：一条消息从进入插件到写进记忆库，中间经过的所有文本处理环节。

---

## 1. 总览

| 环节 | 官方 | 本插件 | 差距 |
|---|---|---|---|
| 注入块剥离 | 8 类标签 | 3 类标签 | 🟠 缺 5 类 |
| recall 查询截断 | **按 token 成本**（`boundRecallQuery`） | 按字符数 `.slice()` | 🔴 明显更差 |
| 工具 turn 生成 | **语义升级**（写记忆 → assistant 全文） | 一律 `action` 一行 | 🟠 丢信息 |
| 工具参数提取 | 9 个候选键 + 首行截断 100 字 | 5 个候选键，无截断 | 🟡 略窄 |
| 工具输出截断 | `TOOL_TEXT_CAP=2000` + `… (truncated)` | 无 | 🟠 可能超长 |
| 转写去重 | `fingerprintTurns`（sha1 前 N 轮） | 无（靠 retained 游标） | 🟢 等价 |
| 引用检测 | `summarizeTurns` 检测 `from hindsight memory` | 无 | 🟡 只用于诊断 |
| 消息解包 | `unwrapMessage` | `firstArg` + 多候选 | 🟢 等价 |
| emoji/代理对 | 只有 `boundRecallQuery` 保护 | 无 | 🟡 见 §2 |

---

## 2. 🔴 最值得借鉴：`boundRecallQuery` 的 token 成本预算

### 官方实现

```js
var RECALL_QUERY_MAX_TOKENS = 500;

function boundRecallQuery(prompt) {
  let cost = 0, end = 0;
  for (const ch of prompt) {                    // 按码点迭代
    const cp = ch.codePointAt(0);
    cost += cp < 128 ? 0.5 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (cost > RECALL_QUERY_MAX_TOKENS) break;
    end += ch.length;                            // 累加 UTF-16 长度
  }
  return prompt.slice(0, end);                   // end 必在码点边界
}
```

三个设计点：

1. **`for...of` 按码点迭代** → 永不切裂代理对
2. **成本表按 UTF-8 字节数**：ASCII=0.5、拉丁/希腊/西里尔=2、CJK=3、emoji/生僻字=4
3. **`end` 累加 `ch.length`**（1 或 2）→ `slice(0, end)` 落在码点边界

### 我们的实现

```js
const query = cleanText.length > max ? cleanText.slice(0, max) : cleanText;
```

问题：`injectQueryMaxChars = 4000` 是**字符数**预算，但字符的 token 成本差 8 倍：

| 内容 | 4000 字符 ≈ token | 相对成本 |
|---|---|---|
| 纯 ASCII | ~2000 | 1× |
| 中文 | ~4000 | 2× |
| emoji | ~4000 | 2× |
| 混合（代码+注释） | ~3000 | 1.5× |

**后果**：一段纯 emoji 或纯中文的开场白，实际 token 量可能是英文的两倍，更容易撞服务端输入限制，或者让 recall 的语义检索偏向长文本。

### 建议

```js
const DEFAULT_INJECT_QUERY_MAX_TOKENS = 500;

function boundQuery(text, maxTokens) {
  let cost = 0, end = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    cost += cp < 128 ? 0.5 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (cost > maxTokens) break;
    end += ch.length;
  }
  return text.slice(0, end);
}
```

配置项从 `injectQueryMaxChars` 改为 `injectQueryMaxTokens`，保留旧名做兼容。

---

## 3. 🟠 工具 turn 的语义升级（`toolTurn`）

### 官方实现

```js
var MEMORY_NOTE_PATH_RE = /(^|[\\/])(memory|memories)[\\/]|(^|[\\/])MEMORY\.md$/i;
var MEMORY_SHELL_WRITE_RE = /[\\/](memory|memories)([\\/\s"']|$)|MEMORY\.md/i;
var SHELL_WRITE_RE = /(^|[^0-9&>])>>?(?!&)|\btee\b/;

function memoryNoteText(input) {
  if (typeof input.command === "string")
    return MEMORY_SHELL_WRITE_RE.test(cmd) && SHELL_WRITE_RE.test(cmd) ? cmd.trim() : "";
  const path = input.file_path ?? input.path;
  if (!MEMORY_NOTE_PATH_RE.test(path)) return "";
  return (input.content ?? input.new_string ?? "").trim();
}

function toolTurn(tool, input, failed = false) {
  const said = failed ? "" : keptToolText(tool, input);
  return said
    ? { role: "assistant", content: said }     // ← 升级成 assistant 说的话
    : { role: "action", content: actionLine(tool, input) };
}
```

### 为什么这么做

如果 agent 往 `MEMORY.md` 写了一段笔记，这**本质上就是 agent 在表达认知**，不是"调用了某个工具"。把它降级成 `action: "Used Write MEMORY.md"` 会丢掉全部内容。

官方把它提升为 `assistant` turn，内容完整进记忆。这样下次 recall 时，能检索到"agent 当时认为什么是重要的"。

### 我们的实现

```js
onToolUse(threadId, description) {
  this.recordTurn(threadId, st, { role: "action", content: description });
}
```

**一律 `action`**。写 MEMORY.md 也只留一行 "Used Write MEMORY.md"。

### 建议

值得借鉴，但优先级中等——因为 Alma 有自己的记忆系统（`~/.config/alma/MEMORY.md`），agent 写那个文件时确实值得完整保留。

实现要点：
- 识别 `file_path`/`path` 命中 `memory|memories|MEMORY.md`
- 或 `command` 里同时有 memory 路径 + 写操作（`>`/`>>`/`tee`）
- 提取 `content`/`new_string` 作为正文
- 上限 8000 字符

---

## 4. 🟠 工具输出截断（`TOOL_TEXT_CAP`）

### 官方

```js
var TOOL_TEXT_CAP = 2000;
function truncate(s, max = TOOL_TEXT_CAP) {
  return s.length > max ? `${s.slice(0, max)}\u2026 (truncated)` : s;
}
```

**我们完全没有**。`toolDescriptionOf` 只取目标（路径/命令），不取输出。所以：

- 如果工具输出被记录（我们没记录，所以没问题）
- 但**参数**可能很长：比如 `Bash` 的 `command` 是 5000 字符的 heredoc

我们的 `toolDescriptionOf` 里 `target` 没有长度限制：

```js
if (target) parts.push(String(target));   // ← 可能是一整段脚本
```

**建议**：加 `ACTION_TARGET_CAP = 100`，只留首行 + 截断。官方就是这么做的：

```js
target = v.trim().split("\n")[0];
if (target.length > 100) target = `${target.slice(0, 100)}…`;
```

---

## 5. 🟡 注入块剥离覆盖不全（实测后降级）

### 官方

```js
var MEMORY_TAG_RE = /<(hook_prompt|task-notification|system-reminder|hindsight_memory|
  hindsight_memories|hindsight_bank|relevant_memories|user_feedback|hindsight_pages|
  hindsight_page_refresh|hindsight_...)[\s\S]*?<\/\1>/g
```

**8+ 类标签**。

### 我们

```js
.replace(/<hindsight_pages>[\s\S]*?<\/hindsight_pages>\s*/g, "")
.replace(/<hindsight_memory>[\s\S]*?<\/hindsight_memory>\s*/g, "")
.replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>\s*/g, "")
```

**3 类**。

### 缺的

| 标签 | 谁注入的 | 影响 |
|---|---|---|
| `<system-reminder>` | Alma 自己 | 实测 8 次 / 12,936 字符 |
| `<relevant_memories>` | 别的记忆系统 | 本机未出现 |
| `<user_feedback>` | Alma | 本机未出现 |
| `<task-notification>` | 后台任务 | 本机未出现 |
| `<hook_prompt>` | 钩子 | 本机未出现 |

### ⚠️ 实测推翻了「这是大问题」的判断

扫了全部 transcript（287,633 字符）：

| 类型 | 命中 | 字符 | 占比 |
|---|---|---|---|
| `<system-reminder>` | 8 次 | 12,936 | 4.5% |
| `[Context: ...]` 方括号前缀 | 81 次 | 11,032 | 3.8% |

**总共约 8%**，而且内容不是噪音：

```
<system-reminder> The conversation this was dispatched from is saved at
C:\Users\WangHui\AppData\Roaming\alma\conversation-snapshots\xxx.md ...
```

这是**溯源信息**（这次对话来自哪个线程的快照），剥离掉反而丢了上下文。

而 `[Context: ...]` 那 81 次是 Alma 每条用户消息的真实头部（情绪状态、时间戳），**不是 XML 标签**，剥掉会丢失"这条消息在什么状态下发出"。

### 结论：**不值得改**

官方的 8 类标签是为了适配 10+ 个宿主（每个宿主有自己的注入格式）。Alma 只用 1 种，实测噪音占比 8% 且内容有信息量。

**除非**将来发现某个标签确实是纯噪音（比如重复的模板），再针对性剥离。

---

## 6. 🟡 工具参数提取的键更全

| 官方 `TARGET_KEYS` | 我们 |
|---|---|
| file_path, path, notebook_path, command, pattern, query, url, name, id | file_path, path, file, command, pattern |

官方多了 `notebook_path` / `query` / `url` / `name` / `id`。

`query` 和 `url` 对 WebFetch/搜索类工具很重要——我们现在的 `target` 对这类工具是空的，只记 "Used WebFetch"。

---

## 7. 🟢 我们做得不比官方差的

| 项 | 说明 |
|---|---|
| 转写游标 | 我们用 `retained` 游标 + 快照长度推进，比官方 `fingerprintTurns` 更精确（官方是内容哈希，我们是位置游标） |
| 无界增长防护 | 5 道闸门（turn 数/单 turn/diff/gitlog/文档），官方靠 daemon 分片 |
| 失败退避 | 显式指数退避，官方靠下次 tick |
| 持久化 | FileTurnStore 落盘，官方依赖宿主 transcript |

---

## 8. 优先级建议

| 优先级 | 项 | 收益 | 工作量 |
|---|---|---|---|
| **P1** | `boundRecallQuery` 按 token 预算 | recall 查询按真实 token 成本截断；顺带解决 emoji 切裂 | 小 |
| **P1** | `ACTION_TARGET_CAP` 截断 | 防止 5000 字符的 heredoc 脚本污染转写 | 极小 |
| **P2** | 工具 turn 语义升级（memory 写入） | 保留 agent 的认知表达 | 中 |
| **P2** | 补全 `TARGET_KEYS`（query/url/name/id） | WebFetch/搜索类工具能记下目标 | 极小 |
| ~~P0~~ ❌ | ~~扩展注入块剥离~~ | **实测否决**：噪音仅 8%，且内容是溯源路径不是噪音 | — |
| P3 | 引用检测（`summarizeTurns`） | 只用于诊断统计 | 小 |

---

## 9. 一个共同的设计哲学

官方所有文本处理都遵循同一条原则：

> **进记忆的东西必须是"agent 说了什么"，而不是"agent 触发了什么"。**

具体体现：
- 写记忆文件 → 升级为 assistant turn（说了什么）
- 普通工具调用 → 降级为一行 action（触发了什么）
- 系统注入 → 完全剥离（不是 agent 说的）
- 查询 → 按 token 预算截断（保证语义完整）

我们的实现更"机械"：所有工具一律 action，所有注入一律保留（除了自己的 3 个标签）。

**这是最值得学的一层。**

---

# 附录：v0.3.7 落地情况

## ✅ P1-1：`boundQuery` 按 token 成本截断

```js
export function boundQuery(text, maxTokens = 500) {
  let cost = 0, end = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    cost += cp < 128 ? 0.5 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (cost > maxTokens) break;
    end += ch.length;
  }
  return text.slice(0, end);
}
```

**实测效果**（500 token 预算）：

| 内容 | 保留码点数 |
|---|---|
| 纯 ASCII | 1,000 |
| 中文 | 166 |
| emoji | 125 |

旧实现 `slice(0, 4000)` 是**字符数**预算，一段 emoji 的 token 成本是英文的 8 倍。

**配置**：新增 `injectQueryMaxTokens`（默认 500，钳制 1–20000）。旧的 `injectQueryMaxChars` 保留，作为第二道上限。

**顺带解决**：`boundQuery` 按码点迭代，永不切裂代理对。

## ✅ P1-2：`ACTION_TARGET_CAP` 截断 + 补全 TARGET_KEYS

```js
const TARGET_KEYS = ["file_path","path","notebook_path","command","pattern","query","url","name","id"];
// ...
target = target.split("\n")[0];
if (target.length > 100) target = `${target.slice(0, 100)}…`;
```

**修了两个实际问题**：

1. **长 heredoc 污染**：`Bash` 的 `command` 是 500 行脚本时，旧代码把整段塞进 action turn，每轮重发。现在只留首行。
2. **WebFetch/WebSearch 无目标**：旧键列表没有 `query`/`url`，这类工具只记 "Used WebFetch"。现在能记下 URL。

## ❌ P0 撤销：注入块剥离

实测否决，见 §5。噪音仅 8% 且内容是溯源信息。

## 未做（保留观察）

| 项 | 原因 |
|---|---|
| 引用检测（`summarizeTurns`） | 只用于诊断统计，不影响记忆质量 |

## v0.3.8：工具 turn 语义升级（P2 落地）

频率确认后实施：扫全部 transcript（780 个 action），写记忆文件的只有 10 个（1.3%），
但每个都是完整结构化笔记——正是「agent 说了什么」而非「agent 触发了什么」。
且 v0.3.7 的 `ACTION_TARGET_CAP` 把这类调用的正文截掉了，形成回归。

落地（`memoryWriteTextOf`）：

- **检测**：Bash 命令含 heredoc/重定向/`tee`/`sed -i` 且目标是 `MEMORY.md` 或 `memory/` 路径 → 记忆写入；
  Write/Edit 的 `file_path` 命中记忆路径且带 `content`/`new_string` → 同样。
- **升级**：完整正文走 `onDidReceive` 记为 **assistant** turn（并触发 retain），
  不再走 `onToolUse` 的截断 action 路径。`recordTurn` 的 `MAX_TURN_CHARS`（8000）仍是最终上限。
- **不误伤**：读记忆文件（`cat`/`ls`，无写操作符）和非记忆文件的写入都保持普通 action。
- **踩坑**：路径正则初版要求 `memory` 前必须有斜杠，实测命令里是相对路径
  `cat >> memory/2026-11-30.md`（前面是空格）→ 测试抓到后改为 `(?<![a-z0-9])memory[\/\\]`。

## 测试
64 → 70 → **73**：
- v0.3.7 新增 6 个：`boundQuery` token 成本分配 / 不切裂代理对 / 容错 ×3 / heredoc 首行 / 超长截断标记 / WebFetch 目标
- v0.3.8 新增 3 个：heredoc 笔记全文保留 / 记忆读取与非记忆写入不升级 / Write content 与 Edit new_string
