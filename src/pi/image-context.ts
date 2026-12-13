import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Token limits do not bound the base64 bytes carried by screenshots. `maxImages`/`maxBase64Bytes` are the hard ceiling of one
 * request; when the tool images since the last pruning point exceed either, the request keeps only the newest suffix that fits
 * `keepImages`/`keepBase64Bytes` (the low-water marks), and that pruning point stays put until the ceiling is reached again.
 * Pruning in batches keeps the projected prefix of consecutive requests identical between pruning points, so the provider's
 * prompt cache is reused; a rolling window (`keep* = max*`) changes an early part of the prefix with every new image.
 *
 * Two refinements keep a prune from rewriting the whole conversation (docs/request-size.md):
 * - {@link ImageCacheAnchor}: the end of the last user turn before the oldest kept image is where the next prune first changes
 *   the request, so an explicit cache breakpoint there (cache-anchor.ts) lets the next prune read the cached prefix up to it.
 *   Anthropic serializes consecutive tool results as one user message, and a breakpoint inside a message is never read back,
 *   so the anchor is always the last tool result of a run that an assistant message follows (a message boundary).
 * - {@link ImageRebase}: when a compaction or an assignment clear already rewrites the request from some position on, kept images
 *   after that position are trimmed to the low-water marks at the same time, postponing the next (paid) prune.
 */
export interface ImageContextLimits { maxImages: number; maxBase64Bytes: number; keepImages?: number; keepBase64Bytes?: number }
export const IMAGE_CONTEXT_LIMITS = { maxImages: 8, maxBase64Bytes: 8 * 1024 * 1024, keepImages: 4, keepBase64Bytes: 4 * 1024 * 1024 } as const;
/**
 * Limits for a request orche cannot give an image cache anchor (every API but Anthropic Messages: cache-anchor.ts marks only that
 * body). Implicit caches such as Gemini's (CLIProxyAPI `gemini-4-neon-*`) read back only a whole earlier request, so a prune, which
 * changes the request at the oldest kept image, reads nothing but the system prompt and tools (2026-12-13 session: every one of
 * the 3 prunes read 8,313 of ~171k tokens, every request between prunes the whole previous prompt). A higher count ceiling makes
 * prunes rarer; the byte ceiling and the low-water marks stay, so the payload bound is the same. 20, not more: Anthropic models
 * (also reachable through these APIs) limit each image to 2000 px once a request carries more than 20.
 */
export const UNANCHORED_IMAGE_CONTEXT_LIMITS = { maxImages: 20, maxBase64Bytes: 8 * 1024 * 1024, keepImages: 4, keepBase64Bytes: 4 * 1024 * 1024 } as const;
/** The image limits of a request to `api` (the model's Pi API); without a known API the anchored defaults. */
export function imageContextLimitsFor(api: string | undefined): ImageContextLimits {
  return api === undefined || api === "anthropic-messages" ? IMAGE_CONTEXT_LIMITS : UNANCHORED_IMAGE_CONTEXT_LIMITS;
}
export const OMITTED_TOOL_IMAGE = "[Earlier tool image omitted from this request to limit payload size. The original remains in session history. Re-read a saved image or take a fresh observation if needed; do not repeat a state-changing action.]";

/**
 * A point where the request is rewritten anyway (a compaction, an assignment clear), in transcript message positions: the images
 * in messages before `before` existed at that moment, and the request changed from message `from` on.
 */
export interface ImageRebase { before: number; from: number }
/** In image-list terms: `images` tool images existed; images from index `from` on lay in the rewritten part. */
export interface ImageTrim { images: number; from: number }

/**
 * The tool result after which the next prune first changes the request: the last result of the nearest tool-result run that
 * ends before the oldest kept image's run, i.e. the last block of an Anthropic user message that an assistant message follows
 * ({@link endsUserTurn}). `toolCallId` is its (projected) call ID and `occurrence` its 1-based position among results with that
 * ID, so the matching provider block can be found even when call IDs repeat; `index` is its message position.
 */
export interface ImageCacheAnchor { index: number; toolCallId: string; occurrence: number }

const isReasoning = (block: { type: string }): boolean =>
  ["thinking", "redacted-thinking", "redacted_thinking", "reasoning"].includes(block.type);

