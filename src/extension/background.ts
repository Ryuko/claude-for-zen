// Background script (persistent) of the extension.
// - connects to the native host and reconnects to it automatically;
// - runs the tools requested by Claude Code: tabs, navigation and screenshots here,
//   and everything that touches the DOM through the injected script (content.ts).

import {
  HOST_NAME,
  PROTOCOL_VERSION,
  type ExtensionToHost,
  type HostToExtension,
  type ToolContent,
} from "../shared/protocol";
import type { ContentCommand, ContentReply, PageToBackground, Viewport } from "./messages";

const VERSION = browser.runtime.getManifest().version;
type Args = Record<string, unknown>;

// ==================================================================== connection
interface BridgeState {
  connected: boolean;
  clients: number;
  lastError: string | null;
  socketPath: string | null;
}
const state: BridgeState = { connected: false, clients: 0, lastError: null, socketPath: null };
let port: browser.runtime.Port | null = null;
let retryDelay = 2000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let busy = 0;

function post(msg: ExtensionToHost): void {
  port?.postMessage(msg);
}

function connect(): void {
  clearTimeout(retryTimer);
  if (port) return;
  let p: browser.runtime.Port;
  try {
    p = browser.runtime.connectNative(HOST_NAME);
  } catch (err) {
    onDisconnected(String(err));
    return;
  }
  port = p;
  p.onMessage.addListener((m: object) => void onHostMessage(m as HostToExtension));
  p.onDisconnect.addListener((dp: browser.runtime.Port) => {
    if (port !== p) return;
    port = null;
    onDisconnected(dp.error?.message ?? "the native host stopped");
  });
  post({ kind: "hello", extensionVersion: VERSION, protocol: PROTOCOL_VERSION });
}

function onDisconnected(reason: string): void {
  state.connected = false;
  state.clients = 0;
  state.lastError = reason;
  void releaseAll();
  updateBadge();
  retryTimer = setTimeout(connect, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30_000);
}

async function onHostMessage(msg: HostToExtension): Promise<void> {
  if (msg.kind === "status") {
    state.socketPath = msg.socketPath;
    if (msg.standby) {
      // another Zen instance already holds the link with Claude Code
      state.connected = false;
      state.clients = 0;
      state.lastError = msg.standby;
      updateBadge();
      return;
    }
    state.connected = true;
    state.lastError = null;
    state.clients = msg.clients;
    state.socketPath = msg.socketPath;
    retryDelay = 2000;
    // no Claude Code session left: hand the tabs back to the user
    if (msg.clients === 0) void releaseAll();
    updateBadge();
    return;
  }
  if (msg.kind === "request") {
    busy++;
    updateBadge();
    try {
      const content = await runTool(msg.tool, msg.args ?? {});
      post({ kind: "response", id: msg.id, ok: true, content });
    } catch (err) {
      post({ kind: "response", id: msg.id, ok: false, error: errorText(err) });
    } finally {
      busy--;
      updateBadge();
    }
  }
}

