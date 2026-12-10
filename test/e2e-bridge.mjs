// End-to-end test of the bridge, without a browser:
//   MCP client (like Claude Code) -> dist/mcp/server.cjs -> socket -> dist/host/host.cjs -> fake extension
// Usage: npm run build && npm test
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(import.meta.dirname, "..");
const dir = process.env.CLAUDE_ZEN_TEST_DIR ?? mkdtempSync(join(tmpdir(), "claude-zen-test-"));
mkdirSync(dir, { recursive: true });
// path relative to cwd: avoids the ~104-character limit on Unix socket paths on macOS
const env = { ...process.env, CLAUDE_ZEN_DIR: dir, CLAUDE_ZEN_SOCKET: "bridge.sock" };

let failures = 0;
const check = (cond, label) => {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
};

// --------------------------------------------------------- fake extension
const host = spawn(process.execPath, [join(root, "dist/host/host.cjs")], { cwd: dir, env, stdio: ["pipe", "pipe", "inherit"] });
const fromHost = [];
let buf = Buffer.alloc(0);
const send = (msg) => {
  const json = Buffer.from(JSON.stringify(msg));
  const h = Buffer.alloc(4);
  h.writeUInt32LE(json.length);
  host.stdin.write(Buffer.concat([h, json]));
};
host.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString());
    buf = buf.subarray(4 + len);
    fromHost.push(msg);
    if (msg.kind !== "request") continue;
    // simulated responses
    if (msg.tool === "tabs_list") send({ kind: "response", id: msg.id, ok: true, content: [{ type: "text", text: `fake tabs ${JSON.stringify(msg.args)}` }] });
    else if (msg.tool === "screenshot") send({ kind: "response", id: msg.id, ok: true, content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }, { type: "text", text: "screenshot" }] });
    else send({ kind: "response", id: msg.id, ok: false, error: `simulated failure of ${msg.tool}` });
  }
});
send({ kind: "hello", extensionVersion: "test", protocol: 1 });

const waitFor = async (pred, ms = 5000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

check(await waitFor(() => fromHost.some((m) => m.kind === "status")), "the host starts and reports its status to the extension");

// ------------------------------------------------------------- MCP client
const client = new Client({ name: "e2e", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "dist/mcp/server.cjs")], env, cwd: dir }));

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
check(names.length === 15, `15 tools exposed: ${names.join(", ")}`);
check(!!client.getInstructions()?.includes("untrusted"), "safety instructions passed to the model");

const r1 = await client.callTool({ name: "tabs_list", arguments: {} });
check(!r1.isError && r1.content[0].text.startsWith("fake tabs"), `text call relayed: ${r1.content[0].text}`);
check(await waitFor(() => fromHost.some((m) => m.kind === "status" && m.clients === 1)), "the extension sees 1 Claude Code session");

const r2 = await client.callTool({ name: "screenshot", arguments: { tab_id: 7 } });
check(r2.content[0].type === "image" && r2.content[0].mimeType === "image/png", "image relayed all the way to Claude Code");
check(fromHost.some((m) => m.tool === "screenshot" && m.args.tab_id === 7), "arguments passed to the extension (tab_id)");

const r3 = await client.callTool({ name: "navigate", arguments: { url: "example.com" } });
check(r3.isError && r3.content[0].text.includes("simulated failure"), `extension error reported back: ${r3.content[0].text}`);

const r4 = await client.callTool({ name: "click", arguments: { ref: "not-a-ref" } });
check(r4.isError, "invalid argument rejected by validation (ref must look like e12)");

// test-only options (pinned, keep_overlays) don't go through MCP: Claude cannot use them
await client.callTool({ name: "tab_open", arguments: { url: "example.com", pinned: true } });
await client.callTool({ name: "screenshot", arguments: { keep_overlays: true } });
const sent = fromHost.filter((m) => m.tool === "tab_open" || (m.tool === "screenshot" && !("tab_id" in m.args)));
check(sent.length === 2 && sent.every((m) => !("pinned" in m.args) && !("keep_overlays" in m.args)), "test options filtered out by the MCP schema");

// parallelism: several simultaneous calls come back to the right caller
const many = await Promise.all([1, 2, 3, 4, 5].map((i) => client.callTool({ name: "tabs_list", arguments: { n: i } })));
check(many.every((r) => !r.isError), "5 parallel calls routed correctly");

// ------------------------------------------------------------- Zen closed
host.stdin.end(); // like when Zen closes
await new Promise((r) => host.once("exit", r));
const r5 = await client.callTool({ name: "tabs_list", arguments: {} });
check(r5.isError && /Zen/.test(r5.content[0].text), `clear message when Zen is closed: ${r5.content[0].text.slice(0, 90)}…`);

// ------------------------------------- two Zens: no socket stealing
// A holds the socket; B starts afterwards and must wait, then take over when A closes.
function fakeZen(label) {
  const proc = spawn(process.execPath, [join(root, "dist/host/host.cjs")], { cwd: dir, env, stdio: ["pipe", "pipe", "inherit"] });
  const statuses = [];
  let b = Buffer.alloc(0);
  const out = (msg) => {
    const json = Buffer.from(JSON.stringify(msg));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(json.length);
    proc.stdin.write(Buffer.concat([h, json]));
  };
  proc.stdout.on("data", (chunk) => {
    b = Buffer.concat([b, chunk]);
    while (b.length >= 4) {
      const len = b.readUInt32LE(0);
      if (b.length < 4 + len) break;
      const msg = JSON.parse(b.subarray(4, 4 + len).toString());
      b = b.subarray(4 + len);
      if (msg.kind === "status") statuses.push(msg);
      if (msg.kind === "request") out({ kind: "response", id: msg.id, ok: true, content: [{ type: "text", text: `response from ${label}` }] });
    }
  });
  out({ kind: "hello", extensionVersion: label, protocol: 1 });
  return { proc, statuses };
}
const A = fakeZen("Zen A");
check(await waitFor(() => A.statuses.some((s) => !s.standby)), "Zen A takes the socket");
const B = fakeZen("Zen B");
check(await waitFor(() => B.statuses.some((s) => s.standby)), "Zen B starts afterwards and waits (no stealing)");
const rA = await client.callTool({ name: "tabs_list", arguments: {} });
check(rA.content[0].text === "response from Zen A", `calls still go to Zen A: ${rA.content[0].text}`);
A.proc.stdin.end();
check(await waitFor(() => B.statuses.some((s) => !s.standby), 8000), "Zen A closed: Zen B takes over");
const rB = await client.callTool({ name: "tabs_list", arguments: {} });
check(rB.content[0].text === "response from Zen B", `calls now go to Zen B: ${rB.content[0].text}`);
B.proc.stdin.end();

await client.close();
console.log(failures ? `\n${failures} failure(s)` : "\nAll tests passed.");
process.exit(failures ? 1 : 0);