/**
 * Index (into the chronological list of tool images) of the oldest image a request keeps. Replayed from the first image on, so
 * it depends only on the history (no stored state survives a reload/rebase): the pruning point moves only when the images since it
 * exceed a ceiling, then jumps forward to the newest suffix within the low-water marks. The newest image is always kept, even
 * when it alone is over the byte budget. With keep* = max* this is exactly the newest contiguous suffix within max*.
 *
 * `trims` are opportunistic low-water trims: once `images` images exist, and only if every kept image lies at or after `from`
 * (the rewritten part, so trimming changes nothing a cache could still serve), the pruning point jumps to the low-water suffix
 * as if the ceiling had been reached.
 */
export function keptImageStart(sizes: readonly number[], limits: ImageContextLimits, trims: readonly ImageTrim[] = []): number {
  const keepImages = limits.keepImages ?? limits.maxImages, keepBytes = limits.keepBase64Bytes ?? limits.maxBase64Bytes;
  const due = new Map<number, number>();
  for (const trim of trims) if (trim.images > 0 && trim.images <= sizes.length) due.set(trim.images, Math.min(due.get(trim.images) ?? Infinity, trim.from));
  let start = 0, bytes = 0;
  for (let i = 0; i < sizes.length; i++) {
    bytes += sizes[i]!;
    if (i - start + 1 > limits.maxImages || bytes > limits.maxBase64Bytes || (due.has(i + 1) && start >= due.get(i + 1)!)) {
      while (start < i && (i - start + 1 > keepImages || bytes > keepBytes)) bytes -= sizes[start++]!;
    }
  }
  return start;
}

/**
 * The rebase of the latest compaction in a context: Pi puts the summary first, then the kept messages (older than the summary)
 * and everything appended since. Derived from the history alone, so every later request (and a reopened session) agrees.
 */
export function compactionRebase(messages: readonly AgentMessage[]): ImageRebase | undefined {
  let summary = -1;
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.role === "compactionSummary") { summary = index; break; }
  if (summary < 0) return undefined;
  const at = (messages[summary] as { timestamp?: number }).timestamp;
  if (typeof at !== "number") return undefined;
  let before = summary + 1;
  while (before < messages.length && !(((messages[before] as { timestamp?: number }).timestamp ?? 0) > at)) before++;
  return { before, from: 0 };
}

/**
 * Request-only, provider-neutral image budget, independent of assignment boundaries and token compaction.
 * Keep a contiguous newest suffix of tool images chosen by {@link keptImageStart}; user attachments, tool text and raw history
 * are untouched.
 *
 * Removing input invalidates downstream signed reasoning. Conservatively omit that reasoning and its Responses
 * item IDs (not call IDs), as assignment projection does, keeping every call/result pair and all assistant text.
 */
export function projectImageContext<T extends readonly AgentMessage[]>(
  messages: T,
  limits: ImageContextLimits = IMAGE_CONTEXT_LIMITS,
  rebases: readonly ImageRebase[] = [],
): T | AgentMessage[] {
  return planImageContext(messages, limits, rebases).messages;
}

/**
 * {@link projectImageContext} plus the cache anchor of the projected request. `rebases` are the assignment clears of the
 * current transcript; the latest compaction is found in the messages themselves ({@link compactionRebase}).
 */
export function planImageContext<T extends readonly AgentMessage[]>(
  messages: T,
  limits: ImageContextLimits = IMAGE_CONTEXT_LIMITS,
  rebases: readonly ImageRebase[] = [],
): { messages: T | AgentMessage[]; anchor?: ImageCacheAnchor } {
  for (const [name, value] of Object.entries(limits)) {
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  }
  if ((limits.keepImages ?? 0) > limits.maxImages) throw new RangeError("keepImages must not exceed maxImages");
  if ((limits.keepBase64Bytes ?? 0) > limits.maxBase64Bytes) throw new RangeError("keepBase64Bytes must not exceed maxBase64Bytes");
  const positions: { index: number; block: number; size: number }[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "toolResult") continue;
    message.content.forEach((block, blockIndex) => {
      // Base64 is ASCII: its string length is its serialized data byte count (not decoded image bytes).
      if (block.type === "image") positions.push({ index, block: blockIndex, size: block.data.length });
    });
  }
  if (!positions.length) return { messages };
  const compaction = compactionRebase(messages);
  const trims = [...rebases, ...(compaction ? [compaction] : [])].map(rebase => ({
    images: positions.filter(position => position.index < rebase.before).length,
    from: firstAtOrAfter(positions, rebase.from),
  }));
  const start = keptImageStart(positions.map(position => position.size), limits, trims);
  const projected = omitImages(messages, positions, start);
  return { messages: projected, ...anchorBefore(projected, positions[start]!.index) };
}

