// Script injected on demand into the driven tab (content scripts' isolated world).
// It does nothing until the background script sends it a command.

import type { ContentCommand, ContentReply, Direction, PageToBackground, Viewport } from "./messages";

type W = Window & { __claudeZenLoaded?: boolean };

if (!(window as W).__claudeZenLoaded) {
  (window as W).__claudeZenLoaded = true;
  browser.runtime.onMessage.addListener((msg: unknown) => handle(msg as ContentCommand));
}

async function handle(c: ContentCommand): Promise<ContentReply> {
  try {
    return { ok: true, value: await dispatch(c) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function dispatch(c: ContentCommand): Promise<unknown> {
  switch (c.cmd) {
    case "ping":
      return "pong";
    case "viewport": {
      // called right before a screenshot: remove our visual markers so they don't show up in it
      if (c.hide !== false) {
        document.querySelectorAll("[data-claude-zen-overlay]:not([data-claude-zen-indicator])").forEach((e) => e.remove());
        setIndicatorVisible(false);
        // allow one render; capped because a hidden window (macOS) no longer renders any frame
        await Promise.race([
          new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
          new Promise((r) => setTimeout(r, 150)),
        ]);
      }
      return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio } satisfies Viewport;
    }
    case "after_capture":
      setIndicatorVisible(true);
      return true;
    case "indicator":
      if (c.on) showIndicator(c.markTitle ?? false);
      else hideIndicator();
      return true;
    case "read_page":
      return readPage(c.viewport_only ?? false, c.max_elements ?? 300);
    case "find":
      return find(c.query, c.selector, c.limit ?? 20);
    case "get_page_text":
      return pageText(c.selector, c.max_chars ?? 30_000);
    case "click":
      return click(c);
    case "type":
      return typeText(c.ref, c.text, c.clear ?? true, c.submit ?? false);
    case "press_key":
      return pressKeyCmd(c.key, c.ref);
    case "scroll":
      return scroll(c.direction, c.amount, c.ref);
    case "wait_for":
      return waitFor(c.text, c.selector, c.gone ?? false, c.timeout_ms ?? 10_000);
  }
}

// ======================================================================= refs
const refs = new Map<string, WeakRef<Element>>();
const refOf = new WeakMap<Element, string>();
let refSeq = 0;

function refFor(el: Element): string {
  let r = refOf.get(el);
  if (!r) {
    r = `e${++refSeq}`;
    refOf.set(el, r);
    refs.set(r, new WeakRef(el));
  }
  return r;
}

function getEl(ref: string): Element {
  const el = refs.get(ref)?.deref();
  if (!el || !el.isConnected) {
    throw new Error(`Ref ${ref} not found or stale (the page changed). Call read_page or find again.`);
  }
  return el;
}

// ================================================================ inspection
const INTERACTIVE = [
  "a[href]",
  "button",
  "input:not([type=hidden])",
  "select",
  "textarea",
  "summary",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[onclick]",
  "[tabindex]:not([tabindex='-1'])",
  ...[
    "button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "option", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem",
  ].map((r) => `[role='${r}']`),
].join(",");

const tag = (el: Element) => el.localName;
const clean = (s: string | null | undefined, max = 100) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Our own elements (indicator, borders): never read, listed or clicked. */
function isOverlay(el: Element | null): boolean {
  return !!el && el.hasAttribute("data-claude-zen-overlay");
}

/** All elements, including shadow DOM (even closed ones, through the Firefox API). */
function* deepElements(root: Document | ShadowRoot | Element = document): Generator<Element> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n as Element;
    if (isOverlay(el)) continue; // lives in a closed shadow root: nothing underneath to walk
    yield el;
    const sr = (el as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ?? el.shadowRoot;
    if (sr) yield* deepElements(sr);
  }
}

function isVisible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  if (typeof el.checkVisibility === "function") {
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  const cs = getComputedStyle(el);
  return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
}

function inputType(el: Element): string {
  return tag(el) === "input" ? ((el as HTMLInputElement).type || "text").toLowerCase() : "";
}

function roleOf(el: Element): string {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit.split(/\s+/)[0];
  switch (tag(el)) {
    case "a":
      return "link";
    case "button":
    case "summary":
      return "button";
    case "select":
      return "select";
    case "textarea":
      return "textbox";
    case "input": {
      const t = inputType(el);
      if (t === "checkbox" || t === "radio") return t;
      if (["submit", "button", "reset", "image"].includes(t)) return "button";
      if (t === "range") return "slider";
      if (t === "file") return "file";
      if (t === "search") return "searchbox";
      return "textbox";
    }
  }
  if ((el as HTMLElement).isContentEditable) return "textbox";
  if (/^h[1-6]$/.test(tag(el))) return "heading";
  return "clickable";
}

function nameOf(el: Element): string {
  const aria = el.getAttribute("aria-label");
  if (aria?.trim()) return clean(aria);
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const t = labelledBy
      .split(/\s+/)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ");
    if (t.trim()) return clean(t);
  }
  const t = tag(el);
  if (t === "input" || t === "textarea" || t === "select") {
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) {
      const l = Array.from(labels, (x) => x.innerText).join(" ");
      if (l.trim()) return clean(l);
    }
    if (t === "input" && ["submit", "button", "reset"].includes(inputType(el))) {
      return clean((el as HTMLInputElement).value || inputType(el));
    }
    const ph = el.getAttribute("placeholder");
    if (ph) return clean(ph);
  }
  if (t === "img") return clean(el.getAttribute("alt"));
  if (t !== "input" && t !== "textarea" && t !== "select") {
    const inner = clean((el as HTMLElement).innerText ?? el.textContent);
    if (inner) return inner;
    const alt = el.querySelector("img[alt]")?.getAttribute("alt");
    if (alt?.trim()) return clean(alt);
  }
  const title = el.getAttribute("title") ?? el.querySelector("svg title")?.textContent;
  if (title?.trim()) return clean(title);
  return clean(el.getAttribute("name") ?? el.id);
}

