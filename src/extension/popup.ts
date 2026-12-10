interface PublicState {
  connected: boolean;
  clients: number;
  lastError: string | null;
  socketPath: string | null;
  busy: number;
  version: string;
  working: { id: number; title: string; url: string } | null;
  paused: boolean;
  controlledTabs: number;
}

const $ = (id: string) => document.getElementById(id)!;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function render(s: PublicState): void {
  $("version").textContent = `v${s.version}`;
  $("host-dot").className = `dot ${s.connected ? "ok" : ""}`;
  $("host").textContent = s.connected
    ? `Native host connected${s.socketPath ? ` (${s.socketPath})` : ""}`
    : `Native host not connected: ${s.lastError ?? "?"}`;
  $("clients-dot").className = `dot ${s.clients > 0 ? "ok" : ""}`;
  $("clients").textContent = s.connected
    ? s.clients > 0
      ? `${plural(s.clients, "Claude Code session")} connected${s.busy ? " — action in progress" : ""}`
      : "No Claude Code session connected"
    : "—";
  $("working").textContent = s.paused
    ? "Claude is stopped"
    : s.controlledTabs > 0
      ? `${plural(s.controlledTabs, "tab")} driven by Claude${s.working ? ` — current: ${s.working.title || s.working.url}` : ""}`
      : "No tab driven by Claude";
  $("paused").classList.toggle("hidden", !s.paused);
  $("stop").classList.toggle("hidden", s.paused);
  $("resume").classList.toggle("hidden", !s.paused);
  $("release").classList.toggle("hidden", s.paused || s.controlledTabs === 0);
  $("help").classList.toggle("hidden", s.connected);
  $("help-mcp").classList.toggle("hidden", !s.connected || s.clients > 0);
}

async function send(popup: string): Promise<void> {
  render((await browser.runtime.sendMessage({ popup })) as PublicState);
}

$("reconnect").addEventListener("click", () => {
  $("host").textContent = "Reconnecting…";
  void send("reconnect");
});
$("stop").addEventListener("click", () => void send("stop"));
$("resume").addEventListener("click", () => void send("resume"));
$("release").addEventListener("click", () => void send("release"));

void send("status");
setInterval(() => void send("status"), 1500);
