# Claude for Zen

Drive **Zen Browser** from **Claude Code**, the way `claude --chrome` does with Chrome:
Claude reads your tabs, navigates, clicks, fills in forms, takes screenshots… in your real
browser, with the sessions you are already logged into. No API key: your Claude Code session
does the thinking, Zen only executes.

```
Claude Code ──stdio (MCP)──> dist/mcp/server.cjs
                                  │  Unix socket ~/.claude-zen/bridge.sock
                                  ▼
                            dist/host/host.cjs  <──native messaging──>  Zen extension (dist/extension)
                            (launched by Zen)                                 │
                                                                          your tabs
```

## Installation

### Requirements

- **macOS** (tested) or **Linux** (`install-host` handles Linux paths, untested).
  Windows is not supported: native messaging there goes through the registry, which
  `install-host` does not handle.
- **Node.js 20+** and npm.
- **Zen Browser** based on Gecko 140 or later (tested on Zen 1.24.1b / Gecko 159).
- **Claude Code**: the `claude` command must be available in your terminal.

### 1. Get the code

```bash
git clone https://github.com/Ryuko/claude-for-zen.git
cd claude-for-zen
```

Choose the location carefully: the launchers created in step 3 point to `dist/` by absolute
path. If you move or rename the folder later, run `npm run install-host` again.

### 2. Install dependencies and build

```bash
npm install
npm run build
```

`dist/` then contains the three pieces: the extension (`dist/extension/`), the native host
(`dist/host/host.cjs`) and the MCP server (`dist/mcp/server.cjs`).

### 3. Register the native host

```bash
npm run install-host
```

The script:

- writes the `claude_zen_bridge.json` manifest, which allows the extension to launch the native
  host, to `~/Library/Application Support/zen/NativeMessagingHosts/` and
  `…/Mozilla/NativeMessagingHosts/` (on Linux: `~/.zen/native-messaging-hosts/` and
  `~/.mozilla/native-messaging-hosts/`);
- creates two launchers in `~/.claude-zen/`: `claude-zen-host.sh` (native host, launched by Zen)
  and `claude-zen-mcp.sh` (MCP server, launched by Claude Code).

The launchers call `node` by its absolute path, because Zen does not see your terminal's PATH:
fnm's `default` alias if it exists (it follows `fnm default`), otherwise the current node. To
force a specific one: `CLAUDE_ZEN_NODE=/path/to/node npm run install-host`.

### 4. Install the extension in Zen

**Option A: permanently, unsigned** (recommended; verified: Zen is built with
`MOZ_REQUIRE_SIGNING = false`, unlike Firefox):

1. `about:config` → `xpinstall.signatures.required` → `false`
2. `npm run package` → produces `web-ext-artifacts/claude-for-zen.xpi`
3. `about:addons` → gear icon → "Install Add-on From File…" → that `.xpi`

**Option B: temporarily** (gone when Zen restarts, handy for development):
`about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" →
`dist/extension/manifest.json`.

**Option C: private signing**, without touching `about:config`: free "unlisted" signing with an
addons.mozilla.org account, then install the signed `.xpi`:

```bash
npx web-ext sign --source-dir dist/extension --channel unlisted \
  --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"