function position(el: Element): string {
  const r = el.getBoundingClientRect();
  if (r.bottom < 0) return " (off-screen ↑)";
  if (r.top > innerHeight) return " (off-screen ↓)";
  if (r.right < 0 || r.left > innerWidth) return " (off-screen ↔)";
  return "";
}

function describe(el: Element): string {
  const role = roleOf(el);
  const parts = [`[${refFor(el)}] ${role}`];
  const name = nameOf(el);
  if (name) parts.push(JSON.stringify(name));
  const t = tag(el);
  if (t === "a") {
    const href = el.getAttribute("href") ?? "";
    if (href && !href.startsWith("javascript:")) parts.push(`-> ${clean(href, 120)}`);
  }
  if (t === "input" || t === "textarea") {
    const input = el as HTMLInputElement;
    const it = inputType(el);
    if (it === "checkbox" || it === "radio") {
      if (input.checked) parts.push("checked");
    } else if (it === "password") {
      parts.push(input.value ? "value=<hidden>" : 'value=""');
    } else if (role !== "button") {
      if (it && it !== "text") parts.push(`type=${it}`);
      parts.push(`value=${JSON.stringify(clean(input.value, 80))}`);
    }
  } else if (t === "select") {
    const sel = el as HTMLSelectElement;
    parts.push(`value=${JSON.stringify(clean(sel.selectedOptions[0]?.text ?? ""))}`);
    const opts = Array.from(sel.options).slice(0, 12).map((o) => clean(o.text, 40));
    parts.push(`options: ${opts.join(" | ")}${sel.options.length > 12 ? ` | … (${sel.options.length})` : ""}`);
  }
  const checked = el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected") ?? el.getAttribute("aria-pressed");
  if (checked === "true") parts.push("checked/selected");
  if (el.getAttribute("aria-expanded")) parts.push(`expanded=${el.getAttribute("aria-expanded")}`);
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") parts.push("disabled");
  return parts.join(" ") + position(el);
}

