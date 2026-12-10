// Registers the native host with Zen (and Firefox), or removes it with --uninstall.
//
// Zen launches the host through a small shell script that calls node by its absolute
// path: browsers don't see the terminal's PATH (fnm, nvm…).
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOST_NAME = "claude_zen_bridge";
const EXTENSION_ID = "claude-for-zen@local";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostScript = join(root, "dist/host/host.cjs");
const mcpScript = join(root, "dist/mcp/server.cjs");
const bridgeDir = process.env.CLAUDE_ZEN_DIR ?? join(homedir(), ".claude-zen");
const launcher = join(bridgeDir, "claude-zen-host.sh");
const mcpLauncher = join(bridgeDir, "claude-zen-mcp.sh");
// Under fnm, process.execPath points to a temporary per-shell link: prefer fnm's
// "default" alias (follows `fnm default`), otherwise the real path of the current node.
const fnmDefault = join(process.env.FNM_DIR ?? join(homedir(), ".local/share/fnm"), "aliases/default/bin/node");
const node = process.env.CLAUDE_ZEN_NODE ?? (existsSync(fnmDefault) ? fnmDefault : realpathSync(process.execPath));

const home = homedir();
const dirs =
  platform() === "darwin"
    ? [
        join(home, "Library/Application Support/zen/NativeMessagingHosts"),
        join(home, "Library/Application Support/Mozilla/NativeMessagingHosts"),
      ]
    : [join(home, ".zen/native-messaging-hosts"), join(home, ".mozilla/native-messaging-hosts")];

if (process.argv.includes("--uninstall")) {
  for (const d of dirs) rmSync(join(d, `${HOST_NAME}.json`), { force: true });
  rmSync(launcher, { force: true });
  rmSync(mcpLauncher, { force: true });
  console.log("Native host uninstalled. On the Claude Code side: claude mcp remove zen -s user");
  process.exit(0);
}

if (!existsSync(hostScript)) {
  console.error(`Not found: ${hostScript}\nRun this first: npm run build`);
  process.exit(1);
}

mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
writeFileSync(launcher, `#!/bin/sh\nexec "${node}" "${hostScript}" "$@"\n`);
chmodSync(launcher, 0o755);
// MCP server launcher: the `claude mcp add` command then fits in a single short path.
writeFileSync(mcpLauncher, `#!/bin/sh\nexec "${node}" "${mcpScript}" "$@"\n`);
chmodSync(mcpLauncher, 0o755);

const manifest = {
  name: HOST_NAME,
  description: "Bridge between Claude Code and the Claude for Zen extension",
  path: launcher,
  type: "stdio",
  allowed_extensions: [EXTENSION_ID],
};
for (const d of dirs) {
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${HOST_NAME}.json`), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`✓ manifest written: ${join(d, `${HOST_NAME}.json`)}`);
}
console.log(`✓ native host launcher: ${launcher} (node: ${node})`);
console.log(`✓ MCP server launcher: ${mcpLauncher}`);
console.log(`
Next steps:
  1. Install the extension in Zen (see README: permanent .xpi or temporary about:debugging)
  2. Connect Claude Code (once):
     claude mcp add -s user zen ${mcpLauncher}
`);
