#!/usr/bin/env node
// alma-hindsight CLI.
//
//   alma-hindsight status                    resolved bank, pages, sync state
//   alma-hindsight recall "<query>"          raw memory recall (observations)
//   alma-hindsight reflect "<query>"         agentic synthesis over the bank
//   alma-hindsight pages list|search|read    pages tools
//   alma-hindsight retain --title T [--file F | --stdin]   ingest a document
//   alma-hindsight capture-initiative --title T --summary S [--page-id ID]
//   alma-hindsight seed [--repo DIR] [--limit N] [--deepen N]   manual git ingestion
//   alma-hindsight tools                     list tool specs (for the MCP bridge)
//
// Chat memory is handled in-process by plugin/main.js (Alma's event system), not by
// a file hook — see the note in hooks/README.md. This CLI is for humans and scripts.
//
// The Hindsight config (~/.hindsight/coding-agent.json) is shared with the Pi plugin.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { internals } from "../plugin/main.js";

const {
  loadConfig,
  MemoryEngine,
  toolSpecs,
  threadIdOf,
  cwdOf,
  primeThreadWorkspace,
  messageTextOf,
  toolDescriptionOf,
  stripHindsightBlocks,
  FileTurnStore,
  documentIdFor,
} = internals;

const ENGINE_FROM = "cwd"; // CLI resolves the engine against the current directory
// `retain --file` reads whatever it is given; a stray binary or a huge log would be
// POSTed verbatim. 1 MB is well past any document worth putting in a memory bank.
const MAX_CLI_DOCUMENT_CHARS = 1_000_000;

function makeEngine() {
  const cfg = loadConfig();
  if (cfg.disabled) {
    console.error(`alma-hindsight: ${cfg.disabledReason || "disabled by config"}`);
    process.exit(1);
  }
  return { cfg, engine: new MemoryEngine({ cfg, cwd: process.cwd(), logger: console }) };
}

