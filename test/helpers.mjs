// test/helpers.mjs — offline test infrastructure: a mock Hindsight API server
// (same routes as the real one) and a fake `git` binary, so the whole suite runs
// without network access or a real git checkout.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

/** Start a mock Hindsight API. Records every request; answers the routes the plugin uses. */
export async function startMockServer() {
  const requests = [];
  const state = {
    documents: [], // {id, tags}
    operations: [],
    failNext: null, // { status, headers?, body? } — injected for the NEXT request only
    delayMs: 0, // artificial latency for every route (timeout/retry tests)
    pages: {
      roots: [
        {
          kind: "folder",
          id: "folder-initiatives",
          name: "Initiatives",
          children: [],
        },
        {
          kind: "page",
          id: "kp-architecture",
          name: "Component map",
          description: "Main components and their responsibilities.",
        },
      ],
    },
    recall: [{ text: "The config loader reads ~/.hindsight/coding-agent.json.", proof_count: 3 }],
    reflectText: "Root cause: the bank template resolves per repository.",
    createdPages: [],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        body = null;
      }
      const url = new URL(req.url, "http://127.0.0.1");
      const entry = { method: req.method, path: url.pathname, query: url.searchParams, body };
      requests.push(entry);
      if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
      const json = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (state.failNext) {
        const { status, headers = {}, body: failBody } = state.failNext;
        state.failNext = null;
        res.writeHead(status, headers);
        res.end(typeof failBody === "string" ? failBody : JSON.stringify(failBody ?? { detail: "injected failure" }));
        return;
      }

      if (url.pathname === "/v1/version") return json(200, { api_version: "0.9.0" });

      const bankMatch = url.pathname.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/);
      if (!bankMatch) return json(404, { detail: "not found" });
      const [, bank, sub = ""] = bankMatch;
      state.lastBank = bank;

      if (req.method === "GET" && sub === "/config") return json(200, { overrides: {} });
      if (req.method === "POST" && sub === "/import") {
        state.imports = state.imports ?? [];
        state.imports.push(body);
        return json(200, { ok: true });
      }
      if (req.method === "POST" && sub === "/memories") {
        const operationId = `op-${requests.length}`;
        state.operations.push({ id: operationId, status: "completed" });
        for (const item of body?.items ?? []) {
          state.documents.push({
            bank, // the real API scopes documents per bank; keep the mock honest
            id: item.document_id,
            tags: item.tags ?? [],
            strategy: item.strategy,
            content: item.content,
            timestamp: item.timestamp,
            metadata: item.metadata,
          });
        }
        return json(200, { operation_id: operationId });
      }
      if (req.method === "POST" && sub === "/memories/recall") {
        // Echo the query back so tests can assert what reached the server.
        return json(200, { results: state.recall.map((r) => ({ ...r, text: `${r.text} [q=${body?.query}]` })) });
      }
      if (req.method === "POST" && sub === "/reflect") {
        state.reflectQueries = state.reflectQueries ?? [];
        state.reflectQueries.push(body);
        return json(200, { text: state.reflectText });
      }
      if (req.method === "GET" && sub === "/operations") {
        return json(200, { operations: state.operations });
      }
      if (req.method === "GET" && sub.startsWith("/documents")) {
        const tags = url.searchParams.get("tags");
        // Documents live per bank in the real API: a bank-scoped filter is what keeps
        // one test's seeded gitlog from making another test's bank look warm.
        const inBank = state.documents.filter((d) => d.bank === undefined || d.bank === bank);
        const items = tags ? inBank.filter((d) => d.tags.includes(tags)) : inBank;
        return json(200, { items, total: items.length });
      }
      if (sub === "/pages/tree" || sub.startsWith("/pages/tree")) {
        return json(200, { roots: state.pages.roots });
      }
      if (sub === "/pages/search") {
        return json(200, {
          results: [
            { id: "kp-architecture", name: "Component map", snippet: `The config loader reads… [q=${url.searchParams.get("q")}]`, score: 1.5 },
          ],
        });
      }
      if (req.method === "POST" && sub === "/pages/folders") {
        return json(200, { id: `folder-${body?.name ?? "x"}` });
      }
      if (req.method === "POST" && sub === "/pages") {
        const pageId = `kp-created-${state.createdPages.length}`;
        state.createdPages.push({ id: pageId, ...body });
        return json(200, { page_id: pageId });
      }
      const pageMatch = sub.match(/^\/pages\/(.+)$/);
      if (req.method === "GET" && pageMatch && !pageMatch[1].startsWith("search")) {
        return json(200, { id: pageMatch[1], name: "Component map", body: "# Component map\nThe config loader…" });
      }
      return json(404, { detail: "not found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    requests,
    state,
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Fake `git` covering exactly the subcommands the plugin uses, backed by a
 * fixture with 3 commits. Returns { binDir, repo } — prepend binDir to PATH.
 *
 * The record output embeds REAL control bytes (US=0x1f, RS=0x1e) via JS string
 * interpolation, so `printf '%s'` emits them verbatim — no escape-sequence
 * ambiguity between the shell and printf. The format cases are CONTAINS
 * matches (*%h*) rather than suffix matches: the plugin's real GITLOG_FORMAT
 * ends with the record separator, so a `*%h)` suffix pattern never matches and
 * `git log` silently returns an empty string (that was the seed test's root
 * cause). `-n` is honoured so deepenLimit is observable.
 */
export function makeFakeGit(repoName = "myrepo") {
  const US = "\x1f";
  const RS = "\x1e";
  const dir = mkdtempSync(join(tmpdir(), "alma-hindsight-test-"));
  // The bank name comes from the repo folder, so a per-test repo name isolates a
  // test from the docs other tests' background seeds wrote into the shared mock.
  const repo = join(dir, repoName);
  const binDir = join(dir, "bin");
  mkdirSync(repo, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const script = `#!/bin/sh
# fake git for offline alma-hindsight tests
repo=${JSON.stringify(repo)}
if [ "$1" = "-C" ]; then shift 2; fi
cmd="$1"; shift
case "$cmd" in
  rev-parse)
    case "$1" in
      --show-toplevel) printf '%s\\n' "$repo" ;;
      --git-common-dir) printf '.git\\n' ;;
      --absolute-git-common-dir) printf '%s/.git\\n' "$repo" ;;
      HEAD) printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' ;;
      *) printf 'HEAD\\n' ;;
    esac ;;
  rev-list) printf '3\\n' ;;
  symbolic-ref) exit 1 ;; # HEAD is detached in the fixture; gitBranch falls back to the SHA
  log)
    fmt=""
    n=""
    for a in "$@"; do
      case "$a" in
        --format=*) fmt="$a" ;;
        -n) : ;;
        [0-9]*) n="$a" ;;
      esac
    done
    case "$fmt" in
      *%aI*) printf '2026-11-29T10:00:00+08:00\\n' ;;
      *%H*)
        i=0
        for sha in 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 3333333333333333333333333333333333333333; do
          i=$((i+1))
          if [ -n "$n" ] && [ "$i" -gt "$n" ]; then break; fi
          printf '%s\\n' "$sha"
        done
        ;;
      *%h*)
        i=0
        for rec in '1111111${US}2026-11-20${US}Alice${US}feat: first feature${US}${RS}' '2222222${US}2026-11-25${US}Bob${US}fix: second fix${US}Body of second.${RS}' '3333333${US}2026-11-29${US}Carol${US}chore: third change${US}${RS}'; do
          i=$((i+1))
          if [ -n "$n" ] && [ "$i" -gt "$n" ]; then break; fi
          printf '%s' "$rec"
        done
        ;;
    esac ;;
  show)
    case "$1" in
      -s)
        printf '1111111111111111111111111111111111111111${US}Alice${US}alice@example.com${US}2026-11-20T10:00:00+08:00${US}2026-11-20T10:00:00+08:00${US}feat: first feature${US}First body.\\n' ;;
      --format=)
        printf -- '--- a/f.js\\n+++ b/f.js\\n@@ -1 +1 @@\\n-old\\n+new\\n' ;;
    esac ;;
  *) exit 1 ;;
esac
`;
  const gitPath = join(binDir, "git");
  writeFileSync(gitPath, script);
  chmodSync(gitPath, 0o755);
  return {
    binDir,
    repo,
    // HINDSIGHT_GIT_SCRIPT runs this stub through `sh` — the only portable way to
    // stand in for git, since Windows has no extensionless-executable lookup and
    // Node 24 refuses to execFile a .cmd without a shell.
    gitScript: gitPath,
    /** PATH prefix that makes the fake git win over the real one. */
    pathPrefix: process.platform === "win32" ? `${binDir};` : `${binDir}:`,
    async cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Write a temp Hindsight config pointing at the mock server; returns its path. */
export function writeTempConfig(mockUrl, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "alma-hindsight-cfg-"));
  const path = join(dir, "coding-agent.json");
  writeFileSync(
    path,
    JSON.stringify({ apiUrl: mockUrl, apiToken: "test-token", seedLimit: 5, deepenLimit: 2, ...overrides }, null, 2),
  );
  return path;
}