function header(): string {
  const se = document.scrollingElement ?? document.documentElement;
  return [
    `Title: ${document.title.startsWith(TITLE_MARK) ? document.title.slice(TITLE_MARK.length) : document.title}`,
    `URL: ${location.href}`,
    `Window: ${innerWidth}×${innerHeight} px, scroll ${Math.round(scrollY)} / ${Math.max(0, se.scrollHeight - innerHeight)} px`,
  ].join("\n");
}

function readPage(viewportOnly: boolean, max: number): string {
  const lines: string[] = [];
  let total = 0;
  let listed = 0;
  for (const el of deepElements()) {
    const isHeading = /^h[1-3]$/.test(tag(el));
    if (!isHeading && !el.matches(INTERACTIVE)) continue;
    if (!isVisible(el)) continue;
    if (viewportOnly && position(el)) continue;
    // a link/button nested inside another listed element: keep the outermost one
    if (!isHeading && el.parentElement?.closest(INTERACTIVE) && roleOf(el) === "clickable") continue;
    total++;
    if (listed >= max) continue;
    listed++;
    if (isHeading) {
      const t = clean((el as HTMLElement).innerText, 120);
      if (t) lines.push(`${"#".repeat(Number(tag(el)[1]))} ${t}`);
    } else {
      lines.push(describe(el));
    }
  }
  const more = total > listed ? `\n… ${total - listed} more elements not listed (increase max_elements, or use find / viewport_only).` : "";
  const frames = document.querySelectorAll("iframe").length;
  const frameNote = frames ? `\nNote: ${frames} iframe(s) not inspected; use screenshot + click x/y for their content.` : "";
  return `${header()}\n\n${lines.join("\n") || "(no visible interactive element)"}${more}${frameNote}`;
}

function find(query: string | undefined, selector: string | undefined, limit: number): string {
  const out: string[] = [];
  const seen = new Set<Element>();
  const add = (el: Element) => {
    if (seen.has(el) || out.length >= limit) return;
    seen.add(el);
    const role = roleOf(el);
    out.push(
      role === "clickable" && !el.matches(INTERACTIVE)
        ? `[${refFor(el)}] ${tag(el)} ${JSON.stringify(clean((el as HTMLElement).innerText, 160))}${position(el)}`
        : describe(el),
    );
  };
  if (selector) {
    let nodes: Element[];
    try {
      nodes = Array.from(document.querySelectorAll(selector));
    } catch {
      throw new Error(`Invalid CSS selector: ${selector}`);
    }
    nodes.filter(isVisible).forEach(add);
    if (!out.length && nodes.length) out.push(`${nodes.length} element(s) match but none is visible.`);
  } else if (query) {
    const q = query.toLowerCase();
    // 1. interactive elements whose label / value / link matches
    for (const el of deepElements()) {
      if (out.length >= limit) break;
      if (!el.matches(INTERACTIVE) || !isVisible(el)) continue;
      const hay = [nameOf(el), el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("href"), (el as HTMLInputElement).value]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (hay.includes(q)) add(el);
    }
    // 2. page text
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && out.length < limit; n = walker.nextNode()) {
      if (!n.textContent?.toLowerCase().includes(q)) continue;
      const parent = n.parentElement;
      if (!parent || ["script", "style", "noscript"].includes(tag(parent)) || !isVisible(parent)) continue;
      add(parent.closest(INTERACTIVE) ?? parent);
    }
  } else {
    throw new Error("find: provide query (text) or selector (CSS).");
  }
  return out.length ? out.join("\n") : `No element found for ${JSON.stringify(query ?? selector)}.`;
}

