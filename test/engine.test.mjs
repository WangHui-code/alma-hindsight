// Offline regression tests for alma-hindsight — mock Hindsight API + fake git,
// no network, no real credentials, no real repository.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { makeFakeGit, startMockServer, writeTempConfig } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = join(ROOT, "plugin", "main.js");
// pathToFileURL, not the bare path: on Windows a drive-letter path is parsed as a
// URL scheme ("c:"), so import() fails with ERR_UNSUPPORTED_ESM_URL_SCHEME.
const { internals } = await import(pathToFileURL(MAIN).href);
const {
  loadConfig,
  MemoryEngine,
  HindsightClient,
  buildBankManifest,
  buildRetainStamp,
  resolveBank,
  buildPagesPreamble,
  buildMemoryBlock,
  stripHindsightBlocks,
  boundQuery,
  toolDescriptionOf,
  memoryWriteTextOf,
  toolSpecs,
  FileTurnStore,
  documentIdFor,
} = internals;

let mock;
let fakeGit;
let cfgPath;
let turnsDir; // isolated ALMA_HINDSIGHT_CACHE_DIR for hook runs (child processes)
const savedEnv = {};

test.before(async () => {
  mock = await startMockServer();
  fakeGit = makeFakeGit();
  cfgPath = writeTempConfig(mock.url);
  turnsDir = mkdtempSync(join(tmpdir(), "alma-hs-turns-"));
  for (const [k, v] of Object.entries({
    HINDSIGHT_CONFIG: cfgPath,
    HINDSIGHT_API_URL: mock.url,
    HINDSIGHT_API_TOKEN: "test-token",
    PATH: fakeGit.pathPrefix + process.env.PATH,
    HINDSIGHT_GIT_SCRIPT: fakeGit.gitScript,
    // The plugin path persists transcripts too (it must survive an Alma restart), so
    // every test needs its own store directory or turns leak between tests.
    ALMA_HINDSIGHT_CACHE_DIR: turnsDir,
  })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});

test.after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await mock.close();
  await fakeGit.cleanup();
});

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

test("config: loads the shared coding-agent.json and applies env overrides", () => {
  const cfg = loadConfig();
  assert.equal(cfg.apiUrl, mock.url);
  assert.equal(cfg.apiToken, "test-token");
  assert.equal(cfg.disabled, false);
  assert.equal(cfg.dynamicBankId, true); // no bankId in the temp config → dynamic template
});

test("config: missing apiToken disables the plugin instead of breaking Alma", () => {
  const empty = join(mkdtempSync(join(tmpdir(), "alma-hs-empty-")), "coding-agent.json");
  const prev = process.env.HINDSIGHT_CONFIG;
  const prevToken = process.env.HINDSIGHT_API_TOKEN;
  process.env.HINDSIGHT_CONFIG = empty;
  delete process.env.HINDSIGHT_API_TOKEN;
  try {
    const cfg = loadConfig();
    assert.equal(cfg.disabled, true);
    assert.match(cfg.disabledReason, /no apiToken/);
  } finally {
    process.env.HINDSIGHT_CONFIG = prev;
    process.env.HINDSIGHT_API_TOKEN = prevToken;
  }
});

test("config: explicit bankId wins over the dynamic template", async () => {
  const cfg = loadConfig({ bankId: "example-bank" });
  assert.equal(cfg.dynamicBankId, false);
  assert.equal(await resolveBank(cfg, fakeGit.repo), "example-bank");
});

// ---------------------------------------------------------------------------
// bank routing
// ---------------------------------------------------------------------------

test("bank routing: dynamic template resolves coding-agent::{gitProject} via git", async () => {
  const cfg = loadConfig();
  const bank = await resolveBank(cfg, fakeGit.repo);
  assert.equal(bank, "coding-agent::myrepo");
});

test("bank routing: without git the directory name stands in", async () => {
  const prevPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const cfg = loadConfig();
    const bank = await resolveBank(cfg, "/somewhere/else/aworkspace");
    assert.equal(bank, "coding-agent::aworkspace");
  } finally {
    process.env.PATH = prevPath;
  }
});

test("bank routing: mapPathToBank longest-prefix wins", async () => {
  const cfg = loadConfig({ mapPathToBank: { "/data": "data-bank", "/data/proj": "proj-bank" } });
  assert.equal(await resolveBank(cfg, "/data/proj/sub"), "proj-bank");
  assert.equal(await resolveBank(cfg, "/data/other"), "data-bank");
});

// ---------------------------------------------------------------------------
// bank manifest
// ---------------------------------------------------------------------------

test("bank manifest: carries the conversation/gitlog strategies and knowledge labels", () => {
  const manifest = buildBankManifest({});
  assert.equal(manifest.version, "1");
  assert.ok(manifest.bank.retain_strategies.conversation.retain_mission.includes("JSONL transcript"));
  assert.ok(manifest.bank.retain_strategies.gitlog);
  assert.ok(manifest.bank.retain_strategies.git);
  assert.equal(manifest.bank.entity_labels[0].key, "knowledge");
  assert.ok(manifest.bank.retain_extraction_mode);
});

test("bank manifest: undefined when the bank already carries the structure", () => {
  const existing = {
    reflect_mission: "x",
    retain_mission: "y",
    observations_mission: "z",
    retain_default_strategy: "git",
    entities_allow_free_form: true,
    retain_strategies: { git: {}, gitlog: {}, conversation: {}, document: {} },
    entity_labels: [{ key: "knowledge" }],
  };
  assert.equal(buildBankManifest(existing), undefined);
});

// ---------------------------------------------------------------------------
// injection builders
// ---------------------------------------------------------------------------

test("pages preamble guides the model to the tools", () => {
  const preamble = buildPagesPreamble([{ id: "kp-1", name: "Component map" }]);
  assert.match(preamble, /^<hindsight_pages>/);
  assert.match(preamble, /hindsight_search_pages/);
  assert.match(preamble, /hindsight_read_page/);
  assert.match(preamble, /hindsight_reflect/);
  assert.match(preamble, /1 page covers this project/);
  assert.match(preamble, /<\/hindsight_pages>$/);
});

test("memory block renders recall results and the goal", () => {
  const block = buildMemoryBlock(["Use apiToken from the config."], "fix login");
  assert.match(block, /^<hindsight_memory>/);
  assert.match(block, /Use apiToken from the config\./);
  assert.match(block, /fix login/);
  assert.match(block, /<\/hindsight_memory>$/);
});