function firstAtOrAfter(positions: readonly { index: number }[], index: number): number {
  const found = positions.findIndex(position => position.index >= index);
  return found < 0 ? positions.length : found;
}

/**
 * True when message `index` is a tool result that ends a user turn on the wire. Pi's Anthropic serializer merges consecutive
 * tool results into one user message (error-result images are appended after them) and drops errored or aborted assistant
 * messages, while held-back system messages are separate wire messages; so the result ends its user message, and that
 * message ends the turn, exactly when the next message that reaches the wire, skipping those, is an assistant message.
 * A result followed by another result, a user/custom message or nothing is not a boundary.
 */
export function endsUserTurn(messages: readonly AgentMessage[], index: number): boolean {
  if (messages[index]?.role !== "toolResult") return false;
  for (let next = index + 1; next < messages.length; next++) {
    const message = messages[next]!;
    if (message.role === "system") continue;
    if (message.role !== "assistant") return false;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    return true;
  }
  return false;
}

/**
 * The nearest tool result before message `kept` (the oldest kept image's result) that ends a user turn, in the projected
 * request. Results earlier in `kept`'s own run, or in a run that a user message follows, are skipped: a marker there would
 * sit inside an Anthropic message (or user turn) and is never read back.
 */
function anchorBefore(messages: readonly AgentMessage[], kept: number): { anchor?: ImageCacheAnchor } {
  for (let index = kept - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== "toolResult" || !endsUserTurn(messages, index)) continue;
    return { anchor: { index, toolCallId: message.toolCallId, occurrence: occurrenceOf(messages, index) } };
  }
  return {};
}

/** 1-based position of tool result `index` among the results with its call ID. */
export function occurrenceOf(messages: readonly AgentMessage[], index: number): number {
  const target = messages[index]!;
  if (target.role !== "toolResult") return 0;
  let occurrence = 0;
  for (let i = 0; i <= index; i++) {
    const other = messages[i]!;
    if (other.role === "toolResult" && other.toolCallId === target.toolCallId) occurrence++;
  }
  return occurrence;
}

function omitImages<T extends readonly AgentMessage[]>(
  messages: T, positions: readonly { index: number; block: number }[], start: number,
): T | AgentMessage[] {
  const omitted = new Map<number, Set<number>>();
  for (const position of positions.slice(0, start)) {
    let indices = omitted.get(position.index);
    if (!indices) omitted.set(position.index, indices = new Set());
    indices.add(position.block);
  }
  const earliest = start ? positions[0]!.index : messages.length;
  if (!omitted.size) return messages;

  const calls = new Map<string, string>();
  return messages.map((message, index) => {
    if (message.role === "assistant") {
      const removeReasoning = index > earliest && message.content.some(isReasoning);
      let changed = false;
      const content = message.content.flatMap<(typeof message.content)[number]>(block => {
        if (removeReasoning && isReasoning(block)) { changed = true; return []; }
        if (block.type !== "toolCall") return [block];
        const id = removeReasoning ? block.id.split("|")[0]! : block.id;
        // Track each occurrence: providers may reuse call IDs.
        calls.set(block.id, id);
        if (id === block.id) return [block];
        changed = true;
        return [{ ...block, id }];
      });
      return changed ? structuredClone({ ...message, content: content.length ? content : [{ type: "text" as const, text: "[earlier reasoning omitted]" }] }) : message;
    }
    if (message.role !== "toolResult") return message;
    const indices = omitted.get(index);
    const toolCallId = calls.get(message.toolCallId) ?? message.toolCallId;
    if (!indices && toolCallId === message.toolCallId) return message;
    return structuredClone({
      ...message, toolCallId,
      content: message.content.map((block, blockIndex) => indices?.has(blockIndex) ? { type: "text" as const, text: OMITTED_TOOL_IMAGE } : block),
    });
  });
}