function pageText(selector: string | undefined, maxChars: number): string {
  let root: HTMLElement | null;
  let source: string;
  if (selector) {
    root = document.querySelector<HTMLElement>(selector);
    if (!root) throw new Error(`No element matches ${selector}`);
    source = selector;
  } else {
    const main = document.querySelector<HTMLElement>("main, [role=main], article");
    const useMain = main && (main.innerText?.length ?? 0) > 500;
    root = useMain ? main : document.body;
    source = useMain ? `<${tag(main!)}> (main content)` : "<body>";
  }
  const full = (root?.innerText ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const body = full.length > maxChars ? `${full.slice(0, maxChars)}\n\n… [truncated: ${full.length} characters in total]` : full;
  return `${header()}\nSource: ${source}\n\n${body}`;
}

// ================================================================= indicator
// Like Claude in Chrome: while Claude is driving the tab, an orange border frames the page
// and a "Claude is driving this tab · Stop" pill is shown. Closed shadow root: the page can
// neither read nor modify it; styles through CSSOM and animation through WAAPI (not blocked by
// the sites' CSP).
const TITLE_MARK = "✳ ";
let indicator: HTMLElement | null = null;
let restoreTimer: ReturnType<typeof setTimeout> | undefined;
let titleObserver: MutationObserver | null = null;

function make<K extends keyof HTMLElementTagNameMap>(name: K, css: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(name);
  e.style.cssText = css;
  if (text) e.textContent = text;
  return e;
}

function showIndicator(markTitle: boolean): void {
  if (!indicator?.isConnected) {
    indicator?.remove();
    const host = make("div", "position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:block;");
    host.setAttribute("data-claude-zen-overlay", "");
    host.setAttribute("data-claude-zen-indicator", "");
    const root = host.attachShadow({ mode: "closed" });

    const frame = make("div",
      "position:absolute;inset:0;pointer-events:none;box-shadow:inset 0 0 0 2px rgba(201,100,66,.75),inset 0 0 22px rgba(201,100,66,.30);",
    );
    frame.animate([{ opacity: 0.5 }, { opacity: 1 }, { opacity: 0.5 }], { duration: 2600, iterations: Infinity, easing: "ease-in-out" });

    const pill = make("div",
      "position:absolute;left:50%;bottom:14px;transform:translateX(-50%);pointer-events:auto;display:flex;align-items:center;gap:9px;" +
        "padding:5px 5px 5px 12px;border-radius:999px;background:#1F1E1D;color:#FAF9F5;border:1px solid rgba(201,100,66,.8);" +
        "box-shadow:0 6px 22px rgba(0,0,0,.30);font:500 12.5px/1.2 system-ui,-apple-system,'Segoe UI',sans-serif;white-space:nowrap;" +
        "user-select:none;letter-spacing:normal;text-transform:none;",
    );
    const star = make("span", "color:#D97757;font-size:15px;line-height:1;", "✳");
    const label = make("span", "cursor:pointer;", "Claude is driving this tab");
    label.title = "Click to move to the top / bottom";
    label.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      const atTop = pill.style.top !== "";
      pill.style.top = atTop ? "" : "14px";
      pill.style.bottom = atTop ? "14px" : "";
    });
    const stop = make("button",
      "all:unset;cursor:pointer;padding:5px 11px;border-radius:999px;background:#C96442;color:#fff;font:600 12px/1.2 system-ui,-apple-system,sans-serif;",
      "Stop",
    );
    stop.title = "Block all Claude actions in Zen and release the tabs";
    stop.addEventListener("click", (e) => {
      // only a real human click counts: neither Claude (synthetic events) nor the page can trigger it
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      void browser.runtime.sendMessage({ indicator: "stop" } satisfies PageToBackground);
    });
    pill.append(star, label, stop);
    root.append(frame, pill);
    document.documentElement.appendChild(host);
    indicator = host;
  }
  if (markTitle) markTitleOn();
  else markTitleOff();
}