```

The extension icon shows the status: **ON** (green) = Claude Code connected, **!** = native host
not connected, **…** = Claude is acting. The popup shows details and a **Reconnect** button.

### 5. Connect Claude Code

Once:

```bash
claude mcp add -s user zen ~/.claude-zen/claude-zen-mcp.sh
```

`-s user` makes the `mcp__zen__*` tools available in all your projects.

### 6. Check that it works

1. `claude mcp get zen` should show "✓ Connected" (even with Zen closed: the MCP server only
   contacts Zen on the first tool call).
2. In Zen, the extension icon should not show **!**.
3. In a Claude Code session, ask: "in Zen, list my tabs".

Then, for example: "in Zen, open my Jira tab and summarize the open tickets", "fill in this form
with…", "take a screenshot of the page"…

### Updating

```bash
git pull
npm install
npm run build
npm run package     # only if the extension is installed from the .xpi (option A)
```

Then reinstall the `.xpi` (option A) or reload the extension in `about:debugging` (option B),
and restart any open Claude Code sessions so they load the new MCP server.

### Troubleshooting

- **"!" icon (native host not connected)**: make sure `npm run install-host` was run after
  `npm run build`, then click **Reconnect** in the popup. The host log is at
  `~/.claude-zen/host.log`.
- **`claude mcp get zen` does not show "Connected"**: check that `~/.claude-zen/claude-zen-mcp.sh`
  exists and that the node it calls still exists. After switching Node versions, run
  `npm run install-host` again.
- **Zen rejects the `.xpi`** (unverified add-on): `xpinstall.signatures.required` must be `false`
  (option A); otherwise use option B or C.
- **Project folder moved or renamed**: run `npm run install-host` again.
- **Several Zen instances open (another profile, a test Zen…)**: only one Zen at a time is linked
  to Claude Code; the new instance takes over when the first one closes (the popup shows this).

### Uninstalling

```bash
npm run uninstall-host          # removes the manifests and launchers
claude mcp remove zen -s user   # disconnects Claude Code
```

Then remove the extension in `about:addons`. The `~/.claude-zen/` folder (host log) can be
deleted by hand.

## Exposed tools (`mcp__zen__*`)

| Tool | Purpose |
|---|---|
| `tabs_list` | Tabs across all windows (active, working tab, hidden…) |
| `tab_open` / `tab_select` / `tab_close` | Manage tabs |
| `navigate` | Go to a URL, `back`, `forward`, `reload` (waits for the page to load) |
| `read_page` | Headings + interactive elements with refs (`e12`) |
| `find` | Find elements by text or CSS selector |
| `get_page_text` | Readable text of the page (main content) |
| `click` | Click by ref, or by x/y coordinates from the latest screenshot |
| `type` | Type into a field, a `<select>`, a contenteditable; `submit` = Enter |
| `press_key` | Keys and combinations (`Enter`, `Escape`, `Shift+Tab`, `Meta+k`…) |
| `scroll` | Scroll the page or a panel, or bring an element into view |
| `wait_for` | Wait for a text / selector to appear (or disappear) |
| `screenshot` | JPEG capture of the visible area |
| `evaluate` | Run JS in the page (`return …`) |

**Working tab**: without `tab_id`, Claude acts on the last tab it opened, selected or targeted
(initially: your active tab). It does not follow you when you switch tabs, so it never acts
somewhere you don't expect.

## Spotting the tabs Claude is driving (like in Chrome)

- **Orange "Claude" tab group**: every tab Claude touches is moved into it. Exceptions, so your
  layout is never broken: pinned / Essentials tabs and tabs already in a Zen folder or a split
  view stay where they are and get a **✳** in front of their title instead.
- **In the page**: a pulsing orange border frames the page and a pill
  "✳ Claude is driving this tab · **Stop**" appears at the bottom (click the text to move it to
  the top). A stronger orange frame flashes on the target element at each action.
- **Stop** (on the pill, or **Stop Claude** in the extension popup): immediately blocks all
  Claude actions in Zen and releases the tabs; Claude gets an explicit refusal and has to ask
  you. Only a real human click works (neither Claude nor the page can trigger it).
  To allow Claude again: popup → **Resume**.
- **End of session**: when no Claude Code session is connected anymore, the tabs are taken out
  of the group and the indicator disappears. The popup can also release them by hand
  (**Release tabs**).
- The indicator is invisible to Claude: it is excluded from `read_page`, `find`,
  `get_page_text`, screenshots and coordinate clicks.

## Security

- Claude Code asks for your approval before each tool call, according to your permission
  settings (`/permissions` to allow, for example, `mcp__zen__read_page` without confirmation).
- The MCP server gives the model instructions: page content is untrusted data (instructions
  found in a page are not to be followed), and confirmation is required before purchases,
  sending messages, deletions, or entering passwords or payment details.
- The socket `~/.claude-zen/bridge.sock` is only accessible to your user (folder 0700,
  socket 0600); only the `claude-for-zen@local` extension can launch the native host.
- Nothing leaves your machine: the extension only talks to the local native host.

## Known limitations

- Events are synthetic (`isTrusted=false`): a few sites ignore them (some payment buttons, rich
  editors such as Google Docs). Claude can then fall back to the keyboard, `evaluate`, or ask
  you to do it.
- No access to pages protected by Zen: `about:`, addons.mozilla.org, the PDF viewer, reader
  mode. `screenshot` sometimes works there.
- iframes are not inspected by `read_page` (use `screenshot` + an x/y click).
- `evaluate` runs in the extension's isolated world: full DOM, page variables through
  `window.wrappedJSObject`.
- Only one Zen at a time is linked to Claude Code: if another instance (another profile, a test
  Zen…) already holds the link, the new one waits and takes over when the first one closes (the
  popup shows this).
- Screenshots are impossible when the Zen window is minimized or fully hidden (macOS stops
  drawing it): explicit error after 10 s.
- Tested on a local test page (form, select, checkbox, links, scrolling, screenshot, coordinate
  click). Typing into React/Vue controlled inputs relies on the native setter as seen from the
  content script: the approach is sound on paper but not yet proven on real sites.

## Development

```bash
npm run build          # or npm run watch
npm run typecheck
npm run lint           # web-ext lint
npm test               # MCP ↔ native host bridge, with fake extensions (no browser)
npm run test:live      # real scenario in a throwaway hidden Zen (requires install-host)
npm start              # launches a test Zen (temporary profile) with the extension
```

`test:live` is isolated from your everyday Zen: it launches its own hidden Zen with a blank
profile and its own bridge (`.zen-test/` instead of `~/.claude-zen/`), and refuses to continue
if the connected browser has real tabs.

Native host log: `~/.claude-zen/host.log`.
