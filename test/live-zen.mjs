// Real, ISOLATED test: launches a hidden Zen with a throwaway profile and its own bridge
// (.zen-test/ instead of ~/.claude-zen/), then drives it the way Claude Code would.
// It cannot reach your everyday Zen: different socket, and a hard refusal if the connected
// browser has real tabs.
// Usage: npm run build && npm run install-host && npm run test:live
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(import.meta.dirname, "..");

// ---- isolation: bridge dedicated to the test (inherited by the test Zen, then by its native host)
const testDir = join(root, ".zen-test");
rmSync(testDir, { recursive: true, force: true });
mkdirSync(testDir, { recursive: true, mode: 0o700 });
process.env.CLAUDE_ZEN_DIR = testDir;
delete process.env.CLAUDE_ZEN_SOCKET;
const testSocket = join(testDir, "bridge.sock");

const zen = spawn(
  join(root, "node_modules/.bin/web-ext"),
  ["run", "--source-dir", join(root, "dist/extension"), "--firefox=/Applications/Zen.app/Contents/MacOS/zen", "--arg=-headless", "--no-reload", "--no-input"],
  { env: process.env, stdio: ["ignore", "ignore", "inherit"], detached: true },
);
const stopZen = () => {
  try {
    process.kill(-zen.pid, "SIGTERM"); // the whole group: web-ext and the Zen it launched
  } catch {
    /* already stopped */
  }
};
process.on("exit", stopZen);

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Claude for Zen test page</title></head>
<body style="font-family:sans-serif">
  <h1>Test form</h1>
  <form id="f">
    <label for="name">Your name</label> <input id="name" name="name" placeholder="Jane Doe">
    <label for="country">Country</label>
    <select id="country"><option value="">—</option><option value="fr">France</option><option value="be">Belgium</option></select>
    <label><input type="checkbox" id="terms"> I accept the terms</label>
    <button type="submit">Send</button>
  </form>
  <button id="hello" type="button">Say hello</button>
  <p id="out">(nothing)</p>
  <p id="sub">(form not sent)</p>
  <a href="/page2">Go to page 2</a>
  <div style="height:3000px"></div>
  <p id="bottom">At the very bottom of the page</p>
  <script>
    document.getElementById("hello").addEventListener("click", () => {
      const country = document.getElementById("country").selectedOptions[0].text;
      const terms = document.getElementById("terms").checked;
      document.getElementById("out").textContent = "Hello " + document.getElementById("name").value + " (" + country + ", terms=" + terms + ")";
    });
    document.getElementById("f").addEventListener("submit", (e) => {
      e.preventDefault();
      document.getElementById("sub").textContent = "Form sent for " + document.getElementById("name").value;
    });
    window.pageSecret = 42;
  </script>