function hideIndicator(): void {
  indicator?.remove();
  indicator = null;
  markTitleOff();
}

function setIndicatorVisible(visible: boolean): void {
  if (!indicator) return;
  clearTimeout(restoreTimer);
  indicator.style.display = visible ? "block" : "none";
  // safety net in case after_capture never arrives
  if (!visible) restoreTimer = setTimeout(() => setIndicatorVisible(true), 4000);
}

/** Tab that could not be moved into the "Claude" tab group (pinned, folder…): ✳ mark in the title. */
function markTitleOn(): void {
  const apply = () => {
    if (!document.title.startsWith(TITLE_MARK)) document.title = TITLE_MARK + document.title;
  };
  apply();
  if (!titleObserver) {
    titleObserver = new MutationObserver(apply); // the page may rewrite its title (counters, SPAs…)
    titleObserver.observe(document.head ?? document.documentElement, { subtree: true, childList: true, characterData: true });
  }
}

function markTitleOff(): void {
  titleObserver?.disconnect();
  titleObserver = null;
  if (document.title.startsWith(TITLE_MARK)) document.title = document.title.slice(TITLE_MARK.length);
}

// =================================================================== actions
/** Orange border to show the user that Claude is acting, and a frame around the target element. */
function flash(el?: Element): void {
  try {
    const glow = document.createElement("div");
    glow.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;box-shadow:inset 0 0 0 3px rgba(201,100,66,.85),inset 0 0 24px rgba(201,100,66,.45);transition:opacity .6s;";
    glow.setAttribute("data-claude-zen-overlay", "");
    document.documentElement.appendChild(glow);
    let box: HTMLDivElement | null = null;
    if (el) {
      const r = el.getBoundingClientRect();
      box = document.createElement("div");
      box.style.cssText = `position:fixed;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;pointer-events:none;z-index:2147483647;border:2px solid #C96442;border-radius:4px;transition:opacity .6s;`;
      box.setAttribute("data-claude-zen-overlay", "");
      document.documentElement.appendChild(box);
    }
    setTimeout(() => {
      glow.style.opacity = "0";
      if (box) box.style.opacity = "0";
    }, 700);
    setTimeout(() => {
      glow.remove();
      box?.remove();
    }, 1400);
  } catch {
    /* purely visual */
  }
}

