import { homedir } from "node:os";
import { join } from "node:path";

/** Working folder of the bridge (socket + log). Can be overridden for tests. */
export function bridgeDir(): string {
  return process.env.CLAUDE_ZEN_DIR ?? join(homedir(), ".claude-zen");
}

/**
 * Path of the Unix socket. CLAUDE_ZEN_SOCKET allows a short relative path
 * (macOS limits socket paths to ~104 characters).
 */
export function socketPath(): string {
  return process.env.CLAUDE_ZEN_SOCKET ?? join(bridgeDir(), "bridge.sock");
}

export function logPath(): string {
  return join(bridgeDir(), "host.log");
}
