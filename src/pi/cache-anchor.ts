import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageCacheAnchor } from "./image-context.js";

/**
 * Explicit prompt-cache breakpoint at the image pruning boundary of Anthropic Messages requests (docs/request-size.md).
 *
 * Pi marks the system prompt, the last tool and the last message block. A prune rewrites the request from the oldest kept
 * image's result on, and that position is far behind any breakpoint Pi wrote, so without a breakpoint of its own the
 * provider serves only the system prompt and tools from cache and every prune rewrites the whole conversation. The anchor puts
 * one more `cache_control` (a copy of Pi's own marker, so the same TTL) on the request:
 *
 * - **Message boundary.** The marker goes on the last block of the user message that holds the anchor's `tool_result` (Pi merges
 *   consecutive tool results into one user message), and only when the next wire message is not another user message
 *   (image-context.ts picks a result that an assistant message follows). Observed: a marker on the first or a middle
 *   `tool_result` of a merged message was never read back (0/18), one on the last block was (116/140).
 * - **Prune-turn handoff.** A later request reads an entry only when that entry's breakpoint is marked on it or lies within the
 *   ~20 blocks a breakpoint looks back. Steady requests mark the current anchor A_k. When the anchor moves (the prune request,
 *   which rewrites the request after A_k), A_{k+1} lies up to hundreds of messages after A_k, beyond that lookback, so marking
 *   A_{k+1} right away would miss A_k's entry and rewrite everything after the system prompt. The prune request therefore still
 *   marks A_k (it reads the prefix up to A_k; Pi's last-block marker writes the rest), and the requests after it mark A_{k+1},
 *   whose prefix the prune request's last-block entry now serves. A_k is kept only while the outgoing wire messages through
 *   its message are unchanged (a fingerprint recorded when it was marked, {@link withCacheAnchor}): a compaction (which also
 *   resets the state, {@link resetCacheAnchor}), an assignment projection that rewrites before it, or its removal hands over
 *   to A_{k+1} at once. Only a boundary a request actually carried, on a request the provider answered
 *   ({@link commitCacheAnchor}), is handed over, so a failed prune request is retried with A_k again.
 * - **Budget.** Anthropic accepts at most four marked blocks. CLIProxyAPI moves Pi's system prompt into `messages[1]`, adds
 *   its own system block and then enforces four by dropping, in order, non-last system, non-last tool and the earliest
 *   message markers: with Pi's four (system, last tool, anchor, last message) it drops the moved system prompt's marker and
 *   keeps the anchor, while a fifth Pi marker would cost the anchor. So there is never more than one anchor marker per
 *   request: the handoff swaps which boundary is marked instead of adding a second one, and no intermediate anchors are
 *   added. The anchor is added only while fewer than four markers are present (Pi's OAuth layout already uses four) and
 *   never on a request without markers (caching disabled). A provider error about the limit disables anchors for the session
 *   ({@link isCacheControlLimitError}); the retried request is sent without one.
 */
export const MAX_CACHE_CONTROL_BLOCKS = 4;

/** A boundary a request marked: the anchor and a fingerprint of the wire messages up to and including its message. */
export interface MarkedCacheAnchor { anchor: ImageCacheAnchor; prefix: string }
/** One request: the anchor image-context.ts planned for it, and the boundary its payload actually carried (if any). */
export interface CacheAnchorRequest { planned?: ImageCacheAnchor; marked?: MarkedCacheAnchor }
export interface CacheAnchorState {
  /** The anchor planned for the request being sent (A_k, or A_{k+1} once the anchor moved). */
  anchor?: ImageCacheAnchor;
  /** On the request where the planned anchor moves: the boundary the last answered request marked (A_k), tried first. */
  handoff?: MarkedCacheAnchor;
  disabled: boolean;
  /** The last request the provider answered: the cache holds the entry it marked. */
  sent?: CacheAnchorRequest;
  /** The request in flight, committed to `sent` when the provider answers. */
  pending?: CacheAnchorRequest;
}
export const createCacheAnchorState = (): CacheAnchorState => ({ disabled: false });