function deepElementFromPoint(x: number, y: number): Element | null {
  // skip our indicator: a coordinate click must never land on "Stop"
  let el = document.elementsFromPoint(x, y).find((e) => !isOverlay(e)) ?? null;
  while (el) {
    const sr = (el as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ?? el.shadowRoot;
    const inner = sr?.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

function mouse(target: Element, type: string, x: number, y: number, button: number, detail = 1): boolean {
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button, buttons: type.endsWith("down") ? 1 << button : 0, detail };
  const ev = type.startsWith("pointer") ? new PointerEvent(type, { ...init, pointerType: "mouse", isPrimary: true, pointerId: 1 }) : new MouseEvent(type, init);
  return target.dispatchEvent(ev);
}

function isFocusable(el: Element): boolean {
  return el.matches("a[href],button,input,select,textarea,[tabindex],[contenteditable='true'],[contenteditable='']");
}

async function click(c: Extract<ContentCommand, { cmd: "click" }>): Promise<string> {
  let el: Element | null;
  let x: number;
  let y: number;
  if (c.ref) {
    el = getEl(c.ref);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    x = r.left + r.width / 2;
    y = r.top + r.height / 2;
  } else {
    x = c.x ?? 0;
    y = c.y ?? 0;
    el = deepElementFromPoint(x, y);
    if (!el) throw new Error(`No element at point (${Math.round(x)}, ${Math.round(y)}): outside the window?`);
  }
  // A real click hits the topmost element: if a layer covers the target, report it.
  const top = deepElementFromPoint(x, y);
  let note = "";
  let target = el;
  if (top && top !== el && !el.contains(top)) {
    if (top.contains(el)) target = el;
    else note = `\nWarning: the element is covered by ${describe(top)} (banner, modal?). The click was sent to the target element anyway.`;
  } else if (top) {
    target = top;
  }
  const button = c.button === "right" ? 2 : c.button === "middle" ? 1 : 0;
  flash(el);
  mouse(target, "pointerover", x, y, button);
  mouse(target, "mouseover", x, y, button);
  const clicks = c.double ? 2 : 1;
  for (let i = 1; i <= clicks; i++) {
    mouse(target, "pointerdown", x, y, button, i);
    mouse(target, "mousedown", x, y, button, i);
    if (i === 1 && isFocusable(el)) (el as HTMLElement).focus({ preventScroll: true });
    mouse(target, "pointerup", x, y, button, i);
    mouse(target, "mouseup", x, y, button, i);
    if (button === 0) mouse(target, "click", x, y, button, i);
    else if (button === 1) mouse(target, "auxclick", x, y, button, i);
  }
  if (c.double) mouse(target, "dblclick", x, y, button, 2);
  if (button === 2) mouse(target, "contextmenu", x, y, button);
  return `${c.double ? "Double-clicked" : button === 2 ? "Right-clicked" : "Clicked"} ${describe(el)}${note}`;
}

function editableTarget(ref: string | undefined): HTMLElement {
  const el = (ref ? getEl(ref) : document.activeElement) as HTMLElement | null;
  if (!el || el === document.body) throw new Error("No target element: pass ref (a field obtained from read_page/find).");
  return el;
}

const KEYS: Record<string, { key: string; code: string; keyCode: number }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

interface Combo {
  key: string;
  code: string;
  keyCode: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

function parseCombo(combo: string): Combo {
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  const main = parts.pop() ?? "";
  const mods = parts.map((p) => p.toLowerCase());
  const known = KEYS[main.toLowerCase()];
  const single = main.length === 1 ? main : "";
  const base = known ?? {
    key: single || main,
    code: single ? (/[a-z]/i.test(single) ? `Key${single.toUpperCase()}` : /\d/.test(single) ? `Digit${single}` : "") : main,
    keyCode: single ? single.toUpperCase().charCodeAt(0) : 0,
  };
  return {
    ...base,
    ctrlKey: mods.includes("control") || mods.includes("ctrl"),
    shiftKey: mods.includes("shift"),
    altKey: mods.includes("alt") || mods.includes("option"),
    metaKey: mods.includes("meta") || mods.includes("cmd") || mods.includes("command"),
  };
}

function keyEvent(target: Element, type: "keydown" | "keypress" | "keyup", k: Combo): boolean {
  const charCode = type === "keypress" ? k.key.charCodeAt(0) : 0;
  return target.dispatchEvent(
    new KeyboardEvent(type, {
      key: k.key, code: k.code, keyCode: type === "keypress" ? charCode : k.keyCode, which: type === "keypress" ? charCode : k.keyCode,
      charCode, ctrlKey: k.ctrlKey, shiftKey: k.shiftKey, altKey: k.altKey, metaKey: k.metaKey,
      bubbles: true, cancelable: true, composed: true,
    } as KeyboardEventInit),
  );
}

function isTextField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  return tag(el) === "textarea" || (tag(el) === "input" && !["checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"].includes(inputType(el)));
}

function fireInput(el: Element, data: string | null, inputType: string): void {
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data, inputType }));
}

function moveFocus(backwards: boolean): void {
  const all = Array.from(document.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,[tabindex]:not([tabindex='-1']),[contenteditable='true']")).filter(
    (e) => !(e as HTMLButtonElement).disabled && isVisible(e),
  );
  if (!all.length) return;
  const i = all.indexOf(document.activeElement as HTMLElement);
  const next = all[(i + (backwards ? -1 : 1) + all.length) % all.length];
  next.focus();
}

