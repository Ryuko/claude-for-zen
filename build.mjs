// Builds the three pieces into dist/:
//   dist/extension/      -> to load into Zen (about:debugging) or to package
//   dist/host/host.cjs   -> native host (launched by Zen)
//   dist/mcp/server.cjs  -> MCP server (launched by Claude Code)
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

const watch = process.argv.includes("--watch");

rmSync("dist/extension", { recursive: true, force: true });
mkdirSync("dist/extension/icons", { recursive: true });
for (const f of ["manifest.json", "popup.html", "icons/icon.svg"]) {
  cpSync(`src/extension/${f}`, `dist/extension/${f}`);
}

const common = { bundle: true, logLevel: "info", sourcemap: false, legalComments: "none" };

const builds = [
  {
    ...common,
    entryPoints: {
      background: "src/extension/background.ts",
      content: "src/extension/content.ts",
      popup: "src/extension/popup.ts",
    },
    outdir: "dist/extension",
    format: "iife",
    platform: "browser",
    target: "firefox115",
  },
  {
    ...common,
    entryPoints: { "host/host": "src/host/host.ts", "mcp/server": "src/mcp/server.ts" },
    outdir: "dist",
    outExtension: { ".js": ".cjs" },
    format: "cjs",
    platform: "node",
    target: "node20",
  },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
