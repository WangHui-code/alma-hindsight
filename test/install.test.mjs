// Offline tests for scripts/install.mjs — install, layout, uninstall and legacy-hook
// cleanup, all against a throwaway ALMA_CONFIG_DIR.
//
// Chat memory runs in-process (Alma's plugin event system), so the installer no longer
// writes hooks.json. It still STRIPS legacy alma-hindsight entries: installs made before
// that change left hooks behind, and a dead hook fails on every chat turn.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALLER = join(ROOT, "scripts", "install.mjs");

function runInstaller(args, env = {}) {
  return spawnSync(process.execPath, [INSTALLER, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function tempConfigDir() {
  return mkdtempSync(join(tmpdir(), "alma-inst-"));
}

/** A hooks.json shaped like an install from before the file-hook path was removed. */
function writeLegacyHooks(cfgDir, { withForeign = false } = {}) {
  const legacy = {
    command: `node "${join(cfgDir, "plugins", "alma-hindsight", "bin", "alma-hindsight.js")}" hook`,
    timeout: 30000,
    enabled: true,
  };
  const entry = { matcher: ".*", hooks: [legacy] };
  if (withForeign) entry.hooks.push({ command: "echo other-tool", timeout: 5000, enabled: true });
  writeFileSync(
    join(cfgDir, "hooks.json"),
    `${JSON.stringify({ hooks: { "chat.message.willSend": [entry] } }, null, 2)}\n`,
  );
}

test("install: copies the plugin to the root layout Alma actually loads", () => {
  const cfgDir = tempConfigDir();
  const r = runInstaller([], { ALMA_CONFIG_DIR: cfgDir });
  assert.equal(r.status, 0, r.stderr);
  const pluginDir = join(cfgDir, "plugins", "alma-hindsight");
  // Alma only scans <plugins>/<id>/manifest.json — a manifest left inside plugin/ is
  // silently ignored and the plugin never loads.
  assert.ok(existsSync(join(pluginDir, "manifest.json")), "manifest at the plugin root");
  assert.ok(existsSync(join(pluginDir, "main.js")), "main.js at the plugin root");
  assert.ok(existsSync(join(pluginDir, "plugin", "main.js")), "source tree copied too");
  assert.ok(existsSync(join(pluginDir, "bin", "alma-hindsight.js")), "CLI copied");
  assert.ok(existsSync(join(pluginDir, "mcp", "hindsight-mcp.js")), "MCP copied");
  assert.ok(!existsSync(join(pluginDir, "hooks")), "the file-hook payload is not installed any more");
  assert.ok(!existsSync(join(cfgDir, "hooks.json")), "install writes no hooks.json");
});

test("install: strips legacy alma-hindsight hooks left by an older install", () => {
  const cfgDir = tempConfigDir();
  mkdirSync(cfgDir, { recursive: true });
  writeLegacyHooks(cfgDir);
  const r = runInstaller([], { ALMA_CONFIG_DIR: cfgDir });
  assert.equal(r.status, 0, r.stderr);
  const after = existsSync(join(cfgDir, "hooks.json"))
    ? JSON.parse(readFileSync(join(cfgDir, "hooks.json"), "utf8"))
    : {};
  const ours = JSON.stringify(after).includes("alma-hindsight");
  assert.equal(ours, false, "no alma-hindsight command survives in hooks.json");
});

test("install: legacy cleanup keeps a foreign hook sharing the same entry", () => {
  const cfgDir = tempConfigDir();
  mkdirSync(cfgDir, { recursive: true });
  writeLegacyHooks(cfgDir, { withForeign: true });
  const r = runInstaller([], { ALMA_CONFIG_DIR: cfgDir });
  assert.equal(r.status, 0, r.stderr);
  const after = JSON.parse(readFileSync(join(cfgDir, "hooks.json"), "utf8"));
  const entry = after.hooks["chat.message.willSend"][0];
  assert.equal(entry.hooks.length, 1, "only the foreign hook remains");
  assert.equal(entry.hooks[0].command, "echo other-tool");
});

test("uninstall: removes the plugin directory and its legacy hooks", () => {
  const cfgDir = tempConfigDir();
  runInstaller([], { ALMA_CONFIG_DIR: cfgDir });
  writeLegacyHooks(cfgDir);
  const r = runInstaller(["--uninstall"], { ALMA_CONFIG_DIR: cfgDir });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(cfgDir, "plugins", "alma-hindsight")), "plugin directory removed");
  const after = JSON.parse(readFileSync(join(cfgDir, "hooks.json"), "utf8"));
  assert.equal(JSON.stringify(after).includes("alma-hindsight"), false, "hook entries stripped");
});

test("uninstall: leaves a hooks.json with no alma-hindsight entries untouched", () => {
  const cfgDir = tempConfigDir();
  runInstaller([], { ALMA_CONFIG_DIR: cfgDir });
  const foreign = { hooks: { "chat.message.willSend": [{ matcher: ".*", hooks: [{ command: "echo keep-me" }] }] } };
  writeFileSync(join(cfgDir, "hooks.json"), `${JSON.stringify(foreign, null, 2)}\n`);
  const r = runInstaller(["--uninstall"], { ALMA_CONFIG_DIR: cfgDir });
  assert.equal(r.status, 0, r.stderr);
  const after = JSON.parse(readFileSync(join(cfgDir, "hooks.json"), "utf8"));
  assert.equal(after.hooks["chat.message.willSend"][0].hooks[0].command, "echo keep-me");
});