/** Key press + minimal default behaviour (synthetic events have none). */
function pressKey(target: Element, k: Combo): void {
  const proceed = keyEvent(target, "keydown", k);
  const printable = k.key.length === 1 && !k.ctrlKey && !k.metaKey;
  if (proceed && (printable || k.key === "Enter")) keyEvent(target, "keypress", k);
  if (proceed) {
    const t = tag(target);
    if (k.key === "Enter") {
      if (t === "textarea" || (target as HTMLElement).isContentEditable) {
        if (t === "textarea") {
          const ta = target as HTMLTextAreaElement;
          ta.value += "\n";
          fireInput(ta, null, "insertLineBreak");
        } else document.execCommand("insertParagraph");
      } else if (t === "input" && (target as HTMLInputElement).form) {
        (target as HTMLInputElement).form!.requestSubmit();
      } else if (t === "a" || t === "button" || roleOf(target) === "button" || roleOf(target) === "link") {
        (target as HTMLElement).click();
      }
    } else if (k.key === "Tab") {
      moveFocus(k.shiftKey);
    } else if (k.key === " " && (roleOf(target) === "button" || roleOf(target) === "checkbox")) {
      (target as HTMLElement).click();
    } else if (k.key === "Backspace" && isTextField(target)) {
      target.value = target.value.slice(0, -1);
      fireInput(target, null, "deleteContentBackward");
    } else if ((k.ctrlKey || k.metaKey) && k.key.toLowerCase() === "a" && isTextField(target)) {
      target.select();
    } else if (printable && isTextField(target)) {
      target.value += k.key;
      fireInput(target, k.key, "insertText");
    } else if (["PageDown", "PageUp", "Home", "End"].includes(k.key) && !isTextField(target)) {
      const dir: Direction = k.key === "PageDown" ? "down" : k.key === "PageUp" ? "up" : k.key === "Home" ? "top" : "bottom";
      scroll(dir, undefined, undefined);
    }
  }
  keyEvent(target, "keyup", k);
}

function pressKeyCmd(key: string, ref: string | undefined): string {
  const target = ref ? getEl(ref) : document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
  if (ref) (target as HTMLElement).focus?.({ preventScroll: true });
  flash(ref ? target : undefined);
  pressKey(target, parseCombo(key));
  const now = document.activeElement && document.activeElement !== document.body ? `\nCurrent focus: ${describe(document.activeElement)}` : "";
  return `Key ${key} sent to ${target === document.body ? "the page" : describe(target)}${now}`;
}

