#!/usr/bin/env node
// scripts/install.mjs — install alma-hindsight into Alma's plugin directory.
//
//   node scripts/install.mjs               copy the plugin into ~/.config/alma/plugins/alma-hindsight/
//   node scripts/install.mjs --uninstall   remove it, and strip any legacy file-hook entries
//
// Chat memory runs IN-PROCESS through Alma's plugin event system (plugin/main.js).
// There is no file-hook path any more: a hooks.json entry would only spawn an extra
// process per event and keep a second, competing transcript cursor. The --uninstall
// path still cleans hooks.json, because installs made before this change left
// entries there and a dead hook fails on every chat turn until it is removed.
//
// Env overrides: ALMA_CONFIG_DIR (default ~/.config/alma), HINDSIGHT_CONFIG.
// Alma discovers plugins from its plugins dir after restart (or enable it in
// Settings > Plugins). REST install is also possible (see README).

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
// fileURLToPath, NOT new URL(...).pathname: on Windows a pathname keeps a leading
// "/" and percent-encoded characters (spaces → %20), which resolve() cannot repair.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const almaConfig = process.env.ALMA_CONFIG_DIR || join(homedir(), ".config", "alma");
const pluginDir = join(almaConfig, "plugins", "alma-hindsight");
const hooksPath = join(almaConfig, "hooks.json");

/** Remove every hooks.json entry whose command points at this plugin. */
function stripLegacyHooks() {
  if (!existsSync(hooksPath)) return;
  try {
    const existing = JSON.parse(readFileSync(hooksPath, "utf8"));
    let changed = false;
    const hooks = existing.hooks && typeof existing.hooks === "object" ? existing.hooks : null;
    if (hooks) {
      for (const event of Object.keys(hooks)) {
        const list = hooks[event];
        if (!Array.isArray(list)) continue;
        // Filter at the HOOK level, not the entry level: an older --hooks install merged
        // our command INTO a pre-existing entry, so that entry's foreign hooks survive.
        const kept = list
          .map((e) =>
            e && typeof e === "object" && Array.isArray(e.hooks)
              ? { ...e, hooks: e.hooks.filter((h) => !String(h?.command ?? "").includes("alma-hindsight")) }
              : e,
          )
          .filter((e) => !(e && typeof e === "object" && Array.isArray(e.hooks) && e.hooks.length === 0));
        if (kept.length === list.length && kept.every((e, i) => e === list[i])) continue;
        changed = true;
        if (kept.length) hooks[event] = kept;
        else delete hooks[event];
      }
      if (changed && Object.keys(hooks).length === 0) delete existing.hooks;
    }
    if (changed) {
      writeFileSync(hooksPath, `${JSON.stringify(existing, null, 2)}\n`);
      console.log(`removed legacy alma-hindsight hooks from ${hooksPath}`);
    }
  } catch (e) {
    console.error(`left ${hooksPath} untouched (${e.message})`);
  }
}

if (args.includes("--uninstall")) {
  if (existsSync(pluginDir)) {
    rmSync(pluginDir, { recursive: true, force: true });
    console.log(`removed ${pluginDir}`);
  } else {
    console.log(`nothing to remove at ${pluginDir}`);
  }
  stripLegacyHooks();
  process.exit(0);
}

mkdirSync(pluginDir, { recursive: true });
for (const dir of ["plugin", "bin", "mcp"]) {
  cpSync(join(root, dir), join(pluginDir, dir), { recursive: true });
}
// Alma only discovers a plugin when <plugins>/<id>/manifest.json exists — the manifest
// must sit at the plugin ROOT, next to main.js. Copying plugin/ as a subdirectory (the
// Pi-plugin layout) leaves the plugin silently unloaded. Mirror both files to the root.
cpSync(join(root, "plugin", "manifest.json"), join(pluginDir, "manifest.json"));
cpSync(join(root, "plugin", "main.js"), join(pluginDir, "main.js"));
console.log(`installed alma-hindsight → ${pluginDir}`);
console.log(`  plugin entry : ${join(pluginDir, "main.js")}`);
console.log(`  manifest     : ${join(pluginDir, "manifest.json")}`);
console.log(`  CLI          : node ${join(pluginDir, "bin", "alma-hindsight.js")} status`);
console.log(`  MCP server   : node ${join(pluginDir, "mcp", "hindsight-mcp.js")}`);

// An install that still carries the old file hooks would double-write memory.
stripLegacyHooks();

console.log(`
next steps:
  1. restart Alma (or enable "Alma Hindsight Memory" in Settings > Plugins)
  2. verify: node ${join(pluginDir, "bin", "alma-hindsight.js")} status
  3. optional MCP tools: point an MCP client at
     node ${join(pluginDir, "mcp", "hindsight-mcp.js")} (cwd = your project)
`);