function updateBadge(): void {
  let text = "";
  let color = "#9E9E9E";
  let title = "Claude for Zen";
  if (paused) {
    text = "■";
    color = "#B3261E";
    title += " — Claude is stopped (open to resume)";
  } else if (busy > 0) {
    text = "…";
    color = "#C96442";
    title += " — Claude is acting in the browser";
  } else if (!state.connected) {
    text = "!";
    title += ` — native host not connected (${state.lastError ?? "?"})`;
  } else if (state.clients > 0) {
    text = "ON";
    color = "#2E7D32";
    title += ` — ${state.clients} Claude Code session${state.clients === 1 ? "" : "s"} connected`;
  } else {
    title += " — ready, no Claude Code session connected";
  }
  void browser.browserAction.setBadgeText({ text });
  void browser.browserAction.setBadgeBackgroundColor({ color });
  void browser.browserAction.setTitle({ title });
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ========================================================================== tabs
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let workingTabId: number | null = null;
/** CSS px per image px, for the latest screenshot of each tab. */
const screenshotScale = new Map<number, number>();

browser.tabs.onRemoved.addListener((id: number) => {
  if (id === workingTabId) workingTabId = null;
  screenshotScale.delete(id);
  controlled.delete(id);
});

// ====================================== tabs driven by Claude: "Claude" group + indicator
// Like Claude in Chrome: the tabs Claude touches are moved into an orange "Claude" tab group,
// and the page shows a border + a pill with a "Stop" button.
// We never move a pinned / Essentials tab, nor a tab already in a group (Zen folder,
// split view…): that one only gets the ✳ mark in its title.
const GROUP_TITLE = "Claude";
interface TabGroupsApi {
  get(groupId: number): Promise<{ id: number; title?: string; color?: string; windowId: number }>;
  update(groupId: number, props: { title?: string; color?: string; collapsed?: boolean }): Promise<unknown>;
}
const tabGroups = (browser as unknown as { tabGroups?: TabGroupsApi }).tabGroups;
/** driven tab -> moved into our group? and its original position, to put it back later */
interface Controlled {
  grouped: boolean;
  windowId: number;
  index: number;
}
const controlled = new Map<number, Controlled>();
/** our "Claude" groups (one per window, or even per Zen workspace) */
const claudeGroups = new Set<number>();
let paused = false;

const isClaudeGroup = (groupId: number | undefined) => groupId !== undefined && groupId !== -1 && claudeGroups.has(groupId);

/**
 * A "Claude" group that can be reused for this tab: same window, and its tabs in the same
 * visible/hidden state (Zen hides the tabs of other workspaces: we don't mix them).
 */
async function reusableClaudeGroup(tab: browser.tabs.Tab & { windowId: number }): Promise<number | undefined> {
  const all = await browser.tabs.query({ windowId: tab.windowId });
  for (const gid of [...claudeGroups]) {
    if (tabGroups) {
      try {
        if ((await tabGroups.get(gid)).windowId !== tab.windowId) continue;
      } catch {
        claudeGroups.delete(gid); // group gone (last tab moved out or closed)
        continue;
      }
    }
    const members = all.filter((t) => t.groupId === gid);
    if (members.length > 0 && members.every((m) => !!m.hidden === !!tab.hidden)) return gid;
  }
  return undefined;
}

async function addToClaudeGroup(tab: browser.tabs.Tab & { id: number; windowId: number }): Promise<boolean> {
  if (isClaudeGroup(tab.groupId)) return true;
  // we never move: a pinned / Essentials tab, a tab already in a group
  // (Zen folder, split view), nor a hidden tab (other workspace)
  if (typeof browser.tabs.group !== "function" || tab.pinned || tab.hidden || (tab.groupId ?? -1) !== -1) return false;
  try {
    const gid = await reusableClaudeGroup(tab);
    if (gid !== undefined) {
      await browser.tabs.group({ tabIds: tab.id, groupId: gid });
    } else {
      const created = await browser.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
      claudeGroups.add(created);
      await tabGroups?.update(created, { title: GROUP_TITLE, color: "orange", collapsed: false });
    }
    return true;
  } catch (err) {
    console.warn("Claude for Zen: could not group the tab", err);
    return false;
  }
}

async function showIndicator(tab: browser.tabs.Tab & { id: number }, grouped: boolean): Promise<void> {
  try {
    await content(tab, { cmd: "indicator", on: true, markTitle: !grouped });
  } catch {
    /* protected page (about:, PDF…): the group is enough */
  }
}

async function markControlled(tab: browser.tabs.Tab & { id: number; windowId: number }): Promise<void> {
  let c = controlled.get(tab.id);
  if (!c) {
    const origin = { windowId: tab.windowId, index: tab.index };
    c = { ...origin, grouped: await addToClaudeGroup(tab) };
    controlled.set(tab.id, c);
  }
  await showIndicator(tab, c.grouped); // idempotent: restores the indicator if the page lost it
}

// after each page load, the indicator must come back on driven tabs
browser.tabs.onUpdated.addListener((tabId: number, info: { status?: string }) => {
  const c = controlled.get(tabId);
  if (!c || paused || info.status !== "complete") return;
  void browser.tabs.get(tabId).then((t) => showIndicator(t as browser.tabs.Tab & { id: number }, c.grouped), () => {});
});

async function releaseTab(tabId: number): Promise<void> {
  const c = controlled.get(tabId);
  if (!c) return;
  controlled.delete(tabId);
  try {
    const tab = await browser.tabs.get(tabId);
    if (c.grouped && isClaudeGroup(tab.groupId)) {
      await browser.tabs.ungroup(tabId);
      // grouping had moved the tab: put it back in place (best effort, indexes may have shifted)
      if (tab.windowId === c.windowId) await browser.tabs.move(tabId, { windowId: c.windowId, index: c.index }).catch(() => {});
    }
  } catch {
    /* tab closed */
  }
  // no injection just to remove the indicator: if there is no script, there is no indicator
  await browser.tabs.sendMessage(tabId, { cmd: "indicator", on: false } satisfies ContentCommand, { frameId: 0 }).catch(() => {});
}

async function releaseAll(): Promise<void> {
  // one by one, left to right: each move shifts the following ones
  const order = [...controlled.entries()].sort((a, b) => a[1].index - b[1].index).map(([id]) => id);
  for (const id of order) await releaseTab(id);
  claudeGroups.clear();
  workingTabId = null;
}

async function stopClaude(): Promise<void> {
  paused = true;
  updateBadge();
  await releaseAll();
}

async function userActiveTab(): Promise<browser.tabs.Tab> {
  let [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true, windowType: "normal" });
  if (!t) [t] = await browser.tabs.query({ active: true, windowType: "normal" });
  if (!t?.id) throw new Error("No tab open in Zen.");
  return t;
}

