import { RouteConfigError } from "../orchestration/routing.js";
import type { DirectTools } from "./mode.js";

/**
 * Lean direct mode and main's default bash timeout (docs/direct-mode.md).
 *
 * The 2026-12-06 A/B/C benchmark (docs/stage-eval-abc-2026-12-06.md) measured `orche direct` against plain Pi on the same tasks:
 * - five tools (find, ls, ast_search, ast_rewrite, diagnostics) were never called in 24 direct runs but added about 7 KB of
 *   schemas to every request (`direct.tools`, mode.ts LEAN_DIRECT_OFF);
 * - orche's anchored `edit` was rejected in 14 of 76 direct calls (stale or missing LINE#TAG anchors, text passed as an anchor),
 *   Pi's native `edit` in 2 of 55 plain-Pi calls, and direct read 3x as often (`direct.readEdit`);
 * - two already-passing runs were lost because an unbounded `npm test` after `git stash` ran until the 120-minute harness guard:
 *   main's Pi bash has no default timeout (`bashTimeout`).
 */

export type DirectReadEdit = "native" | "anchored";
export interface DirectSettings {
  /** `lean` (default): direct mode's request carries none of mode.ts LEAN_DIRECT_OFF; `full`: they stay active as before. */
  tools: DirectTools;
  /** `native` (default): direct mode uses Pi's own read/edit (exact-text edits); `anchored`: orche's LINE#TAG read/edit as before. */
  readEdit: DirectReadEdit;
}
export const DEFAULT_DIRECT: Readonly<DirectSettings> = { tools: "lean", readEdit: "native" };

/** `direct` in orche.config.json: `{ "tools": "lean" | "full", "readEdit": "native" | "anchored" }`, both optional. */
export function parseDirectConfig(value: unknown): DirectSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.direct: expected object");
  const settings = value as Record<string, unknown>;
  const unknown = Object.keys(settings).filter(key => key !== "tools" && key !== "readEdit");
  if (unknown.length) throw new RouteConfigError(`config.direct: unknown field ${unknown.join(", ")}`);
  if (settings.tools !== undefined && settings.tools !== "lean" && settings.tools !== "full") throw new RouteConfigError('config.direct.tools: expected "lean" or "full"');
  if (settings.readEdit !== undefined && settings.readEdit !== "native" && settings.readEdit !== "anchored") throw new RouteConfigError('config.direct.readEdit: expected "native" or "anchored"');
  return {
    tools: (settings.tools as DirectTools | undefined) ?? DEFAULT_DIRECT.tools,
    readEdit: (settings.readEdit as DirectReadEdit | undefined) ?? DEFAULT_DIRECT.readEdit,
  };
}

export interface BashTimeoutSettings {
  /** Default true. */
  enabled: boolean;
  /** Seconds a main-session bash call without its own `timeout` may run (default 120). */
  seconds: number;
}
export const DEFAULT_BASH_TIMEOUT: Readonly<BashTimeoutSettings> = { enabled: true, seconds: 120 };
/** Accepted `bashTimeout.seconds`: one second to one day. */
export const BASH_TIMEOUT_RANGE = { min: 1, max: 86_400 } as const;

/** `bashTimeout` in orche.config.json: `{ "enabled": boolean, "seconds": integer }`, both optional. */
export function parseBashTimeoutConfig(value: unknown): BashTimeoutSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.bashTimeout: expected object");
  const settings = value as Record<string, unknown>;
  const unknown = Object.keys(settings).filter(key => key !== "enabled" && key !== "seconds");
  if (unknown.length) throw new RouteConfigError(`config.bashTimeout: unknown field ${unknown.join(", ")}`);
  if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") throw new RouteConfigError("config.bashTimeout.enabled: expected boolean");
  const seconds = settings.seconds;
  if (seconds !== undefined && (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < BASH_TIMEOUT_RANGE.min || seconds > BASH_TIMEOUT_RANGE.max))
    throw new RouteConfigError(`config.bashTimeout.seconds: expected an integer from ${BASH_TIMEOUT_RANGE.min} to ${BASH_TIMEOUT_RANGE.max}`);
  return {
    enabled: (settings.enabled as boolean | undefined) ?? DEFAULT_BASH_TIMEOUT.enabled,
    seconds: (seconds as number | undefined) ?? DEFAULT_BASH_TIMEOUT.seconds,
  };
}

/**
 * Give a main-session `bash` call without a `timeout` the default (Pi 1.8 lets a `tool_call` handler mutate `event.input`; Pi's
 * own bash then enforces it: process-tree kill, abort signal and output pipeline unchanged). A `timeout` the model passed is kept
 * as it is, also an invalid one (Pi rejects that itself). Returns the seconds applied, or undefined when nothing changed.
 */
export function applyDefaultBashTimeout(toolName: string, input: Record<string, unknown>, settings: BashTimeoutSettings): number | undefined {
  if (toolName !== "bash" || !settings.enabled) return undefined;
  if (input.timeout !== undefined && input.timeout !== null) return undefined;
  input.timeout = settings.seconds;
  return settings.seconds;
}

/** Appended to a bash result that hit the default timeout, so the model knows the limit was orche's and how to lift it. */
export function defaultTimeoutNote(seconds: number): string {
  return `[orche: this bash call gave no timeout, so the main session's default of ${seconds} s applied (bashTimeout in orche.config.json). If the command legitimately needs longer, run it again with an explicit larger timeout; otherwise find out why it does not finish (a hanging test, a prompt waiting for input, a server that never exits).]`;
}

/** Whether a tool result is Pi bash's timeout error ("Command timed out after N seconds"). */
export function isBashTimeout(content: readonly { type: string; text?: string }[], isError: boolean | undefined): boolean {
  return !!isError && content.some(block => block.type === "text" && /Command timed out after \d+(?:\.\d+)? seconds/.test(block.text ?? ""));
}