async function typeText(ref: string | undefined, text: string, clear: boolean, submit: boolean): Promise<string> {
  const el = editableTarget(ref);
  el.scrollIntoView({ block: "center", behavior: "instant" });
  el.focus({ preventScroll: true });
  flash(el);
  const t = tag(el);

  if (t === "select") {
    const sel = el as HTMLSelectElement;
    const wanted = text.trim().toLowerCase();
    const opts = Array.from(sel.options);
    const opt =
      opts.find((o) => o.value === text || o.text.trim() === text.trim()) ??
      opts.find((o) => o.text.trim().toLowerCase() === wanted) ??
      opts.find((o) => o.text.toLowerCase().includes(wanted));
    if (!opt) throw new Error(`Option not found: ${JSON.stringify(text)}. Options: ${opts.map((o) => clean(o.text, 40)).join(" | ")}`);
    sel.value = opt.value;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return `Option ${JSON.stringify(clean(opt.text))} selected in ${describe(sel)}`;
  }

  if (isTextField(el)) {
    // From a Firefox content script, .value goes through the native setter (Xray view):
    // controlled inputs (React, Vue…) do see the change on the input event.
    if (clear && el.value) {
      el.value = "";
      fireInput(el, null, "deleteContentBackward");
    }
    if (text.length <= 300) {
      for (const ch of text) {
        const k = parseCombo(ch === "+" ? "+" : ch);
        if (ch === "+") Object.assign(k, { key: "+", code: "Equal", keyCode: 187 });
        const go = keyEvent(el, "keydown", k);
        if (go) {
          keyEvent(el, "keypress", k);
          el.value += ch;
          fireInput(el, ch, "insertText");
        }
        keyEvent(el, "keyup", k);
      }
    } else {
      el.value += text;
      fireInput(el, text, "insertFromPaste");
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (el.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    if (!clear) range.collapse(false);
    const s = getSelection();
    s?.removeAllRanges();
    s?.addRange(range);
    if (!document.execCommand("insertText", false, text)) {
      el.textContent = clear ? text : `${el.textContent ?? ""}${text}`;
      fireInput(el, text, "insertText");
    }
  } else {
    throw new Error(`${describe(el)} is not a text field. Check/uncheck with click, pick options with type on a <select>.`);
  }

  let out = `Typed text into ${describe(el)}`;
  if (submit) {
    pressKey(el, parseCombo("Enter"));
    out += "\nPressed Enter.";
  }
  return out;
}

function isScrollable(el: Element): boolean {
  const cs = getComputedStyle(el);
  const y = /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
  const x = /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
  return x || y;
}

function scrollerFor(start: Element | null): Element {
  for (let el = start; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (isScrollable(el)) return el;
  }
  return document.scrollingElement ?? document.documentElement;
}

function scroll(direction: Direction | undefined, amount: number | undefined, ref: string | undefined): string {
  let scroller: Element;
  if (ref) {
    const el = getEl(ref);
    if (!direction) {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      flash(el);
      return `Scrolled ${describe(el)} into view.`;
    }
    scroller = isScrollable(el) ? el : scrollerFor(el);
  } else {
    const root = document.scrollingElement ?? document.documentElement;
    // Apps (webmail, chat…) whose page doesn't scroll but an inner panel does.
    scroller = root.scrollHeight > innerHeight + 1 ? root : scrollerFor(deepElementFromPoint(innerWidth / 2, innerHeight / 2));
  }
  const isRoot = scroller === document.scrollingElement || scroller === document.documentElement;
  const viewH = isRoot ? innerHeight : scroller.clientHeight;
  const viewW = isRoot ? innerWidth : scroller.clientWidth;
  const dir = direction ?? "down";
  const opts: ScrollToOptions = { behavior: "instant" };
  if (dir === "top") scroller.scrollTo({ top: 0, behavior: "instant" });
  else if (dir === "bottom") scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
  else {
    const px = amount ?? Math.round((dir === "left" || dir === "right" ? viewW : viewH) * 0.8);
    if (dir === "down") opts.top = px;
    if (dir === "up") opts.top = -px;
    if (dir === "right") opts.left = px;
    if (dir === "left") opts.left = -px;
    scroller.scrollBy(opts);
  }
  const max = Math.max(0, scroller.scrollHeight - viewH);
  const what = isRoot ? "Page" : `Container ${describe(scroller)}`;
  return `${what}: scroll ${Math.round(scroller.scrollTop)} / ${max} px${scroller.scrollTop >= max - 1 ? " (at the bottom)" : ""}.`;
}

async function waitFor(text: string | undefined, selector: string | undefined, gone: boolean, timeoutMs: number): Promise<string> {
  if (!text && !selector) throw new Error("wait_for: provide text or selector.");
  const present = () => {
    if (selector) return Array.from(document.querySelectorAll(selector)).some(isVisible);
    return (document.body?.innerText ?? "").toLowerCase().includes(text!.toLowerCase());
  };
  const what = selector ? `selector ${selector}` : `text ${JSON.stringify(text)}`;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (present() !== gone) return `OK: ${what} ${gone ? "is gone" : "is present"} (${Date.now() - start} ms).`;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out (${timeoutMs} ms): ${what} ${gone ? "is still there" : "did not appear"}.`);
}
