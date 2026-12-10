// Messages exchanged between the three pieces of the bridge:
//
//   MCP server  ──(Unix socket, one JSON per line)──>  native host  ──(native messaging)──>  Zen extension
//
// The format is the same on both links; the native host only routes.

/** Native host name, as registered in NativeMessagingHosts. */
export const HOST_NAME = "claude_zen_bridge";

/** Extension id (browser_specific_settings.gecko.id). */
export const EXTENSION_ID = "claude-for-zen@local";

export const PROTOCOL_VERSION = 1;

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** MCP -> host -> extension: run a tool. */
export interface ToolRequest {
  kind: "request";
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Extension -> host -> MCP: result of a tool. */
export type ToolResponse =
  | { kind: "response"; id: string; ok: true; content: ToolContent[] }
  | { kind: "response"; id: string; ok: false; error: string };

/** Host -> extension: number of connected Claude Code sessions. */
export interface HostStatus {
  kind: "status";
  clients: number;
  hostVersion: number;
  socketPath: string;
  /** Present if another Zen instance already holds the socket: this host is waiting its turn. */
  standby?: string;
}

/** Extension -> host, on connection. */
export interface ExtensionHello {
  kind: "hello";
  extensionVersion: string;
  protocol: number;
}

export type HostToExtension = ToolRequest | HostStatus;
export type ExtensionToHost = ToolResponse | ExtensionHello;