test("boundQuery spends the budget by token cost, not character count", () => {
  // A character budget lets a Chinese or emoji-heavy first message cost 3-8x the
  // tokens of an English one; the recall query would then exceed what the server
  // accepts even though both are "the same length".
  const ascii = "a".repeat(4000);
  const cjk = "中".repeat(4000);
  const emoji = "😄".repeat(4000);

  const asciiCut = boundQuery(ascii, 500);
  const cjkCut = boundQuery(cjk, 500);
  const emojiCut = boundQuery(emoji, 500);

  // Budget is spent per code point, so compare code points — not .length, where an
  // emoji counts as 2 UTF-16 units and would look artificially generous.
  const cps = (s) => [...s].length;

  assert.equal(cps(asciiCut), 1000, "ASCII: 0.5 tokens/char → 1000 chars at 500 tokens");
  assert.equal(cps(cjkCut), 166, "CJK: 3 tokens/char → ~166 chars at 500 tokens");
  assert.equal(cps(emojiCut), 125, "emoji: 4 tokens/char → 125 chars at 500 tokens");
  assert.ok(cps(asciiCut) > cps(cjkCut), "ASCII keeps more characters than CJK");
  assert.ok(cps(cjkCut) > cps(emojiCut), "CJK keeps more characters than emoji");
});