async function resolveTab(args: Args): Promise<browser.tabs.Tab & { id: number; windowId: number }> {
  let tab: browser.tabs.Tab | undefined;
  if (typeof args.tab_id === "number") {
    try {
      tab = await browser.tabs.get(args.tab_id);
    } catch {
      throw new Error(`Tab ${args.tab_id} not found. Call tabs_list for the up-to-date list.`);
    }
  } else if (workingTabId !== null) {
    try {
      tab = await browser.tabs.get(workingTabId);
    } catch {
      workingTabId = null;
    }
  }
  tab ??= await userActiveTab();
  workingTabId = tab.id!;
  const t = tab as browser.tabs.Tab & { id: number; windowId: number };
  await markControlled(t);
  return (await browser.tabs.get(t.id)) as typeof t; // up-to-date groupId / position
}

/** Waits for the page to finish loading. If expectNavigation, first waits for it to start. */
async function waitForLoad(tabId: number, timeoutMs: number, expectNavigation = false, fromUrl?: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  if (expectNavigation) {
    const t0 = Date.now();
    while (Date.now() - t0 < 2000) {
      const t = await browser.tabs.get(tabId);
      if (t.status === "loading" || (fromUrl !== undefined && t.url !== fromUrl)) break;
      await sleep(100);
    }
  }
  while (Date.now() < deadline) {
    const t = await browser.tabs.get(tabId);
    if (t.status === "complete") return true;
    await sleep(150);
  }
  return false;
}

/** After a click / a key press: if a navigation starts, wait for it and report it. */
async function settle(tabId: number, beforeUrl: string | undefined): Promise<string> {
  await sleep(350);
  let t = await browser.tabs.get(tabId);
  if (t.status === "loading") {
    const done = await waitForLoad(tabId, 15_000);
    t = await browser.tabs.get(tabId);
    if (!done) return `\nThe page is still loading: ${t.url}`;
  }
  if (t.url !== beforeUrl) return `\nThe page changed: "${t.title}" — ${t.url}\n(Previous refs are no longer valid: call read_page again.)`;
  return "";
}

function normalizeUrl(url: string): string {
  const u = url.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  return `https://${u}`;
}

function text(t: string): ToolContent[] {
  return [{ type: "text", text: t }];
}

// ================================================= script injected into the page
function restricted(url: string | undefined, err: unknown): Error {
  return new Error(
    `Zen does not allow the extension to act on this page (${url ?? "unknown URL"}). ` +
      `This is the case for about:, moz-extension:, view-source: pages, addons.mozilla.org, the PDF viewer ` +
      `and reader mode. screenshot may still work. Details: ${errorText(err)}`,
  );
}