function printJSON(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function readStdin() {
  try {
    return readFileSync(process.stdin.fd, "utf8");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// CLI commands
// ---------------------------------------------------------------------------

async function cmdStatus() {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  const specs = toolSpecs(engine);
  const spec = specs.find((s) => s.name === "hindsight_sync_status");
  const status = await spec.handler({});
  printJSON({ bank: client.bank, workspace: engine.cwd, ...status });
}

async function cmdRecall(query) {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  const observations = await client.recallObservations(query, { timeoutMs: engine.cfg.injectTimeoutMs });
  if (!observations.length) {
    console.log("(no observations in memory for this query)");
    return;
  }
  console.log(observations.map((t) => `- ${t}`).join("\n"));
}

async function cmdReflect(query) {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  const text = await client.reflect(query, {
    budget: engine.cfg.reflectBudget,
    timeoutMs: engine.cfg.reflectTimeoutMs,
  });
  console.log(text || "(empty reflect result)");
}

async function cmdPages(sub, arg) {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  if (sub === "list" || !sub) {
    printJSON(await client.listPages(engine.cfg.injectTimeoutMs));
  } else if (sub === "search") {
    if (!arg) throw new Error("usage: pages search <query>");
    printJSON(await client.searchPages(arg, { timeoutMs: engine.cfg.injectTimeoutMs }));
  } else if (sub === "read") {
    if (!arg) throw new Error("usage: pages read <page-id>");
    printJSON(await client.getPage(arg, engine.cfg.injectTimeoutMs));
  } else {
    throw new Error(`unknown pages subcommand: ${sub} (list | search | read)`);
  }
}

async function cmdRetain(args) {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  const title = args["--title"] ?? args["-t"];
  let content = args["--content"] ?? args["-c"];
  if (args["--stdin"]) content = await readStdin();
  else if (args["--file"]) content = readFileSync(args["--file"], "utf8");
  if (typeof title !== "string" || typeof content !== "string" || !title || !content) {
    // A flag whose value was swallowed (args["--content"] === true) lands here rather
    // than being sent to the API as a boolean.
    throw new Error("usage: retain --title <t> (--content <c> | --file <f> | --stdin)");
  }
  if (content.length > MAX_CLI_DOCUMENT_CHARS) {
    throw new Error(
      `refusing to ingest ${content.length} chars (limit ${MAX_CLI_DOCUMENT_CHARS}); split the document or raise MAX_CLI_DOCUMENT_CHARS`,
    );
  }
  const docId = documentIdFor(title);
  const stamp = await engine.retainStampFor("document");
  await client.retain(
    content,
    stamp.context ?? "ingested document (CLI)",
    docId,
    [...new Set([...stamp.tags, "source:upload", "harness:alma"])],
    "document",
    { metadata: { ...stamp.metadata, source: "upload", title } },
  );
  console.log(`retained as document ${docId} in bank ${client.bank}`);
}

async function cmdCaptureInitiative(args) {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  const title = args["--title"] ?? args["-t"];
  const summary = args["--summary"] ?? args["-s"];
  const pageId = args["--page-id"];
  if (!title || !summary) throw new Error("usage: capture-initiative --title <t> --summary <s> [--page-id <id>]");
  printJSON(await client.captureInitiative({ title, summary, pageId }));
}

async function cmdSeed(args) {
  const { engine } = makeEngine();
  const client = await engine.ensureClient();
  const repo = args["--repo"] ?? process.cwd();
  const rawLimit = args["--limit"] !== undefined ? Number(args["--limit"]) : engine.cfg.seedLimit;
  // `Number(x) || 300` would turn an explicit --limit 0 into 300; validate instead.
  // Cap it: --limit 999999 makes `git log` walk the entire history before the first POST.
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(10_000, Math.floor(rawLimit)) : engine.cfg.seedLimit;
  const rawDeepen = args["--deepen"] !== undefined ? Number(args["--deepen"]) : engine.cfg.deepenLimit;
  const deepen = Number.isFinite(rawDeepen) ? Math.min(1_000, Math.max(0, Math.floor(rawDeepen))) : engine.cfg.deepenLimit;
  const stamp = await engine.retainStampFor("git-seed");
  const n = await internals.seedGitLog(client, repo, { limit, logger: console, stamp });
  console.log(`gitlog seeded: ${n} commits as gitlog:${basename(repo)}`);
  if (deepen > 0) {
    const d = await internals.deepenRecentCommits(client, repo, { limit: deepen, logger: console, stamp });
    console.log(`deepened: ${d} commits with diffs`);
  }
}

async function cmdInject() {
  // Test aid: read a user message from stdin, print the injected version.
  const { engine } = makeEngine();
  const text = stripHindsightBlocks(await readStdin());
  const out = await engine.onWillSend("cli", text);
  process.stdout.write(out);
}

function cmdTools() {
  const { engine } = makeEngine();
  for (const spec of toolSpecs(engine)) {
    console.log(`- ${spec.name}${spec.annotations?.readOnlyHint ? " (read-only)" : ""}: ${spec.description.split("\n")[0]}`);
  }
}

function usage() {
  console.log(`alma-hindsight — Hindsight memory for Alma

usage:
  alma-hindsight status                                   bank, pages, sync state
  alma-hindsight recall "<query>"                         raw memory recall
  alma-hindsight reflect "<query>"                        agentic memory synthesis
  alma-hindsight pages [list|search <q>|read <id>]        pages tools
  alma-hindsight retain --title T (--content C|--file F|--stdin)
  alma-hindsight capture-initiative --title T --summary S [--page-id ID]
  alma-hindsight seed [--repo DIR] [--limit N] [--deepen N]
  alma-hindsight inject                                   stdin message → stdout injected message
  alma-hindsight tools                                    list available tools

config: ~/.hindsight/coding-agent.json (shared with the Pi plugin)`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

// recall/reflect/pages take free-text queries: join every non-flag argument so an
// unquoted multi-word query (alma-hindsight recall fix login) is not truncated to "fix".
const joinArgs = (...parts) =>
  parts
    .filter((p) => typeof p === "string" && p !== "" && !p.startsWith("--"))
    .join(" ")
    .trim();

const [command, sub, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue;
  const name = rest[i];
  const next = rest[i + 1];
  if (next === undefined) {
    args[name] = true;
  } else if (next.startsWith("--")) {
    // "--content --title x" means --content had no value. Report it as such instead of
    // storing `true`, which then reaches the API as a boolean body field.
    args[name] = true;
  } else {
    args[name] = next;
    i++; // consume the value so it is not mistaken for a positional argument
  }
}

try {
  switch (command) {
    case "status": await cmdStatus(); break;
    case "recall": await cmdRecall(joinArgs(sub, ...rest)); break;
    case "reflect": await cmdReflect(joinArgs(sub, ...rest)); break;
    case "pages": await cmdPages(sub, joinArgs(...rest)); break;
    case "retain": await cmdRetain(args); break;
    case "capture-initiative": await cmdCaptureInitiative(args); break;
    case "seed": await cmdSeed(args); break;
    case "inject": await cmdInject(); break;
    case "tools": await cmdTools(); break;
    default: usage(); process.exit(command ? 1 : 0);
  }
} catch (e) {
  console.error(`alma-hindsight: ${e?.message ?? e}`);
  process.exit(1);
}