test("boundQuery never splits a surrogate pair", () => {
  // Truncating mid-emoji yields a lone surrogate, which corrupts the JSON body.
  for (const n of [1, 2, 3, 7, 13, 42]) {
    const text = "a".repeat(n) + "😄".repeat(50);
    const cut = boundQuery(text, 100);
    for (let i = 0; i < cut.length; i++) {
      const c = cut.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = cut.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${i} for n=${n}`);
        i++;
      } else {
        assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `lone low surrogate at ${i} for n=${n}`);
      }
    }
  }
});

test("boundQuery tolerates nonsense budgets", () => {
  assert.equal(boundQuery("hello", 0), "", "a zero budget yields nothing");
  assert.equal(boundQuery("hello", -5), "", "a negative budget yields nothing");
  assert.equal(boundQuery(null, 100), "", "non-string input yields nothing");
  assert.equal(boundQuery("hi", 1000), "hi", "text under budget passes through unchanged");
});

test("toolDescriptionOf keeps a long heredoc out of the transcript", () => {
  // Only the first line is kept: a 500-line script would otherwise be re-sent in
  // every turn's transcript, and the whole point of an action turn is to name a target.
  const longScript = "cat > /tmp/x <<'EOF'\n" + "line\n".repeat(500) + "EOF";
  const line = toolDescriptionOf({ tool: "Bash", args: { command: longScript } });
  assert.equal(line, "Bash cat > /tmp/x <<'EOF'", "only the first line survives");
  assert.ok(line.length <= 120, `action line must stay short, got ${line.length}`);

  // A single very long first line is capped and marked.
  const oneLongLine = "echo " + "x".repeat(400);
  const capped = toolDescriptionOf({ tool: "Bash", args: { command: oneLongLine } });
  assert.ok(capped.length <= 110, `capped line must stay short, got ${capped.length}`);
  assert.ok(capped.endsWith("…"), "a capped target is marked");
});

test("toolDescriptionOf records a target for web and search tools", () => {
  // These tools carry no file_path/command, so the old key list produced a bare
  // "Used WebFetch" with the URL dropped.
  assert.equal(toolDescriptionOf({ tool: "WebFetch", args: { url: "https://example.com/a" } }), "WebFetch https://example.com/a");
  assert.equal(toolDescriptionOf({ tool: "WebSearch", args: { query: "hindsight memory" } }), "WebSearch hindsight memory");
  assert.equal(toolDescriptionOf({ tool: "mcp__x__read", args: { name: "doc-1" } }), "mcp__x__read doc-1");
});

test("memoryWriteTextOf keeps the full heredoc note for a memory file", () => {
  // The note body is the agent's cognitive output; ACTION_TARGET_CAP would otherwise
  // reduce it to "cd ~/.config/alma && cat >> memory/2026-11-30.md << 'EOF'".
  const cmd = "cd ~/.config/alma && cat >> memory/2026-11-30.md << 'EOF'\n\n## v0.3.8\nnote body line\nEOF";
  assert.equal(memoryWriteTextOf({ tool: "Bash", args: { command: cmd } }), cmd);

  // A write via tee counts too.
  assert.equal(memoryWriteTextOf({ tool: "Bash", args: { command: "echo hi | tee -a ~/.config/alma/MEMORY.md" } }), "echo hi | tee -a ~/.config/alma/MEMORY.md");
});

test("memoryWriteTextOf leaves memory reads and non-memory writes alone", () => {
  // Reads (no write operator) stay plain action turns.
  assert.equal(memoryWriteTextOf({ tool: "Bash", args: { command: "cat ~/.config/alma/memory/2026-11-30.md | head -20" } }), null);
  assert.equal(memoryWriteTextOf({ tool: "Bash", args: { command: "ls ~/.config/alma/memory/" } }), null);
  // Writes to regular files are ordinary actions, not memory notes.
  assert.equal(memoryWriteTextOf({ tool: "Bash", args: { command: "cat > src/app.js << 'EOF'\nconsole.log(1)\nEOF" } }), null);
  assert.equal(memoryWriteTextOf({ tool: "Write", args: { file_path: "src/app.js", content: "code" } }), null);
  // Empty/absent payloads never upgrade.
  assert.equal(memoryWriteTextOf({ tool: "Bash", args: {} }), null);
  assert.equal(memoryWriteTextOf(null), null);
});

test("memoryWriteTextOf takes Write content and Edit new_string for memory paths", () => {
  assert.equal(memoryWriteTextOf({ tool: "Write", args: { file_path: "C:\\cfg\\alma\\MEMORY.md", content: "# notes\nbody" } }), "# notes\nbody");
  assert.equal(memoryWriteTextOf({ tool: "Edit", args: { file_path: "/root/.config/alma/memory/a.md", old_string: "a", new_string: "b" } }), "b");
  // A memory path with no text to keep degrades to a normal action.
  assert.equal(memoryWriteTextOf({ tool: "Write", args: { file_path: "/x/memory/a.md", content: "  " } }), null);
});

test("stripHindsightBlocks removes injected blocks for clean retention", () => {
  const text = `${buildPagesPreamble([])}\n\n${buildMemoryBlock([], "goal")}\n\nthe actual user message`;
  const stripped = stripHindsightBlocks(text);
  assert.equal(stripped, "the actual user message");
});

// ---------------------------------------------------------------------------
// engine end-to-end against the mock API
// ---------------------------------------------------------------------------

test("engine: session start configures the bank and lists pages", async () => {
  const cfg = loadConfig({ autoSeed: false }); // no background git seed: later tests assert on a clean mock
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  await engine.sessionStart();
  assert.equal(engine.bankId, "coding-agent::myrepo");
  const imports = mock.state.imports ?? [];
  assert.ok(imports.length >= 1, "POST /import was called");
  assert.ok(imports[0].bank.retain_strategies.conversation, "import carries the conversation strategy");
  const tree = mock.requests.find((r) => r.path.endsWith("/pages/tree"));
  assert.ok(tree, "pages tree requested");
});

test("engine: cold bank seeds gitlog and deepens recent commits", async () => {
  mock.state.documents.length = 0; // isolate: prior tests' git docs would read as a warm bank
  const cfg = loadConfig();
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const client = await engine.ensureClient();
  await engine.seedGitIfCold(client);
  const docs = mock.state.documents;
  const gitlog = docs.find((d) => d.id === "gitlog:myrepo");
  assert.ok(gitlog, "aggregated gitlog document retained");
  assert.equal(gitlog.strategy, "gitlog");
  assert.deepEqual(gitlog.tags.filter((t) => t.startsWith("source:")), ["source:git", "source:git-log"]);
  assert.ok(gitlog.tags.includes("project:myrepo"), "gitlog carries the project retain tag");
  assert.match(gitlog.content, /1111111 2026-11-20 Alice/);
  assert.match(gitlog.content, /---\n\n2222222/);
  const deepened = docs.filter((d) => d.id.startsWith("git:"));
  assert.equal(deepened.length, 2, "deepenLimit=2 commits with diffs");
  assert.ok(deepened.every((d) => d.strategy === "git"));
  assert.ok(deepened.every((d) => /Diff:\n/.test(d.content)));
  assert.ok(deepened.every((d) => d.tags.includes("project:myrepo")), "git commits carry the project retain tag");
  // deepen order follows pool completion — assert per-commit content, not order
  assert.ok(deepened.some((d) => /REF-ID: git:111111111111/.test(d.content)), "oldest commit deepened");
  assert.ok(deepened.some((d) => /REF-ID: git:222222222222/.test(d.content)), "newest commit deepened");
});

test("engine: warm bank (git docs present) does not reseed", async () => {
  // Self-contained warm state: the cold-seed test leaves source:git docs behind; add one if it didn't.
  if (!mock.state.documents.some((d) => (d.tags ?? []).includes("source:git"))) {
    mock.state.documents.push({ id: "git:warm", tags: ["source:git"] });
  }
  const before = mock.state.documents.filter((d) => d.id.startsWith("gitlog:")).length;
  const cfg = loadConfig();
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const client = await engine.ensureClient();
  await engine.seedGitIfCold(client);
  const after = mock.state.documents.filter((d) => d.id.startsWith("gitlog:")).length;
  assert.equal(after, before, "no extra gitlog retained when source:git docs exist");
});

test("engine: willSend injects preamble + memory once, keeps the user text", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  await engine.sessionStart();
  const out = await engine.onWillSend("t-inject", "please fix the login bug");
  assert.match(out, /^<hindsight_pages>/);
  assert.match(out, /<hindsight_memory>[\s\S]*config loader/);
  assert.ok(out.endsWith("please fix the login bug"), "user text preserved at the end");

  const second = await engine.onWillSend("t-inject", "and also the logout bug");
  assert.equal(second, "and also the logout bug", "no re-injection on the second message");
});

test("engine: didReceive retains the stripped transcript as conversation:<thread>", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  await engine.sessionStart();
  await engine.onWillSend("t-retain", "please fix the login bug");
  engine.onToolUse("t-retain", "Used Edit src/login.js");
  engine.onDidReceive("t-retain", "Fixed the token refresh in src/login.js.");
  await engine.flush();

  const doc = mock.state.documents.find((d) => d.id === "conversation:t-retain");
  assert.ok(doc, "conversation document retained");
  assert.equal(doc.strategy, "conversation");
  assert.ok(doc.tags.includes("source:chat"));
  assert.ok(doc.tags.includes("harness:alma"));
  assert.ok(doc.tags.includes("project:myrepo"), "conversation retain is stamped with the project tag");
  assert.equal(doc.metadata.session_id, "t-retain");
  const turns = doc.content.split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(turns.map((t) => t.role), ["user", "action", "assistant"]);
  assert.equal(turns[0].content, "please fix the login bug"); // injection stripped
  assert.match(turns[1].content, /Used Edit src\/login\.js/);
  assert.match(turns[2].content, /token refresh/);
});

test("config: numeric settings are clamped instead of trusted", () => {
  // Every one of these is user-editable JSON. A 0ms timeout aborts before sending,
  // and a negative/non-numeric seedLimit reaches git as the literal "-n abc".
  const cfg = loadConfig({
    injectTimeoutMs: 0,
    reflectTimeoutMs: -1,
    injectQueryMaxChars: 0,
    seedLimit: -5,
    deepenLimit: "abc",
    reflectBudget: "bogus",
  });
  assert.ok(cfg.injectTimeoutMs >= 1000, `injectTimeoutMs clamped (got ${cfg.injectTimeoutMs})`);
  assert.ok(cfg.reflectTimeoutMs >= 1000, `reflectTimeoutMs clamped (got ${cfg.reflectTimeoutMs})`);
  assert.ok(cfg.injectQueryMaxChars >= 1, `injectQueryMaxChars clamped (got ${cfg.injectQueryMaxChars})`);
  assert.equal(cfg.seedLimit, 0, "negative seedLimit clamps to 0");
  assert.equal(cfg.deepenLimit, 30, "non-numeric deepenLimit falls back to the default");
  assert.equal(cfg.reflectBudget, "mid", "an unknown budget falls back to the default");
});

test("config: sane values are left alone", () => {
  const cfg = loadConfig({ injectTimeoutMs: 5000, seedLimit: 50, deepenLimit: 3, reflectBudget: "high" });
  assert.equal(cfg.injectTimeoutMs, 5000);
  assert.equal(cfg.seedLimit, 50);
  assert.equal(cfg.deepenLimit, 3);
  assert.equal(cfg.reflectBudget, "high");
});

test("engine: one oversized turn is truncated instead of re-sent forever", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const cap = internals.constants.MAX_TURN_CHARS;
  engine.onDidReceive("t-big", "x".repeat(cap * 3));
  const st = engine.threadState("t-big");
  const turn = st.turns.at(-1);
  assert.ok(turn.content.length < cap + 200, `turn truncated (${turn.content.length} chars)`);
  assert.match(turn.content, /truncated \d+ chars for memory/, "the cut is marked for the model");
  assert.ok(st.store.turns().at(-1).content.length < cap + 200, "the persisted copy is truncated too");
});

test("engine: tools resolve the ACTIVE project, not the launch directory", async () => {
  // Registration happens at Alma startup, where process.cwd() is the INSTALL directory.
  // A tool bound to that engine answered about a bank named after the app itself. The
  // proxy must follow whichever project is currently active.
  const cfg = loadConfig({ autoSeed: false });
  const engines = new Map();
  const liveFor = (cwd) => {
    let e = engines.get(cwd);
    if (!e) {
      e = new MemoryEngine({ cfg, cwd, logger: silentLogger() });
      engines.set(cwd, e);
    }
    return e;
  };
  let activeCwd = "D:\\Soft\\Alma"; // what process.cwd() looks like under Alma
  const proxy = {
    get cfg() {
      return cfg;
    },
    get cwd() {
      return liveFor(activeCwd).cwd;
    },
    ensureClient: (...a) => liveFor(activeCwd).ensureClient(...a),
    retainStampFor: (...a) => liveFor(activeCwd).retainStampFor(...a),
  };

  assert.equal(proxy.cwd, "D:\\Soft\\Alma", "before any thread, it is the launch directory");
  activeCwd = fakeGit.repo; // the user opens their project
  assert.equal(proxy.cwd, fakeGit.repo, "the proxy follows the active project");
});

test("tools: ingest_document rejects empty and oversized input", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const spec = toolSpecs(engine).find((s) => s.name === "hindsight_ingest_document");

  await assert.rejects(() => spec.handler({ title: "  ", content: "x" }), /title is required/);
  await assert.rejects(() => spec.handler({ title: "t", content: "   " }), /content is required/);
  const cap = internals.constants.MAX_DOCUMENT_CHARS;
  await assert.rejects(
    () => spec.handler({ title: "t", content: "x".repeat(cap + 1) }),
    /limit \d+/,
    "an oversized document is refused rather than persisted",
  );
});

test("client: captureInitiative reports marker_only when pages are unavailable", async () => {
  // The marker retain still succeeds, but claiming action "created" would tell the
  // caller a page exists when it does not.
  const client = new HindsightClient({
    apiUrl: mock.url,
    apiToken: "test-token",
    bank: "no-pages",
    logger: silentLogger(),
  });
  // A server that 404s the whole pages API: tree() and the folder POST both fail.
  client.tree = async () => [];
  client.pagesReq = async () => {
    throw new Error("pages unsupported");
  };
  client.ensureFolder = async () => undefined;

  const out = await client.captureInitiative({ title: "Login hardening", summary: "Rotate tokens." });
  assert.ok(out.page_id, "a marker id is still returned");
  assert.equal(out.action, "marker_only", "must not claim a page was created");
  assert.match(out.note ?? "", /pages API is unavailable/);

  // And when the pages API DOES answer, the action is "created".
  client.tree = async () => [{ kind: "folder", id: "f1", name: "Initiatives", children: [] }];
  client.pagesReq = async () => ({ status: 200, json: async () => ({ page_id: "kp-new" }) });
  const ok = await client.captureInitiative({ title: "Second initiative", summary: "Do the thing." });
  assert.equal(ok.action, "created");
  assert.equal(ok.page_id, "kp-new");
});

test("engine: a partial git seed is completed on the next attempt", async () => {
  // The old warm check was "any source:git document exists", so a run where the gitlog
  // seed succeeded but the per-commit deepening failed (rate limits at concurrency 3)
  // left the commits missing forever.
  const cfg = loadConfig({ autoSeed: true, deepenLimit: 2 });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });

  let seeded = 0;
  let deepened = 0;
  const client = {
    // Stage 1: only the gitlog doc exists (deepening failed last time).
    listDocumentIds: async () => new Set(["gitlog:myrepo"]),
    retain: async (_c, _x, docId) => {
      if (docId.startsWith("gitlog:")) seeded++;
      else deepened++;
    },
  };
  await engine.doSeedGitIfCold(client);
  assert.equal(seeded, 0, "the gitlog stage is skipped (already present)");
  assert.ok(deepened > 0, "the missing commit stage is retried");

  // Stage 2: both stages present → nothing to do.
  seeded = 0;
  deepened = 0;
  client.listDocumentIds = async () => new Set(["gitlog:myrepo", "git:abc123"]);
  await engine.doSeedGitIfCold(client);
  assert.equal(seeded + deepened, 0, "a fully seeded bank is left alone");
});

test("engine: a cold bank gets the five default pages", async () => {
  // Without this, hindsight_list_pages returns nothing for most projects and the whole
  // pages surface looks broken. The set mirrors the official plugin's PAGE_TAXONOMY so
  // an Alma-seeded bank and a Pi-seeded bank look the same.
  const cfg = loadConfig({ autoSeed: true });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  mock.state.createdPages.length = 0;
  // An empty tree, but the bank already holds a memory (that is what earns pages).
  const client = {
    listDocuments: async () => [{ id: "conversation:x", tags: [] }],
    tree: async () => [],
    pagesReq: async (_m, _sub, body) => {
      mock.state.createdPages.push({ id: `kp-${body.name}`, ...body });
      return { ok: true, json: async () => ({ page_id: `kp-${body.name}` }) };
    },
  };
  const created = await engine.seedDefaultPages(client);
  assert.equal(created, 5, "all five taxonomy pages are created");
  const names = mock.state.createdPages.map((p) => p.name).sort();
  assert.deepEqual(names, [
    "Component map",
    "Conventions and patterns",
    "Core concepts",
    "Initiatives and enhancements",
    "Key decisions and rationale",
  ]);
  assert.ok(mock.state.createdPages.every((p) => p.source_query && p.source_query.length > 40), "each page carries a source_query");
  assert.ok(mock.state.createdPages.every((p) => p.tags?.length === 1), "each page carries its knowledge tag");
});

test("engine: default pages are not duplicated on a bank that already has them", async () => {
  const cfg = loadConfig({ autoSeed: true });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const existing = ["Component map", "Core concepts", "Conventions and patterns", "Key decisions and rationale", "Initiatives and enhancements"];
  let posts = 0;
  const client = {
    listDocuments: async () => [{ id: "conversation:x", tags: [] }],
    tree: async () => existing.map((name) => ({ kind: "page", id: `kp-${name}`, name })),
    pagesReq: async () => {
      posts++;
      return { ok: true, json: async () => ({}) };
    },
  };
  const created = await engine.seedDefaultPages(client);
  assert.equal(created, 0, "nothing is created when the pages already exist");
  assert.equal(posts, 0, "no POST is issued at all");
});

test("engine: an empty bank gets no pages", async () => {
  // Pages over an empty bank are noise: the server has nothing to synthesise, so it
  // writes "nothing here qualifies" bodies while the page list advertises five pages
  // that will never fill in. This is what littered the bank list with empty shells.
  const cfg = loadConfig({ autoSeed: true });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  let posts = 0;
  const client = {
    listDocuments: async () => [],
    tree: async () => [],
    pagesReq: async () => {
      posts++;
      return { ok: true, json: async () => ({}) };
    },
  };
  const created = await engine.seedDefaultPages(client);
  assert.equal(created, 0, "nothing is created for a bank with no memory");
  assert.equal(posts, 0, "no POST is issued at all");
});

test("engine: page seeding survives a pages API that is down", async () => {
  const cfg = loadConfig({ autoSeed: true });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const client = {
    listDocuments: async () => [{ id: "conversation:x", tags: [] }],
    tree: async () => {
      throw new Error("pages unsupported");
    },
    pagesReq: async () => ({ ok: true }),
  };
  const created = await engine.seedDefaultPages(client);
  assert.equal(created, 0, "a dead pages API is not fatal");
});

test("engine: a warm bank is re-seeded when the repo has moved past its HEAD", async () => {
  // A bank seeded once used to stay frozen: the warm check bailed as soon as both
  // stages were present, so commits made afterwards never entered memory.
  const cfg = loadConfig({ autoSeed: true, deepenLimit: 2 });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });

  const seededHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; // fake git's HEAD
  let reseeded = 0;
  const client = {
    listDocumentIds: async () => new Set(["gitlog:myrepo", "git:abc123"]),
    // The gitlog doc carries the HEAD it was seeded from.
    listDocuments: async () => [{ id: "gitlog:myrepo", tags: ["source:git", `${internals.constants.GITLOG_HEAD_TAG}${seededHead}`] }],
    retain: async (_c, _x, docId) => {
      if (docId.startsWith("gitlog:")) reseeded++;
    },
  };

  // HEAD unchanged → nothing to do.
  await engine.doSeedGitIfCold(client);
  assert.equal(reseeded, 0, "an up-to-date bank is left alone");

  // Simulate the repo advancing: the stored marker no longer matches HEAD.
  client.listDocuments = async () => [
    { id: "gitlog:myrepo", tags: ["source:git", `${internals.constants.GITLOG_HEAD_TAG}bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`] },
  ];
  await engine.doSeedGitIfCold(client);
  assert.equal(reseeded, 1, "a stale gitlog is re-seeded");
});

test("engine: concurrent ensureClient builds exactly one client", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  // Three events can fire at once (session start, first willSend, a tool call). Each
  // used to run resolveBank (which probes git) and build its own client, so opIds and
  // the 401-refresh state were split across three objects.
  const [a, b, c] = await Promise.all([engine.ensureClient(), engine.ensureClient(), engine.ensureClient()]);
  assert.equal(a, b, "callers share one client");
  assert.equal(b, c, "callers share one client");
});

test("engine: concurrent 401s share one credential refresh", async () => {
  let reads = 0;
  const client = new HindsightClient({
    apiUrl: mock.url,
    apiToken: "stale",
    bank: "shared-refresh",
    tokenProvider: async () => {
      reads++;
      await new Promise((r) => setTimeout(r, 20)); // widen the race window
      return "stale"; // same value: refresh reports "no change", so no replay storm
    },
  });
  await Promise.all([client.refreshToken(), client.refreshToken(), client.refreshToken()]);
  assert.equal(reads, 1, "three concurrent refreshes read the credential once");
});

test("engine: a failed pages listing does not latch injection off forever", async () => {
  // Regression: sessionStart used to assign a degraded (empty) preamble even when the
  // pages call failed. onWillSend reads a non-null preamble as "ready to inject", so a
  // single blip permanently disabled recall for that engine — even after recovery.
  const cfg = loadConfig({ autoSeed: false, injectTimeoutMs: 1000 });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });

  let pagesDown = true;
  engine.ensureClient = async () => ({
    listPages: async () => {
      if (pagesDown) throw new Error("pages endpoint down");
      return { items: [{ id: "kp-arch", name: "Architecture" }] };
    },
    recallObservations: async () => [],
    retain: async () => {},
    bankUrl: () => "",
  });
  // Skip bank configuration and git seeding: this test is only about the preamble.
  engine.cfg.manageBankConfig = false;
  engine.cfg.autoSeed = false;

  await engine.sessionStart();
  assert.equal(engine.pagesPreamble, null, "no preamble is latched from a failed listing");

  // Server recovers; the retry throttle must not be the thing that blocks recovery.
  pagesDown = false;
  engine.sessionStartNotBefore = 0;
  const text = await engine.onWillSend("t-pages", "hello");
  assert.match(text, /^<hindsight_pages>/, "injection works once the listing succeeds");
});

test("engine: a failed retain backs off instead of hammering every turn", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  let attempts = 0;
  engine.ensureClient = async () => ({
    retain: async () => {
      attempts++;
      throw new Error("server down");
    },
  });
  engine.onDidReceive("t-backoff", "first reply");
  await engine.flush();
  assert.equal(attempts, 1, "one attempt on the first failure");

  // The next turn must NOT retry immediately — it is inside the backoff window.
  // (flush() is the quit path and deliberately bypasses the backoff, so drive the
  // normal turn path here instead.)
  engine.onDidReceive("t-backoff", "second reply");
  await engine.retainConversation("t-backoff");
  assert.equal(attempts, 1, "no retry while the backoff window is open");

  const st = engine.threadState("t-backoff");
  assert.ok(st.retainFailures >= 1, "the failure was counted");
  assert.ok(st.retainNotBefore > Date.now(), "a retry time was scheduled");
});

test("engine: flush retries a backed-off thread on quit (last chance to persist)", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  let attempts = 0;
  let fail = true;
  engine.ensureClient = async () => ({
    retain: async () => {
      attempts++;
      if (fail) throw new Error("server down");
    },
  });
  engine.onDidReceive("t-flush", "reply while server was down");
  await engine.flush();
  assert.equal(attempts, 1);

  // Quitting: the backoff must not swallow the write.
  fail = false;
  await engine.flush();
  assert.equal(attempts, 2, "flush bypassed the backoff for one final attempt");
  const st = engine.threadState("t-flush");
  assert.equal(st.retainFailures, 0, "success cleared the failure counter");
  assert.equal(st.retainedTurns, st.turns.length, "the transcript was persisted");
});

test("engine: the transcript is capped so retain cost stays linear", async () => {
  // strategy "conversation" REPLACES the document, so every retain re-sends the whole
  // transcript. Without a cap the request body grows without bound in a long thread.
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const cap = internals.constants.MAX_TRANSCRIPT_TURNS;
  const st = engine.threadState("t-cap");
  for (let i = 0; i < cap + 20; i++) engine.onToolUse("t-cap", `Used Bash cmd-${i}`);

  assert.equal(st.turns.length, cap, "in-memory window is capped");
  assert.equal(st.store.turns().length, cap, "the persisted JSONL is trimmed with it");
  assert.equal(st.turns.at(-1).content, `Used Bash cmd-${cap + 19}`, "the newest turn survives");
  assert.equal(st.turns[0].content, "Used Bash cmd-20", "the oldest turns were dropped");
});

test("engine: per-thread state is evicted once the cap is passed", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const cap = internals.constants.MAX_TRACKED_THREADS;
  for (let i = 0; i < cap + 10; i++) engine.threadState(`t-evict-${i}`);
  assert.ok(engine.threads.size <= cap, `thread map bounded (${engine.threads.size} <= ${cap})`);
  assert.ok(!engine.threads.has("t-evict-0"), "the oldest thread was evicted");
  assert.ok(engine.threads.has(`t-evict-${cap + 9}`), "the newest thread is retained");
});

test("engine: a dead server does not cost every message a full timeout", async () => {
  // Each failed injection attempt waits injectTimeoutMs before the message goes out.
  // Without a retry cap a permanently dead server taxes every message in the thread.
  const cfg = loadConfig({ autoSeed: false, injectTimeoutMs: 50 });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  // A client whose session start always rejects: no preamble can ever be built.
  engine.sessionStart = () => Promise.reject(new Error("server down"));
  const max = internals.constants.MAX_INJECT_ATTEMPTS;
  for (let i = 0; i < max; i++) assert.equal(await engine.onWillSend("t-dead", `msg ${i}`), `msg ${i}`);
  const st = engine.threadState("t-dead");
  assert.equal(st.injected, true, "injection is switched off after the attempt cap");

  // The next message must return immediately instead of waiting on another timeout.
  const started = Date.now();
  assert.equal(await engine.onWillSend("t-dead", "msg after cap"), "msg after cap");
  assert.ok(Date.now() - started < 40, "no timeout wait once injection gave up");
});

test("engine: a restart does not overwrite the conversation with only the new turns", async () => {
  // The conversation document uses strategy "conversation", which REPLACES the previous
  // content. If the transcript lived only in memory, the first retain after an Alma
  // restart would drop every pre-restart turn. The turns must therefore be on disk.
  const cfg = loadConfig({ autoSeed: false });
  const before = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  await before.sessionStart();
  await before.onWillSend("t-restart", "first question");
  before.onDidReceive("t-restart", "first answer");
  await before.flush();

  // A fresh engine over the same cache dir stands in for a restarted Alma.
  const after = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  await after.sessionStart();
  await after.onWillSend("t-restart", "second question");
  after.onDidReceive("t-restart", "second answer");
  await after.flush();

  const docs = mock.state.documents.filter((d) => d.id === "conversation:t-restart");
  const turns = docs.at(-1).content.split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    turns.map((t) => t.content),
    ["first question", "first answer", "second question", "second answer"],
    "pre-restart turns survive the post-restart retain",
  );
});

test("engine: a turn arriving during an in-flight retain is not lost", async () => {
  const cfg = loadConfig({ autoSeed: false });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  await engine.sessionStart();
  mock.state.delayMs = 150; // slow the retain round-trip
  engine.onDidReceive("t-race", "first reply");
  await new Promise((r) => setTimeout(r, 50)); // the first retain is now in flight
  mock.state.delayMs = 0;
  engine.onDidReceive("t-race", "second reply"); // coalesced into the in-flight retain
  await engine.flush();
  const docs = mock.state.documents.filter((d) => d.id === "conversation:t-race");
  assert.ok(docs.length >= 1);
  const finalDoc = docs.at(-1); // the last retain is the document's final server-side content
  const turns = finalDoc.content.split("\n").map((l) => JSON.parse(l));
  assert.ok(
    turns.some((t) => /second reply/.test(t.content)),
    "the turn that arrived mid-flight is in the final retained transcript",
  );
  assert.ok(turns.some((t) => /first reply/.test(t.content)));
});

test("engine: a slow server does not latch injection off for the thread", async () => {
  const cfg = loadConfig({ autoSeed: false, injectTimeoutMs: 100 });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  mock.state.delayMs = 400;
  const first = await engine.onWillSend("t-slow", "hello");
  assert.equal(first, "hello", "session start timed out: message sent untouched");
  mock.state.delayMs = 0; // the in-flight request still sleeps; later ones do not
  await new Promise((r) => setTimeout(r, 600)); // let the in-flight session start finish
  const second = await engine.onWillSend("t-slow", "hello again");
  assert.match(second, /^<hindsight_pages>/, "injection is retried on the next message");
});

test("engine: a failed git seed is retried on the next attempt", async () => {
  const cfg = loadConfig({ autoSeed: true });
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  let calls = 0;
  const failing = {
    listDocumentIds: async () => new Set(),
    retain: async () => {
      calls++;
      throw new Error("boom");
    },
  };
  await assert.rejects(engine.seedGitIfCold(failing));
  assert.equal(calls, 1);
  await assert.rejects(engine.seedGitIfCold(failing));
  assert.equal(calls, 2, "the seed guard resets on failure so the next event retries");
});

test("engine: retain is idempotent per exchange (one document per thread)", async () => {
  const cfg = loadConfig();
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  engine.onDidReceive("t-once", "first reply");
  engine.onDidReceive("t-once", "second reply"); // in-flight: coalesced, not duplicated
  await engine.flush();
  const docs = mock.state.documents.filter((d) => d.id === "conversation:t-once");
  assert.equal(docs.length, 1);
});

// ---------------------------------------------------------------------------
// client operations
// ---------------------------------------------------------------------------

test("client: retain posts the exact Pi-plugin body shape", async () => {
  const client = new HindsightClient({
    apiUrl: mock.url,
    apiToken: "test-token",
    bank: "req-shape",
    logger: silentLogger(),
  });
  await client.retain("content", "ctx", "doc-1", ["a"], "document", { timestamp: "2026-01-01T00:00:00Z" });
  const req = mock.requests.find((r) => r.path === "/v1/default/banks/req-shape/memories");
  assert.ok(req);
  assert.equal(req.body.async, true);
  assert.equal(req.body.items[0].document_id, "doc-1");
  assert.equal(req.body.items[0].strategy, "document");
  assert.deepEqual(req.body.items[0].tags, ["a"]);
  assert.equal(req.body.items[0].timestamp, "2026-01-01T00:00:00Z");
});

test("client: recall and reflect", async () => {
  const client = new HindsightClient({ apiUrl: mock.url, apiToken: "test-token", bank: "rr", logger: silentLogger() });
  const observations = await client.recallObservations("login");
  assert.match(observations[0], /config loader/);
  const text = await client.reflect("why is routing per-repo?", { budget: "mid", timeoutMs: 5000 });
  assert.match(text, /bank template resolves per repository/);
});

test("client: a 429 on recall is retried instead of silently returning nothing", async () => {
  const client = new HindsightClient({ apiUrl: mock.url, apiToken: "test-token", bank: "rl429", logger: silentLogger() });
  mock.state.failNext = { status: 429, headers: { "retry-after": "0" } };
  const observations = await client.recallObservations("login");
  assert.ok(observations.length > 0, "the retried request answered");
  const recalls = mock.requests.filter((r) => r.path.endsWith("/memories/recall") && r.path.includes("rl429"));
  assert.equal(recalls.length, 2, "one failed attempt, one retry");
});

test("client: a 401 replays once with a refreshed token", async () => {
  let calls = 0;
  const client = new HindsightClient({
    apiUrl: mock.url,
    apiToken: "old-token",
    bank: "rl401",
    logger: silentLogger(),
    tokenProvider: () => {
      calls++;
      return "new-token";
    },
  });
  mock.state.failNext = { status: 401 };
  const observations = await client.recallObservations("login");
  assert.ok(observations.length > 0, "the replayed request answered");
  assert.equal(client.token, "new-token", "credential swapped after the 401");
  assert.equal(calls, 1);
  const recalls = mock.requests.filter((r) => r.path.endsWith("/memories/recall") && r.path.includes("rl401"));
  assert.equal(recalls.length, 2, "the request was sent exactly twice");
});

test("client: recallTags narrow recall and reflect (tagFilter)", async () => {
  const client = new HindsightClient({
    apiUrl: mock.url,
    apiToken: "test-token",
    bank: "tagfilter",
    logger: silentLogger(),
    recallTags: ["project:x"],
    recallTagsMatch: "all_strict",
  });
  await client.recallObservations("anything");
  const recallReq = mock.requests.filter((r) => r.path.endsWith("/memories/recall") && r.path.includes("tagfilter")).at(-1);
  assert.deepEqual(recallReq.body.tags, ["project:x"], "recall body carries the tag filter");
  assert.equal(recallReq.body.tags_match, "all_strict");
  assert.equal(recallReq.body.query, "anything", "query still wins over the filter");
  await client.reflect("why", { budget: "mid", timeoutMs: 5000 });
  const reflectReq = mock.requests.filter((r) => r.path.endsWith("/reflect") && r.path.includes("tagfilter")).at(-1);
  assert.deepEqual(reflectReq.body.tags, ["project:x"], "reflect body carries the tag filter");
});

test("retain stamp: gitProject resolver, reserved prefixes rejected, metadata templates", async () => {
  const cfg = loadConfig({
    retainTags: ["project:{gitProject}", "source:evil", "harness:evil", "env:{branch}"],
    retainMetadata: { team: "platform" },
  });
  const stamp = await buildRetainStamp(cfg, { directory: fakeGit.repo, harness: "alma", bankId: "b1", sessionId: "s1" });
  assert.ok(stamp.tags.includes("project:myrepo"), "{gitProject} resolves via gitProjectName");
  assert.ok(!stamp.tags.some((t) => t.startsWith("source:")), "reserved source: entries dropped");
  assert.ok(!stamp.tags.some((t) => t.startsWith("harness:")), "reserved harness: entries dropped");
  assert.ok(stamp.tags.includes("env:detached"), "{branch} resolves (fake git HEAD is detached)");
  assert.equal(stamp.metadata.branch, "detached");
  assert.equal(stamp.metadata.team, "platform");
  assert.equal(stamp.context, undefined, "no configured retainContext: callers fall back to the built-in");
  assert.ok(
    internals.constants.RETAIN_CONTEXT.includes("conversation between the user and you"),
    "default context names both speakers (official Pi text)",
  );
});

test("retain stamp: configured retainContext and recall tags via config", async () => {
  const cfg = loadConfig({ retainContext: "session in {gitProject}" });
  const stamp = await buildRetainStamp(cfg, { directory: fakeGit.repo, harness: "alma", bankId: "b", sessionId: "s" });
  assert.equal(stamp.context, "session in myrepo");
  assert.deepEqual(cfg.recallTags, []);
  assert.equal(cfg.recallTagsMatch, "any");
  assert.equal(cfg.injectQueryMaxChars, 4000);
});

test("cron: expandCronHash expands H fields deterministically", () => {
  const a = internals.expandCronHash("H * * * *", "seed");
  assert.match(a, /^\d+ \* \* \* \*$/);
  assert.equal(a, internals.expandCronHash("H * * * *", "seed"), "deterministic per seed");
  assert.notEqual(a, internals.expandCronHash("H * * * *", "other"), "varies per seed");
  assert.equal(internals.expandCronHash("*/5 * * * *", "seed"), "*/5 * * * *", "non-hashed crons pass through");
});

test("client: captureInitiative expands the hashed cron trigger", async () => {
  const client = new HindsightClient({ apiUrl: mock.url, apiToken: "test-token", bank: "ci2", logger: silentLogger() });
  await client.captureInitiative({ title: "Cron test", summary: "x" });
  const create = mock.state.createdPages.at(-1);
  assert.ok(create, "page created");
  assert.match(create.trigger.refresh_cron, /^\d+ \* \* \* \*$/, "the H minute field was expanded client-side");
});

test("documentIdFor: shared id for ASCII, hashed suffix for non-ASCII", () => {
  assert.equal(documentIdFor("Login hardening"), "login-hardening");
  const nonAscii = documentIdFor("登录加固");
  assert.match(nonAscii, /^doc--[0-9a-f]{64}$/);
  assert.equal(nonAscii, documentIdFor("登录加固"), "stable");
  assert.notEqual(nonAscii, documentIdFor("登录加固2"));
});

test("turn store: append/read/cursor roundtrip, torn tail tolerated, age cleanup", () => {
  const dir = mkdtempSync(join(tmpdir(), "alma-hs-store-"));
  const store = new FileTurnStore("thread/with spaces&specials", { dir });
  store.append({ role: "user", content: "hi", timestamp: "2026-01-01T00:00:00Z" });
  store.append({ role: "assistant", content: "hello", timestamp: "2026-01-01T00:00:01Z" });
  appendFileSync(store.file, '{"role":"user","content":"tor', "utf8"); // torn tail line
  const turns = store.turns();
  assert.equal(turns.length, 2, "the torn tail line is dropped, the rest kept");
  assert.equal(store.retainedCount(), 0);
  store.markRetained(2);
  assert.equal(store.retainedCount(), 2);
  FileTurnStore.cleanup(24 * 60 * 60 * 1000, dir); // 1 day: fresh files survive
  assert.equal(store.turns().length, 2, "fresh files are not cleaned");
  FileTurnStore.cleanup(0, dir); // everything is older than 0ms
  assert.equal(store.turns().length, 0, "stale files are cleaned");
});

test("client: captureInitiative creates a page and retains the marker", async () => {
  const client = new HindsightClient({ apiUrl: mock.url, apiToken: "test-token", bank: "ci", logger: silentLogger() });
  const result = await client.captureInitiative({ title: "Login hardening", summary: "Rotate refresh tokens on reuse." });
  assert.equal(result.action, "created");
  assert.match(result.page_id, /^kp-created-/);
  const create = mock.state.createdPages.at(-1);
  assert.equal(create.name, "Login hardening");
  assert.equal(create.parent_id, "folder-initiatives");
  assert.ok(create.source_query.includes("Login hardening"));
  const marker = mock.state.documents.find((d) => d.id.startsWith("initiative-marker-"));
  assert.ok(marker, "initiative marker retained");
  assert.equal(marker.strategy, "document");
});

test("client: pages search / list / read", async () => {
  const client = new HindsightClient({ apiUrl: mock.url, apiToken: "test-token", bank: "pg", logger: silentLogger() });
  const hits = await client.searchPages("components");
  assert.equal(hits[0].id, "kp-architecture");
  const pages = (await client.listPages()).items;
  assert.ok(pages.some((p) => p.name === "Component map"));
  const page = await client.getPage("kp-architecture");
  assert.match(page.body, /config loader/);
});

// ---------------------------------------------------------------------------
// tool specs
// ---------------------------------------------------------------------------

test("tools: nine specs, sync_status answers on the seeded bank", async () => {
  const cfg = loadConfig();
  const engine = new MemoryEngine({ cfg, cwd: fakeGit.repo, logger: silentLogger() });
  const specs = toolSpecs(engine);
  assert.deepEqual(
    specs.map((s) => s.name),
    [
      "hindsight_sync_status",
      "hindsight_diagnose",
      "hindsight_search_pages",
      "hindsight_list_pages",
      "hindsight_read_page",
      "hindsight_reflect",
      "hindsight_recall",
      "hindsight_capture_initiative",
      "hindsight_ingest_document",
    ],
  );
  const status = await specs.find((s) => s.name === "hindsight_sync_status").handler({});
  assert.equal(status.bank, "coding-agent::myrepo");
  assert.equal(status.gitlog_seed, true);
  assert.equal(status.synced, true);
});

test("tools: writeTools=false drops only the write tools", () => {
  const engine = new MemoryEngine({ cfg: loadConfig(), cwd: fakeGit.repo, logger: silentLogger() });
  const names = toolSpecs(engine, { writeTools: false }).map((s) => s.name);
  assert.ok(!names.includes("hindsight_capture_initiative"));
  assert.ok(!names.includes("hindsight_ingest_document"));
  assert.ok(names.includes("hindsight_search_pages"));
});

// ---------------------------------------------------------------------------
// bin/alma-hindsight.js end-to-end (child process)
// ---------------------------------------------------------------------------

function runBin(args, { input, cwd } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(ROOT, "bin", "alma-hindsight.js"), ...args], {
      cwd: cwd ?? fakeGit.repo,
      env: {
        ...process.env,
        HINDSIGHT_CONFIG: cfgPath,
        HINDSIGHT_API_URL: mock.url,
        HINDSIGHT_API_TOKEN: "test-token",
        ALMA_HINDSIGHT_CACHE_DIR: turnsDir, // isolate the hook-mode turn store per test run
        PATH: fakeGit.pathPrefix + process.env.PATH,
    HINDSIGHT_GIT_SCRIPT: fakeGit.gitScript,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, out, err }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

test("cli: status reports the resolved bank and sync state", async () => {
  const { code, out } = await runBin(["status"]);
  assert.equal(code, 0, out);
  const parsed = JSON.parse(out);
  assert.equal(parsed.bank, "coding-agent::myrepo");
  assert.equal(parsed.gitlog_seed, true);
  assert.equal(parsed.synced, true);
});

test("cli: multi-word recall and pages-search queries are not truncated", async () => {
  const recall = await runBin(["recall", "config", "loader"]);
  assert.equal(recall.code, 0, recall.out);
  assert.match(recall.out, /\[q=config loader\]/, "the full unquoted query reached the server");
  const search = await runBin(["pages", "search", "component", "map"]);
  assert.equal(search.code, 0, search.out);
  assert.match(search.out, /\[q=component map\]/);
});

test("cli: recall command prints observations", async () => {
  const { code, out } = await runBin(["recall", "config loader"]);
  assert.equal(code, 0, out);
  assert.match(out, /config loader/);
});

// ---------------------------------------------------------------------------
// mcp/hindsight-mcp.js end-to-end (child process, NDJSON JSON-RPC)
// ---------------------------------------------------------------------------

test("mcp: initialize + tools/list + tools/call", async () => {
  const child = spawn(process.execPath, [join(ROOT, "mcp", "hindsight-mcp.js")], {
    cwd: fakeGit.repo,
    env: { ...process.env, HINDSIGHT_CONFIG: cfgPath, HINDSIGHT_API_URL: mock.url, HINDSIGHT_API_TOKEN: "test-token", PATH: fakeGit.pathPrefix + process.env.PATH, HINDSIGHT_GIT_SCRIPT: fakeGit.gitScript },
  });
  const lines = [];
  let stderr = "";
  child.stdout.on("data", (c) => lines.push(...String(c).split("\n").filter(Boolean)));
  child.stderr.on("data", (c) => (stderr += c));
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const waitFor = (predicate, timeoutMs = 10_000) =>
    new Promise((resolvePromise, rejectPromise) => {
      const started = Date.now();
      const tick = () => {
        const hit = lines.map((l) => JSON.parse(l)).find(predicate);
        if (hit) return resolvePromise(hit);
        if (Date.now() - started > timeoutMs) return rejectPromise(new Error(`timeout; stderr: ${stderr}; lines: ${lines.join(" | ")}`));
        setTimeout(tick, 50);
      };
      tick();
    });

  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    const init = await waitFor((m) => m.id === 1);
    assert.equal(init.result.protocolVersion, "2025-03-26", "the server echoes the requested protocol version");
    assert.ok(init.result.capabilities.tools);

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await waitFor((m) => m.id === 2);
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("hindsight_search_pages"));
    assert.ok(names.includes("hindsight_reflect"));
    assert.ok(names.includes("hindsight_capture_initiative"));

    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hindsight_search_pages", arguments: { query: "components" } } });
    const call = await waitFor((m) => m.id === 3);
    const payload = JSON.parse(call.result.content[0].text);
    assert.equal(payload.pages[0].page, "Component map");

    // Malformed frames must be rejected without killing the server.
    child.stdin.write(`${JSON.stringify([1, 2, 3])}\n`); // valid JSON, not a JSON-RPC object
    child.stdin.write(`{"jsonrpc":"2.0","id":{"bad":1},"method":"ping"}\n`); // object id
    child.stdin.write(`{"jsonrpc":"2.0","id":4,"method":""}\n`); // empty method
    const badId = await waitFor((m) => m.error?.code === -32600);
    assert.match(badId.error.message, /id must be a string/);

    // The server is still alive and serving.
    send({ jsonrpc: "2.0", id: 5, method: "ping" });
    const pong = await waitFor((m) => m.id === 5);
    assert.deepEqual(pong.result, {}, "the server survived the malformed frames");
  } finally {
    child.stdin.end();
    child.kill();
  }
});

// ---------------------------------------------------------------------------

function silentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}