async function ensureContent(tab: browser.tabs.Tab & { id: number }): Promise<void> {
  try {
    const r = (await browser.tabs.sendMessage(tab.id, { cmd: "ping" }, { frameId: 0 })) as ContentReply | undefined;
    if (r?.ok) return;
  } catch {
    /* not injected yet */
  }
  if (tab.discarded) {
    await browser.tabs.reload(tab.id);
    await waitForLoad(tab.id, 20_000, true);
  }
  try {
    await browser.tabs.executeScript(tab.id, { file: "/content.js", frameId: 0, runAt: "document_end" });
  } catch (err) {
    throw restricted(tab.url, err);
  }
}

async function content<T>(tab: browser.tabs.Tab & { id: number }, command: ContentCommand): Promise<T> {
  await ensureContent(tab);
  let reply: ContentReply<T> | undefined;
  try {
    reply = (await browser.tabs.sendMessage(tab.id, command, { frameId: 0 })) as ContentReply<T> | undefined;
  } catch (err) {
    throw new Error(`The page did not respond (it may have navigated in the meantime): ${errorText(err)}`);
  }
  if (!reply) throw new Error("The page did not respond.");
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

// ========================================================================= tools
async function runTool(name: string, args: Args): Promise<ToolContent[]> {
  if (paused) {
    throw new Error(
      "⛔ The user stopped Claude's control of Zen (\"Stop\" button in the page). " +
        "Do not retry and do not try to work around it: ask the user whether they want to resume. " +
        "They can re-enable it from the Claude for Zen icon in Zen (\"Resume\" button).",
    );
  }
  switch (name) {
    case "tabs_list":
      return tabsList();
    case "tab_open":
      return tabOpen(args);
    case "tab_select":
      return tabSelect(args);
    case "tab_close": {
      const id = args.tab_id as number;
      await browser.tabs.remove(id);
      return text(`Tab ${id} closed.`);
    }
    case "navigate":
      return navigate(args);
    case "screenshot":
      return screenshot(args);
    case "evaluate":
      return evaluate(args);
    case "click":
      return click(args);
    case "type":
    case "press_key": {
      const tab = await resolveTab(args);
      const before = tab.url;
      const out =
        name === "type"
          ? await content<string>(tab, {
              cmd: "type",
              ref: args.ref as string | undefined,
              text: args.text as string,
              clear: args.clear as boolean | undefined,
              submit: args.submit as boolean | undefined,
            })
          : await content<string>(tab, { cmd: "press_key", key: args.key as string, ref: args.ref as string | undefined });
      return text(out + (await settle(tab.id, before)));
    }
    case "read_page":
    case "find":
    case "get_page_text":
    case "scroll":
    case "wait_for": {
      const tab = await resolveTab(args);
      const { tab_id: _ignored, ...rest } = args;
      return text(await content<string>(tab, { cmd: name, ...rest } as ContentCommand));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function tabsList(): Promise<ToolContent[]> {
  const wins = await browser.windows.getAll({ populate: true, windowTypes: ["normal"] });
  const working = workingTabId ?? (await userActiveTab().then((t) => t.id ?? null, () => null));
  const lines: string[] = [];
  for (const w of wins) {
    lines.push(`Window ${w.id}${w.focused ? " (focused)" : ""}${w.incognito ? " (private browsing)" : ""}`);
    for (const t of w.tabs ?? []) {
      const flags = [
        t.active && "active",
        t.id === working && "WORKING TAB",
        t.id !== undefined && controlled.has(t.id) && (isClaudeGroup(t.groupId) ? 'driven by Claude, "Claude" group' : "driven by Claude"),
        (t.groupId ?? -1) !== -1 && !isClaudeGroup(t.groupId) && "in a user group/folder",
        t.pinned && "pinned",
        t.hidden && "hidden (other workspace?)",
        t.discarded && "discarded",
      ].filter(Boolean);
      // ✳ is our mark on a driven tab that isn't grouped: we don't show it to Claude
      const title = t.id !== undefined && controlled.has(t.id) ? (t.title ?? "").replace(/^✳ /, "") : (t.title ?? "");
      lines.push(`  [${t.id}]${flags.length ? ` (${flags.join(", ")})` : ""} ${title} — ${t.url ?? ""}`);
    }
  }
  return text(lines.join("\n"));
}

async function targetWindowId(): Promise<number | undefined> {
  if (workingTabId !== null) {
    try {
      return (await browser.tabs.get(workingTabId)).windowId;
    } catch {
      /* closed */
    }
  }
  return (await userActiveTab().catch(() => undefined))?.windowId;
}

async function tabOpen(args: Args): Promise<ToolContent[]> {
  const url = typeof args.url === "string" && args.url ? normalizeUrl(args.url) : undefined;
  const t = await browser.tabs.create({
    url,
    active: (args.active as boolean | undefined) ?? true,
    windowId: await targetWindowId(),
    // reserved for tests (test socket): the MCP schema does not expose it and filters it out
    ...(args.pinned === true ? { pinned: true } : {}),
  });
  workingTabId = t.id!;
  let note = "";
  if (url && !(await waitForLoad(t.id!, 30_000, true, "about:blank"))) note = " (still loading)";
  await markControlled((await browser.tabs.get(t.id!)) as browser.tabs.Tab & { id: number; windowId: number });
  const t2 = await browser.tabs.get(t.id!);
  return text(`Tab ${t2.id} opened${note}: "${t2.title}" — ${t2.url}\nIt is now the working tab.`);
}

async function tabSelect(args: Args): Promise<ToolContent[]> {
  const id = args.tab_id as number;
  const t = await browser.tabs.update(id, { active: true });
  workingTabId = id;
  if (t?.status === "loading") await waitForLoad(id, 15_000);
  await markControlled((await browser.tabs.get(id)) as browser.tabs.Tab & { id: number; windowId: number });
  const t2 = await browser.tabs.get(id);
  return text(`Tab ${id} selected: "${t2.title}" — ${t2.url}\nIt is now the working tab.`);
}

async function navigate(args: Args): Promise<ToolContent[]> {
  const tab = await resolveTab(args);
  const raw = String(args.url ?? "").trim();
  const before = tab.url;
  if (raw === "back") await browser.tabs.goBack(tab.id);
  else if (raw === "forward") await browser.tabs.goForward(tab.id);
  else if (raw === "reload") await browser.tabs.reload(tab.id);
  else {
    try {
      await browser.tabs.update(tab.id, { url: normalizeUrl(raw) });
    } catch (err) {
      throw new Error(`Zen refused to navigate to ${raw}: ${errorText(err)}`);
    }
  }
  const done = await waitForLoad(tab.id, 30_000, true, before);
  const t = await browser.tabs.get(tab.id);
  return text(`${done ? "Page loaded" : "Still loading after 30 s"}: "${t.title}" — ${t.url}`);
}

async function click(args: Args): Promise<ToolContent[]> {
  const tab = await resolveTab(args);
  const before = tab.url;
  const base = {
    cmd: "click" as const,
    button: args.button as "left" | "right" | "middle" | undefined,
    double: args.double as boolean | undefined,
  };
  let out: string;
  if (typeof args.ref === "string") {
    out = await content<string>(tab, { ...base, ref: args.ref });
  } else if (typeof args.x === "number" && typeof args.y === "number") {
    const s = screenshotScale.get(tab.id) ?? 1;
    out = await content<string>(tab, { ...base, x: args.x * s, y: args.y * s });
  } else {
    throw new Error("click: provide ref, or x and y (pixels of the latest screenshot).");
  }
  return text(out + (await settle(tab.id, before)));
}

async function screenshot(args: Args): Promise<ToolContent[]> {
  const tab = await resolveTab(args);
  if (!tab.active) {
    await browser.tabs.update(tab.id, { active: true });
    await sleep(400);
  }
  // before the screenshot: measure the viewport and remove our visual markers from the page
  // (keep_overlays: reserved for tests, not exposed to Claude)
  let cssWidth: number | null = null;
  try {
    cssWidth = (await content<Viewport>(tab, { cmd: "viewport", hide: args.keep_overlays !== true })).width;
  } catch {
    /* protected page: assume devicePixelRatio = 1 */
  }
  let png: string;
  try {
    png = await Promise.race([
      browser.tabs.captureVisibleTab(tab.windowId, { format: "png" }),
      sleep(10_000).then(() => {
        throw new Error(
          "Zen could not take the screenshot within 10 s (window minimized or fully hidden?). " +
            "Bring the Zen window back on screen, or use read_page / get_page_text.",
        );
      }),
    ]);
  } finally {
    void browser.tabs.sendMessage(tab.id, { cmd: "after_capture" } satisfies ContentCommand, { frameId: 0 }).catch(() => {});
  }
  const img = new Image();
  img.src = png;
  await img.decode();
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  // ~1.15 Mpx and 1568 px max: beyond that, the image would be downscaled on the model side anyway.
  const k = Math.min(1, 1568 / Math.max(w, h), Math.sqrt(1_150_000 / (w * h)));
  const cw = Math.round(w * k);
  const ch = Math.round(h * k);
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  canvas.getContext("2d")!.drawImage(img, 0, 0, cw, ch);
  const jpeg = canvas.toDataURL("image/jpeg", 0.8);
  screenshotScale.set(tab.id, (cssWidth ?? w) / cw);
  const t = await browser.tabs.get(tab.id);
  return [
    { type: "image", data: jpeg.slice(jpeg.indexOf(",") + 1), mimeType: "image/jpeg" },
    {
      type: "text",
      text: `Screenshot ${cw}×${ch} px of tab ${tab.id}: "${t.title}" — ${t.url}\nTo click a point in this image: click with x/y in image pixels.`,
    },
  ];
}

async function evaluate(args: Args): Promise<ToolContent[]> {
  const tab = await resolveTab(args);
  const code =
    `(async () => {\n${String(args.code ?? "")}\n})().then(` +
    `(v) => { try { const s = JSON.stringify(v === undefined ? null : v, null, 2); return { ok: true, value: s === undefined ? String(v) : s }; } catch (e) { return { ok: true, value: String(v) }; } },` +
    `(e) => ({ ok: false, error: e && e.stack ? String(e) + "\\n" + String(e.stack) : String(e) }));`;
  let results: unknown[];
  try {
    results = await browser.tabs.executeScript(tab.id, { code, frameId: 0 });
  } catch (err) {
    const msg = errorText(err);
    if (/SyntaxError|ReferenceError|TypeError/.test(msg)) throw new Error(`JavaScript error: ${msg}`);
    throw restricted(tab.url, err);
  }
  const r = results[0] as ContentReply<string> | undefined;
  if (!r) throw new Error("No result (the page may have navigated during execution).");
  if (!r.ok) throw new Error(`Exception in the page: ${r.error}`);
  const value = r.value.length > 50_000 ? `${r.value.slice(0, 50_000)}\n… [truncated: ${r.value.length} characters]` : r.value;
  return text(value);
}

// ========================================================================= popup
browser.runtime.onMessage.addListener((msg: unknown, sender: browser.runtime.MessageSender) => {
  // the pill's "Stop" button (real click checked on the page side)
  if ((msg as PageToBackground | null)?.indicator === "stop" && sender.id === browser.runtime.id && sender.tab) {
    void stopClaude();
    return undefined;
  }
  const m = msg as { popup?: string } | null;
  if (m?.popup === "status") return publicState();
  if (m?.popup === "resume") {
    paused = false;
    updateBadge();
    return publicState();
  }
  if (m?.popup === "stop") return stopClaude().then(publicState);
  if (m?.popup === "release") return releaseAll().then(publicState);
  if (m?.popup === "reconnect") {
    if (port) {
      port.disconnect(); // onDisconnect does not fire on our side
      port = null;
    }
    retryDelay = 2000;
    state.lastError = "reconnecting…";
    connect();
    return new Promise((r) => setTimeout(() => r(publicState()), 800));
  }
  return undefined;
});

async function publicState() {
  let working: { id: number; title: string; url: string } | null = null;
  if (workingTabId !== null) {
    const t = await browser.tabs.get(workingTabId).catch(() => null);
    if (t) working = { id: t.id!, title: t.title ?? "", url: t.url ?? "" };
  }
  return { ...state, busy, version: VERSION, working, paused, controlledTabs: controlled.size };
}

updateBadge();
connect();
