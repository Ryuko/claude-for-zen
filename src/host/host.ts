// Native host: launched by Zen when the extension calls runtime.connectNative().
//
// - stdin/stdout: Firefox native messaging protocol (uint32 LE length + UTF-8 JSON).
//   stdout is reserved for this protocol: never log to it.
// - Unix socket: each Claude Code session (MCP server) connects to it and sends
//   JSON requests, one per line. The host relays them to the extension and sends
//   each response back to the right client.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { bridgeDir, logPath, socketPath } from "../node/paths.js";
import {
  PROTOCOL_VERSION,
  type ExtensionToHost,
  type HostToExtension,
  type ToolRequest,
  type ToolResponse,
} from "../shared/protocol.js";

const DIR = bridgeDir();
const SOCKET = socketPath();
const LOG = logPath();

fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
try {
  fs.chmodSync(DIR, 0o700);
} catch {
  /* folder provided by the user: leave it as is */
}

// -------------------------------------------------------------------- log
function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString()} [host ${process.pid}] ${parts
    .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
    .join(" ")}\n`;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1_000_000) {
      fs.renameSync(LOG, `${LOG}.1`);
    }
    fs.appendFileSync(LOG, line);
  } catch {
    /* logging must never bring the host down */
  }
}

// ---------------------------------------------------- extension side (stdio)
function sendToExtension(msg: HostToExtension): void {
  const json = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

let inBuf = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    if (inBuf.length < 4 + len) break;
    const raw = inBuf.subarray(4, 4 + len).toString("utf8");
    inBuf = inBuf.subarray(4 + len);
    try {
      onExtensionMessage(JSON.parse(raw) as ExtensionToHost);
    } catch (err) {
      log("unreadable message from the extension", String(err));
    }
  }
});
process.stdin.on("end", () => shutdown("stdin closed (Zen closed or extension reloaded)"));

// --------------------------------------------- Claude Code side (Unix socket)
interface Pending {
  socket: net.Socket;
  clientId: string;
}
const pending = new Map<string, Pending>();
const clients = new Set<net.Socket>();
let clientSeq = 0;
let standbyActive = false;

function broadcastStatus(): void {
  sendToExtension({
    kind: "status",
    clients: clients.size,
    hostVersion: PROTOCOL_VERSION,
    socketPath: path.resolve(SOCKET),
    ...(standbyActive ? { standby: STANDBY_MSG } : {}),
  });
}

function writeLine(socket: net.Socket, msg: unknown): void {
  if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
}

function onExtensionMessage(msg: ExtensionToHost): void {
  if (msg.kind === "hello") {
    log("extension connected", msg.extensionVersion);
    broadcastStatus();
    return;
  }
  if (msg.kind === "response") {
    const p = pending.get(msg.id);
    if (!p) return; // client left in the meantime
    pending.delete(msg.id);
    const reply: ToolResponse = { ...msg, id: p.clientId };
    writeLine(p.socket, reply);
  }
}

function onClientRequest(socket: net.Socket, tag: number, req: ToolRequest): void {
  const gid = `${tag}:${req.id}`;
  pending.set(gid, { socket, clientId: req.id });
  sendToExtension({ kind: "request", id: gid, tool: req.tool, args: req.args ?? {} });
}

const server = net.createServer((socket) => {
  const tag = ++clientSeq;
  clients.add(socket);
  log(`Claude Code session #${tag} connected (${clients.size} in total)`);
  broadcastStatus();

  socket.setEncoding("utf8");
  let rest = "";
  socket.on("data", (data: string) => {
    rest += data;
    let i: number;
    while ((i = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, i).trim();
      rest = rest.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as ToolRequest;
        if (msg.kind === "request") onClientRequest(socket, tag, msg);
      } catch (err) {
        log("unreadable line from a client", String(err));
      }
    }
  });
  const drop = () => {
    if (!clients.delete(socket)) return;
    for (const [gid, p] of pending) if (p.socket === socket) pending.delete(gid);
    log(`Claude Code session #${tag} disconnected (${clients.size} remaining)`);
    broadcastStatus();
  };
  socket.on("close", drop);
  socket.on("error", drop);
});

server.on("error", (err) => {
  log("socket server error", String(err));
  shutdown("socket unavailable");
});

// Only one Zen at a time is linked to Claude Code. If the socket is held by a live host
// (another Zen instance or profile), we don't steal it: we wait for it to be released.
// A socket left behind by a dead host (crash), however, is replaced.
const PIDFILE = `${SOCKET}.pid`;
const STANDBY_MSG =
  "Another Zen instance is already linked to Claude Code. This one will take over when the other one closes.";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Test connection: only for a host from an older version, which did not write a PID file. */
function probe(socketFile: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection(socketFile);
    const done = (alive: boolean) => {
      s.destroy();
      resolve(alive);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    setTimeout(() => done(false), 1000);
  });
}

async function socketHeldByAnother(): Promise<boolean> {
  if (!fs.existsSync(SOCKET)) return false;
  try {
    const pid = Number(fs.readFileSync(PIDFILE, "utf8").trim());
    if (pid && pid !== process.pid) return pidAlive(pid);
  } catch {
    /* no PID file */
  }
  return probe(SOCKET);
}

let standbyLogged = false;
let standbyTimer: ReturnType<typeof setTimeout> | undefined;
async function tryListen(): Promise<void> {
  if (closing) return;
  if (await socketHeldByAnother()) {
    if (!standbyLogged) log("socket held by another Zen instance: waiting");
    standbyLogged = true;
    standbyActive = true;
    broadcastStatus();
    standbyTimer = setTimeout(() => void tryListen(), 3000);
    return;
  }
  standbyActive = false;
  try {
    fs.unlinkSync(SOCKET); // orphaned socket
  } catch {
    /* missing */
  }
  server.listen(SOCKET, () => {
    try {
      fs.chmodSync(SOCKET, 0o600);
      fs.writeFileSync(PIDFILE, String(process.pid), { mode: 0o600 });
    } catch {
      /* ignore */
    }
    log(`listening on ${path.resolve(SOCKET)}`);
    broadcastStatus();
  });
}

let closing = false;
function shutdown(reason: string): void {
  if (closing) return;
  closing = true;
  clearTimeout(standbyTimer);
  log("shutting down:", reason);
  for (const s of clients) s.destroy();
  server.close();
  try {
    // only remove our own socket (a newer host may have replaced it)
    const st = fs.statSync(SOCKET);
    if (st.isSocket() && serverInode !== undefined && st.ino === serverInode) fs.unlinkSync(SOCKET);
  } catch {
    /* ignore */
  }
  try {
    if (fs.readFileSync(PIDFILE, "utf8").trim() === String(process.pid)) fs.unlinkSync(PIDFILE);
  } catch {
    /* ignore */
  }
  setTimeout(() => process.exit(0), 50);
}

let serverInode: number | undefined;
server.on("listening", () => {
  try {
    serverInode = fs.statSync(SOCKET).ino;
  } catch {
    /* ignore */
  }
});

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("uncaughtException", (err) => {
  log("uncaught exception", err.stack ?? String(err));
});

void tryListen();
