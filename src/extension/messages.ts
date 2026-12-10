// Commands sent by the background script to the script injected into the page.

export type Direction = "up" | "down" | "left" | "right" | "top" | "bottom";

export type ContentCommand =
  | { cmd: "ping" }
  /** Before a screenshot: measure the window and hide our visual markers. */
  | { cmd: "viewport"; hide?: boolean }
  /** After a screenshot: show the indicator again. */
  | { cmd: "after_capture" }
  /** "Claude is driving this tab" indicator (border + pill), and ✳ mark in the title if requested. */
  | { cmd: "indicator"; on: boolean; markTitle?: boolean }
  | { cmd: "read_page"; viewport_only?: boolean; max_elements?: number }
  | { cmd: "find"; query?: string; selector?: string; limit?: number }
  | { cmd: "get_page_text"; selector?: string; max_chars?: number }
  | { cmd: "click"; ref?: string; x?: number; y?: number; button?: "left" | "right" | "middle"; double?: boolean }
  | { cmd: "type"; ref?: string; text: string; clear?: boolean; submit?: boolean }
  | { cmd: "press_key"; key: string; ref?: string }
  | { cmd: "scroll"; direction?: Direction; amount?: number; ref?: string }
  | { cmd: "wait_for"; text?: string; selector?: string; gone?: boolean; timeout_ms?: number };

export type ContentReply<T = unknown> = { ok: true; value: T } | { ok: false; error: string };

/** Messages from the page script to the background. */
export type PageToBackground = { indicator: "stop" };

export interface Viewport {
  width: number;
  height: number;
  dpr: number;
}