const sameAnchor = (a: ImageCacheAnchor | undefined, b: ImageCacheAnchor | undefined): boolean =>
  a === b || (!!a && !!b && a.index === b.index && a.toolCallId === b.toolCallId && a.occurrence === b.occurrence);

/**
 * Called by the context hook with the anchor image-context.ts planned for the request about to be sent. The planned anchor is
 * marked, except on the request where it moves (a prune, or a rewrite such as a compaction): then the boundary the last
 * answered request actually marked (A_k) is tried first and kept only while the outgoing wire prefix through it is unchanged
 * ({@link withCacheAnchor}), so this request still reads A_k's entry; the request after it marks A_{k+1}. One anchor either way.
 * A request that marked nothing (caching off, budget full, anchors disabled) leaves nothing to hand over.
 */
export function chooseCacheAnchor(state: CacheAnchorState, planned: ImageCacheAnchor | undefined): void {
  const sent = state.sent;
  state.anchor = planned;
  state.handoff = planned && sent?.marked && !sameAnchor(sent.planned, planned) && !sameAnchor(sent.marked.anchor, planned) ? sent.marked : undefined;
  state.pending = planned ? { planned } : {};
}

/** The provider answered the pending request: the entry it marked exists, so the next request may advance from it. */
export function commitCacheAnchor(state: CacheAnchorState): void {
  if (!state.pending) return;
  state.sent = state.pending;
  state.pending = undefined;
}

/** Only an answered request can advance the handoff. A marker-budget rejection disables anchors for this session. */
export function finishCacheAnchor(state: CacheAnchorState, message: AgentMessage): void {
  if (message.role !== "assistant") return;
  if (message.stopReason !== "error" && message.stopReason !== "aborted") commitCacheAnchor(state);
  else if (state.pending?.marked && message.stopReason === "error" && isCacheControlLimitError(message.errorMessage)) state.disabled = true;
}

/** Forget every marked boundary (a compaction rewrote the request): the next request marks its planned anchor directly. */
export function resetCacheAnchor(state: CacheAnchorState): void {
  state.anchor = state.handoff = state.sent = state.pending = undefined;
}

type Block = Record<string, unknown> & { type?: unknown; cache_control?: unknown; content?: unknown };
type Message = Record<string, unknown> & { role?: unknown; content?: unknown };

/** Same normalization as Pi's anthropic-messages adapter applies to tool call IDs. */
export const anthropicToolId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const blocksOf = (value: unknown): Block[] => Array.isArray(value) ? value.filter(isObject) as Block[] : [];

/** Marked blocks in system, tools, message blocks and blocks nested in tool results. */
export function countCacheControl(payload: Record<string, unknown>): number {
  let count = 0;
  const visit = (block: Block, nested: boolean) => {
    if (block.cache_control !== undefined) count++;
    if (!nested && block.type === "tool_result") for (const inner of blocksOf(block.content)) visit(inner, true);
  };
  for (const block of blocksOf(payload.system)) visit(block, true);
  for (const tool of blocksOf(payload.tools)) visit(tool, true);
  for (const message of blocksOf(payload.messages) as Message[]) for (const block of blocksOf(message.content)) visit(block, false);
  return count;
}

/** The marker Pi wrote last (message, then system, then tools): copied so the anchor has the same type and TTL. */
function template(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const messages = blocksOf(payload.messages) as Message[];
  for (let m = messages.length - 1; m >= 0; m--) {
    const blocks = blocksOf(messages[m]!.content);
    for (let b = blocks.length - 1; b >= 0; b--) if (isObject(blocks[b]!.cache_control)) return blocks[b]!.cache_control as Record<string, unknown>;
  }
  for (const list of [payload.system, payload.tools]) {
    const marked = blocksOf(list).filter(block => isObject(block.cache_control));
    if (marked.length) return marked.at(-1)!.cache_control as Record<string, unknown>;
  }
  return undefined;
}