</body></html>`;

const server = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(req.url === "/page2" ? "<!doctype html><title>Page 2</title><h1>Second page</h1>" : PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const client = new Client({ name: "live-test", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "dist/mcp/server.cjs")], env: process.env }));

let failures = 0;
async function step(label, name, args, expect) {
  const r = await client.callTool({ name, arguments: args });
  const txt = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const ok = !r.isError && (expect ? expect(txt, r) : true);
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) {
    failures++;
    console.log(`    → ${txt.split("\n").slice(0, 12).join("\n      ")}`);
  }
  return txt;
}
const refFor = (page, label) => page.split("\n").find((l) => l.includes(label))?.match(/\[(e\d+)\]/)?.[1];

// wait until the test Zen is connected to ITS bridge (.zen-test/bridge.sock)
let tabsText = "";
for (let i = 0; i < 60; i++) {
  const r = await client.callTool({ name: "tabs_list", arguments: {} });
  if (!r.isError) {
    tabsText = r.content[0].text;
    break;
  }
  if (i === 59) {
    console.log(`✗ test Zen unreachable on ${testSocket}: ${r.content[0].text}`);
    console.log("  (its native host may not have inherited CLAUDE_ZEN_DIR: see ~/.claude-zen/host.log)");
    process.exit(1);
  }
  await new Promise((res) => setTimeout(res, 1000));
}
// safety net: a throwaway profile only has blank / welcome pages
const realTabs = tabsText
  .split("\n")
  .filter((l) => /^\s+\[\d+\]/.test(l))
  .filter((l) => !/ — (about:|moz-extension:|https?:\/\/(127\.0\.0\.1|localhost)[:/]|https:\/\/(www\.)?zen-browser\.app\/)/.test(l));
if (realTabs.length > 0) {
  console.log(`✗ REFUSED: the connected browser has ${realTabs.length} real tab(s), this is not the test Zen. Stopping without touching anything.`);
  process.exit(1);
}
console.log(`✓ test Zen connected on ${testSocket} (blank profile)`);

const opened = await step("tab_open opens the test page", "tab_open", { url: base }, (t) => t.includes("test page"));
const tabId = Number(opened.match(/Tab (\d+)/)?.[1]);

const page = await step("read_page lists the elements", "read_page", {}, (t) => t.includes("Your name") && t.includes("Send") && t.includes("# Test form"));
console.log(page.split("\n").map((l) => `      ${l}`).join("\n"));
const nameRef = refFor(page, '"Your name"');
const countryRef = refFor(page, '"Country"');
const termsRef = refFor(page, "I accept");
const helloRef = refFor(page, '"Say hello"');

// --- "Claude is driving this tab" indicator + "Claude" tab group
const PILL_LABEL = "Claude is driving this tab";
const PILL_STOP = '"Stop"'; // as element descriptions quote names: button "Stop"
{
  const ok = !page.includes(PILL_LABEL) && !page.includes(PILL_STOP);
  console.log(`${ok ? "✓" : "✗"} read_page ignores the indicator (pill, Stop button)`);
  if (!ok) failures++;
}
await step("the indicator is shown in the page", "evaluate", { code: "return !!document.querySelector('[data-claude-zen-indicator]')" }, (t) => t.trim() === "true");
await step('the tab is moved into the "Claude" group', "tabs_list", {}, (t) =>
  t.split("\n").some((l) => l.includes(`[${tabId}]`) && l.includes('"Claude" group')),
);

await step("type fills in the name field", "type", { ref: nameRef, text: "Ada Lovelace" }, (t) => t.includes("Typed text"));
await step("type picks an option in the <select>", "type", { ref: countryRef, text: "Belgium" }, (t) => t.includes("Belgium"));
await step("click checks the box", "click", { ref: termsRef });
await step("click triggers the page's JS handler", "click", { ref: helloRef });
await step("wait_for sees the result in the page", "wait_for", { text: "Hello Ada Lovelace (Belgium, terms=true)", timeout_ms: 3000 });
await step("type + submit (Enter) sends the form", "type", { ref: nameRef, text: "Grace Hopper", submit: true });
await step("get_page_text reads the content (without the indicator)", "get_page_text", {}, (t) => t.includes("Form sent for Grace Hopper") && !t.includes(PILL_LABEL));
await step("find locates a text", "find", { query: "very bottom" }, (t) => /\[e\d+\]/.test(t));
await step("scroll goes down the page", "scroll", { direction: "bottom" }, (t) => t.includes("(at the bottom)"));
await step("evaluate runs JS (DOM + page globals)", "evaluate", { code: "return { title: document.title, secret: window.wrappedJSObject.pageSecret }" }, (t) => t.includes('"secret": 42'));
{
  const r = await client.callTool({ name: "evaluate", arguments: { code: "throw new Error('boom')" } });
  const ok = r.isError && r.content[0].text.includes("boom");
  console.log(`${ok ? "✓" : "✗"} evaluate reports page exceptions`);
  if (!ok) failures++;
}
await step("scroll goes back to the top", "scroll", { direction: "top" });
await step("evaluate resets the result", "evaluate", { code: "document.getElementById('out').textContent = '(nothing)'; return true" });
const shot = await client.callTool({ name: "screenshot", arguments: {} });
const img = shot.content.find((c) => c.type === "image");
const shotText = shot.content.find((c) => c.type === "text")?.text ?? "";
console.log(`${img ? "✓" : "✗"} screenshot returns an image${img ? ` (${Math.round((img.data.length * 3) / 4 / 1024)} KB) — ${shotText.split("\n")[0]}` : ` — ${shot.content[0]?.text}`}`);
if (!img) failures++;
if (img && process.env.LIVE_SHOT_PATH) (await import("node:fs")).writeFileSync(process.env.LIVE_SHOT_PATH, Buffer.from(img.data, "base64"));
if (img) {
  // coordinate click: button position in CSS px -> screenshot px
  const [imgW] = shotText.match(/(\d+)×(\d+)/).slice(1).map(Number);
  const m = JSON.parse(
    await step("evaluate measures the button", "evaluate", {
      code: "const r = document.getElementById('hello').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: innerWidth, h: innerHeight }",
    }),
  );
  const k = imgW / m.w;
  await step(`click x/y (${Math.round(m.x * k)}, ${Math.round(m.y * k)}) in screenshot pixels`, "click", { x: m.x * k, y: m.y * k }, (t) => t.includes("Say hello"));
  await step("the coordinate click did trigger the button", "wait_for", { text: "Hello Grace Hopper", timeout_ms: 3000 });
  // the pill is centered at the bottom (bottom:14px): a synthetic click there must not reach it
  await step("a coordinate click on the pill does not reach it", "click", { x: (m.w / 2) * k, y: (m.h - 29) * k }, (t) => !t.includes(PILL_STOP));
  await step("… and Claude is not stopped", "tabs_list", {}, (t) => !t.includes("⛔"));
}
// Direct call on the TEST socket, for test-only options (filtered out on the MCP side).
function raw(tool, args) {
  return new Promise((res, rej) => {
    const s = net.createConnection(testSocket);
    let buf = "";
    s.setEncoding("utf8");
    s.on("connect", () => s.write(JSON.stringify({ kind: "request", id: "raw", tool, args }) + "\n"));
    s.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i >= 0) {
        s.destroy();
        res(JSON.parse(buf.slice(0, i)));
      }
    });
    s.on("error", rej);
    setTimeout(() => (s.destroy(), rej(new Error("timed out"))), 30_000);
  });
}

// screenshot WITH the indicator (keep_overlays), for visual inspection
{
  const reply = await raw("screenshot", { keep_overlays: true });
  const im = reply.ok && reply.content.find((c) => c.type === "image");
  console.log(`${im ? "✓" : "✗"} screenshot with the indicator (for visual inspection)`);
  if (!im) failures++;
  if (im && process.env.LIVE_SHOT_INDICATOR_PATH) writeFileSync(process.env.LIVE_SHOT_INDICATOR_PATH, Buffer.from(im.data, "base64"));
}
await step("clicking a link navigates (and says so)", "click", { ref: refFor(page, "Go to page 2") }, (t) => t.includes("Page 2"));
await step("navigate back goes back", "navigate", { url: "back" }, (t) => t.includes("test page"));
{
  // After "back", Zen may restore the page from its cache (refs still valid) or reload it
  // (stale refs): both are fine, we only check that the message is clear.
  const r = await client.callTool({ name: "click", arguments: { ref: helloRef } });
  const t = r.content[0].text;
  const ok = r.isError ? t.includes("stale") : t.startsWith("Clicked");
  console.log(`${ok ? "✓" : "✗"} ref after going back: ${r.isError ? "reported as stale" : "still valid (cache)"}`);
  if (!ok) failures++;
}
await step("tabs_list marks the working tab", "tabs_list", {}, (t) => t.includes(`[${tabId}]`) && t.includes("WORKING TAB"));
await step("the indicator comes back after a navigation", "evaluate", { code: "return !!document.querySelector('[data-claude-zen-indicator]')" }, (t) => t.trim() === "true");

// pinned tab: never moved into the group, marked ✳ in its title instead
const pinnedReply = await raw("tab_open", { url: `${base}/page2`, pinned: true });
const pinnedId = Number(pinnedReply.ok && pinnedReply.content[0].text.match(/Tab (\d+)/)?.[1]);
{
  const ok = pinnedReply.ok && pinnedId > 0;
  console.log(`${ok ? "✓" : "✗"} pinned tab opened (${pinnedReply.ok ? pinnedReply.content[0].text.split("\n")[0] : pinnedReply.error})`);
  if (!ok) failures++;
}
await step("pinned tab: ✳ mark in the title + indicator", "evaluate", {
  tab_id: pinnedId,
  code: "return { title: document.title, indicator: !!document.querySelector('[data-claude-zen-indicator]') }",
}, (t) => t.includes('"title": "✳ Page 2"') && t.includes('"indicator": true'));
await step("pinned tab: driven but NOT moved into the group", "tabs_list", {}, (t) => {
  const line = t.split("\n").find((l) => l.includes(`[${pinnedId}]`)) ?? "";
  return line.includes("pinned") && line.includes("driven by Claude") && !line.includes('"Claude" group') && !line.includes("✳");
});
await step("the page cannot erase the ✳ mark (title rewritten by the page)", "evaluate", {
  tab_id: pinnedId,
  code: "document.title = 'Title changed by the page'; await new Promise((r) => setTimeout(r, 100)); return document.title",
}, (t) => t.includes("✳ Title changed by the page"));
await step("back to the test tab", "tab_select", { tab_id: tabId });

// end of the Claude Code session -> the tabs are handed back (out of the group, indicator removed)
await client.close();
await new Promise((r) => setTimeout(r, 1000));
const client2 = new Client({ name: "live-test-2", version: "0" });
await client2.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "dist/mcp/server.cjs")], env: process.env }));
{
  const r = await client2.callTool({ name: "tabs_list", arguments: {} });
  const line = r.content[0].text.split("\n").find((l) => l.includes(`[${tabId}]`)) ?? "";
  const ok = line !== "" && !line.includes("driven") && !line.includes("group");
  console.log(`${ok ? "✓" : "✗"} end of session: tab released (${line.trim().slice(0, 70)})`);
  if (!ok) failures++;
  const pline = r.content[0].text.split("\n").find((l) => l.includes(`[${pinnedId}]`)) ?? "";
  const pok = pline !== "" && !pline.includes("driven") && !pline.includes("✳") && pline.includes("Title changed by the page");
  console.log(`${pok ? "✓" : "✗"} end of session: ✳ mark removed from the pinned tab's title (${pline.trim().slice(0, 70)})`);
  if (!pok) failures++;
}
for (const id of [tabId, pinnedId]) {
  const closed = await client2.callTool({ name: "tab_close", arguments: { tab_id: id } });
  console.log(`${closed.isError ? "✗" : "✓"} tab_close closes tab ${id}`);
  if (closed.isError) failures++;
}

await client2.close();
server.close();
console.log(failures ? `\n${failures} failure(s)` : "\nAll live tests pass.");
process.exit(failures ? 1 : 0);
