#!/usr/bin/env node
// mcp/hindsight-mcp.js — minimal MCP stdio server exposing the Hindsight tools.
//
// Use when the Alma build cannot register in-process tools (context.tools is not
// part of the verified Alma surface): add this as an MCP server and the agent
// gains hindsight_search_pages / list / read / reflect / capture_initiative /
// ingest_document / recall / sync_status / diagnose.
//
// Protocol: JSON-RPC 2.0 over stdio, newline-delimited (MCP "stdio" transport).
// No SDK dependency — initialize / tools/list / tools/call / ping are implemented
// by hand so the file stays dependency-free like plugin/main.js.
//
// Run from the project directory you want memory for (the bank is resolved from
// process.cwd()), e.g. in an MCP server config:
//   { "mcpServers": { "hindsight": {
//       "command": "node",
//       "args": ["~/.config/alma/plugins/alma-hindsight/mcp/hindsight-mcp.js"],
//       "cwd": "<your project directory>" } } }

import readline from "node:readline";
import { internals } from "../plugin/main.js";

const { loadConfig, MemoryEngine, toolSpecs, constants } = internals;
const VERSION = constants.USER_AGENT.split("/")[1] ?? "0.0.0"; // single source of truth

const PROTOCOL_VERSION = "2024-11-05";
const log = (...args) => process.stderr.write(`[hindsight-mcp] ${args.join(" ")}\n`);

const cfg = loadConfig();
if (cfg.disabled) {
  log(cfg.disabledReason || "disabled by config — server exits");
  process.exit(1);
}
const engine = new MemoryEngine({ cfg, cwd: process.cwd(), logger: { debug() {}, info: log, warn: log, error: log } });
const specs = toolSpecs(engine);
const handlers = new Map(specs.map((s) => [s.name, s]));

// One JSON-RPC message must not exceed what a client will buffer. getPage returns a
// whole page body; without a ceiling a single call could emit hundreds of KB.
const MAX_RESPONSE_CHARS = 400_000;

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch (e) {
    // The client closed the pipe (EPIPE) or the write failed. Dying here would take
    // down the whole MCP server for one bad frame; log and keep serving.
    log(`stdout write failed: ${e?.message ?? e}`);
  }
}

function result(id, value) {
  let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length > MAX_RESPONSE_CHARS) {
    // Truncating JSON would produce something unparseable, so return a JSON envelope
    // that is valid and says what happened.
    const head = text.slice(0, MAX_RESPONSE_CHARS);
    text = JSON.stringify({
      truncated: true,
      original_chars: text.length,
      note: "response exceeded the MCP frame limit; request a narrower scope (e.g. a single page id)",
      head,
    });
    log(`response truncated at ${MAX_RESPONSE_CHARS} chars`);
  }
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function dispatch(msg) {
  if (!msg || typeof msg !== "object") {
    log("ignoring a non-object JSON-RPC frame");
    return;
  }
  const { id, method, params } = msg;
  // JSON-RPC 2.0 allows only string / number / null ids. Echoing back an object or an
  // array produces a response the client cannot correlate with its request.
  if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") {
    error(null, -32600, "invalid request: id must be a string, a number or null");
    return;
  }
  if (typeof method !== "string" || !method) {
    if (id !== undefined) error(id, -32600, "invalid request: method must be a non-empty string");
    return;
  }
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        // Echo the client's requested protocol version when it names one (MCP version
        // negotiation): a client speaking a newer revision still gets its version back
        // instead of a hardcoded older one.
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "alma-hindsight-mcp", version: VERSION },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: specs.map((s) => ({
          name: s.name,
          description: s.description,
          inputSchema: s.inputSchema,
          ...(s.annotations ? { annotations: s.annotations } : {}),
        })),
      },
    });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const spec = handlers.get(name);
    if (!spec) return error(id, -32602, `unknown tool: ${name}`);
    try {
      const value = await spec.handler(params?.arguments ?? {});
      return result(id, value);
    } catch (e) {
      const text = e?.message ?? String(e);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ error: text }) }], isError: true } });
      return;
    }
  }
  if (id !== undefined) return error(id, -32601, `method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    log(`unparseable line: ${text.slice(0, 100)}`);
    return;
  }
  Promise.resolve(dispatch(msg)).catch((e) => {
    log(`dispatch failed: ${e?.message ?? e}`);
    // `msg` may be null/array/number here (the frame only has to be valid JSON), so
    // reading msg.id unguarded threw a TypeError from inside the catch handler.
    const id = msg && typeof msg === "object" ? msg.id : undefined;
    if (id !== undefined && id !== null) error(id, -32603, "internal error");
  });
});
rl.on("close", () => {
  // Await the flush (it is internally time-bounded) before exiting: a bare
  // process.exit(0) here killed any in-flight write-back the moment stdin closed.
  engine
    .flush()
    .catch(() => {})
    .finally(() => process.exit(0));
});

log(`ready — bank resolves from ${process.cwd()}; ${specs.length} tools`);