/** Fingerprint of wire messages `0..end`, markers stripped (they move between requests; the cached content must not). */
function prefixOf(messages: readonly unknown[], end: number): string {
  return createHash("sha256").update(JSON.stringify(messages.slice(0, end + 1), (key, value) => key === "cache_control" ? undefined : value)).digest("hex");
}

/** Message and block of the anchor's `tool_result` when it ends its user message (and user turn) and can take a marker. */
function locate(messages: readonly unknown[], anchor: ImageCacheAnchor): { m: number; last: number } | undefined {
  const ids = new Set([anchor.toolCallId, anthropicToolId(anchor.toolCallId)]);
  let seen = 0;
  for (let m = 0; m < messages.length; m++) {
    const message = messages[m];
    if (!isObject(message) || message.role !== "user" || !Array.isArray(message.content)) continue;
    const content = message.content as unknown[];
    for (let b = 0; b < content.length; b++) {
      const block = content[b];
      if (!isObject(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string" || !ids.has(block.tool_use_id)) continue;
      if (++seen !== anchor.occurrence) continue;
      // Never inside a message or a user turn: a breakpoint there is not read back. Error-result images Pi appends after the
      // results belong to the same message, so the marker goes on its last block.
      if (content.slice(b + 1).some(later => isObject(later) && later.type === "tool_result")) return undefined;
      const next = messages[m + 1];
      if (isObject(next) && next.role === "user") return undefined;
      const last = content.length - 1, target = content[last];
      if (!isObject(target) || target.cache_control !== undefined) return undefined;
      return { m, last };
    }
  }
  return undefined;
}

/**
 * The payload with one anchor marked on the last block of the user message holding the anchor's `tool_result`, or undefined
 * when nothing changes: not an Anthropic Messages body, no anchor, anchors disabled, caching off, the marker budget full, the
 * anchor result not found, not at a message boundary (a later `tool_result` in its message, or a user message right after
 * it), or already marked. The handoff boundary ({@link chooseCacheAnchor}) is marked instead of the planned anchor when it
 * still ends the same wire prefix; otherwise the planned anchor is. The marked boundary is recorded as pending in `state`
 * (deterministic, so a repeated payload hook for the same request marks the same block). The input is never mutated.
 */
export function withCacheAnchor(payload: unknown, state: CacheAnchorState | undefined): unknown {
  if (!state?.anchor || state.disabled || !isObject(payload) || !Array.isArray(payload.messages)) return undefined;
  const marker = template(payload);
  if (!marker || countCacheControl(payload) >= MAX_CACHE_CONTROL_BLOCKS) return undefined;
  const messages = payload.messages as unknown[];
  let chosen: { anchor: ImageCacheAnchor; m: number; last: number; prefix?: string } | undefined;
  if (state.handoff) {
    const found = locate(messages, state.handoff.anchor);
    const prefix = found && prefixOf(messages, found.m);
    if (found && prefix === state.handoff.prefix) chosen = { anchor: state.handoff.anchor, ...found, prefix };
  }
  if (!chosen) {
    const found = locate(messages, state.anchor);
    if (found) chosen = { anchor: state.anchor, ...found };
  }
  if (!chosen) return undefined;
  const message = messages[chosen.m] as Message, content = message.content as Block[];
  const nextContent = [...content];
  nextContent[chosen.last] = { ...content[chosen.last]!, cache_control: { ...marker } };
  const nextMessages = [...messages];
  nextMessages[chosen.m] = { ...message, content: nextContent };
  state.pending = { ...state.pending, marked: { anchor: chosen.anchor, prefix: chosen.prefix ?? prefixOf(messages, chosen.m) } };
  return { ...payload, messages: nextMessages };
}

/** Provider rejection of a request with too many `cache_control` blocks. */
export function isCacheControlLimitError(message: string | undefined): boolean {
  return !!message && /maximum of \d+ blocks with cache_control/i.test(message);
}
