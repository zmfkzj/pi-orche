/**
 * Model-driven context management of main in direct mode (docs/direct-mode.md "Context"), FreeHand-style in part: instead of a
 * compaction summary (`ctx.compact()`, main-compaction.ts) when main's context passes its limit, the model itself decides what of its
 * own context it no longer needs and prunes it, through Pi's native append-only `context_edit` entries.
 *
 * - The limit is main's compaction threshold (`mainCompaction` usageRatio / maxTokens of the current model's window, Pi's own
 *   estimate `ctx.getContextUsage()`). `context_prune` is declared from the start of the session ({@link ModelContext.activate}):
 *   the tool list is part of the prefix Anthropic binds thinking blocks to, so declaring it mid-session dropped every earlier
 *   thinking block (`prefix_binding_mismatch`) and rewrote the whole prompt cache (2026-12-06 agent_workflow: 65 blocks at once).
 * - Only above the limit, and only when some result is worth pruning, a request-local note (never persisted) goes at the end of
 *   some requests: usage, the limit, and those results with their entry ids, asking to prune them before anything else, all in
 *   one call. Nothing is forced: the run is never interrupted and no turn is started for it. Every prune changes the conversation
 *   before the reasoning that follows the pruned result, so the provider drops that reasoning from later requests; pruning once,
 *   at the limit, replaces the earlier invitation to prune from 80% of the limit on, which lost it on every prune.
 * - The note is spaced ({@link noteDue}): never on two requests in a row, at once when it first applies and then every
 *   {@link NOTE_EVERY} requests. Pi marks the last message block for the prompt cache, which is the note: the entry a note request
 *   writes ends in a note that later requests no longer carry, so it is never read again. A later request reads the entry of the
 *   last request without a note, found within the provider's ~20-block lookback. A note on every request left no such entry: on
 *   2026-12-07 (edge_emule, bts/claude-opus-5-5 over CLIProxyAPI, ~237k context above the limit) each of 18 requests in a row read
 *   only the system prompt and rewrote the whole conversation.
 * - Only results worth pruning are listed ({@link worthPruning}): a prune rewrites the cache from the pruned result on, which costs
 *   the write price on everything after it, against the read price it saves on each later request ({@link PRUNE_HORIZON_REQUESTS},
 *   the model's own cache prices). On 2026-12-07 (edge_emule) prunes of 1-4k tokens each rewrote ~200k cached tokens.
 * - Only when pruning can bring main back under the limit ({@link pruneReachesLimit}: every result worth pruning, minus what a
 *   replacement keeps). Otherwise no note: small prunes cannot help, and each would still cost the reasoning after it (2026-12-07
 *   edge_emule after the reload: ~400k against a 300k limit, candidates of 0.4-1.8k tokens, 7 one-result prunes in 4 minutes).
 *   main-compaction.ts then compacts through Pi's `ctx.compact()` as with `mainCompaction.direct: "api"`
 *   ({@link ModelContext.beyondPruning}), or tells the user once to run /compact when it cannot.
 * - `context_prune` takes entry ids and a short note of what to keep. It replaces only the CONTENT of earlier tool results (never
 *   assistant messages or user input), so every tool call keeps its result and the conversation stays valid for the provider. The
 *   edits are queued and appended at the end of the turn (`turn_end` boundary drafts, after Pi persisted the turn), so they apply
 *   from the next request; the raw transcript, the UI and exports keep the original output (Pi's context_edit semantics), and a
 *   reload or resume keeps the edits.
 * - Pi's own compaction (settings `compaction`) and overflow recovery are untouched; orche's ratio compaction is off in direct with
 *   this strategy (`mainCompaction.direct: "model"`, the default; `"api"` keeps compacting through Pi).
 */
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CONTEXT_TOOL } from "./mode.js";

/** `customType` of the request-local note (never persisted). */
export const MODEL_CONTEXT_NOTE_TYPE = "orche-context";
/** Earlier tool results listed in the note (largest first). */
export const LISTED_ENTRIES = 12;
/** Tool results shorter than this are not listed (pruning them saves little). */
export const MIN_LISTED_CHARS = 1_500;
/** Edits one call may queue. */
export const MAX_EDITS = 50;
/** Longest note the model may keep per pruned result. */
export const MAX_KEEP_CHARS = 2_000;
/** Start of every replacement: marks a result as pruned (not listed again, not prunable again). */
export const PRUNED_MARK = "[pruned by you with context_prune";
/** Characters a pruned result still holds, for the savings estimate: the mark, the call and a short `keep`. */
export const REPLACEMENT_CHARS = 400;
/** Requests from one note to the next while it applies (at least 2: never a note on two requests in a row). */
export const NOTE_EVERY = 3;
/** Rough characters per token for the saved-size estimate. */
const CHARS_PER_TOKEN = 4;
/**
 * Requests after a prune over which its savings are counted ({@link worthPruning}). Conservative: the rest of a session is usually
 * longer, but a later prune, compaction or model switch rewrites the cache anyway.
 */
export const PRUNE_HORIZON_REQUESTS = 20;
/** Cache prices relative to the input price; Anthropic's 5-minute tier when the model has no prices. */
export interface CachePrices { read: number; write: number }
export const DEFAULT_CACHE_PRICES: Readonly<CachePrices> = Object.freeze({ read: 0.1, write: 1.25 });

/** The model's cache read and write prices relative to its input price (Pi's `cost`), or the defaults without prices. */
export function cachePrices(model: { cost?: { input?: number; cacheRead?: number; cacheWrite?: number } } | undefined): CachePrices {
  const cost = model?.cost;
  if (!cost?.input || cost.input <= 0) return { ...DEFAULT_CACHE_PRICES };
  const read = (cost.cacheRead ?? 0) > 0 ? cost.cacheRead! / cost.input : 1;
  // A provider without a write price bills the rewritten tokens as input.
  const write = (cost.cacheWrite ?? 0) > 0 ? cost.cacheWrite! / cost.input : 1;
  return { read, write };
}

/**
 * Whether pruning a result pays for itself (docs/direct-mode.md "Context"). A prune rewrites the cache from the pruned result to
 * the end: the next request writes those `charsFrom - chars` characters at the write price instead of reading `charsFrom` at the
 * read price. It saves `chars` at the read price on each later request, counted over {@link PRUNE_HORIZON_REQUESTS}. So an old
 * result with a long conversation after it rarely pays, a recent large one does. Every entry that passes on its own also passes
 * in any batch with others (the earliest decides the rewrite, and the savings add up).
 */
export function worthPruning(entry: Pick<PrunableEntry, "chars" | "charsFrom">, prices: CachePrices = DEFAULT_CACHE_PRICES): boolean {
  const premium = prices.write - prices.read;
  if (premium <= 0) return true;
  return entry.chars * (PRUNE_HORIZON_REQUESTS * prices.read + prices.write) >= entry.charsFrom * premium;
}

export const contextPruneParameters = Type.Object({
  prune: Type.Array(Type.Object({
    id: Type.String({ minLength: 1, description: "Entry id of an earlier tool result, as listed in the [orche context] note." }),
    keep: Type.Optional(Type.String({ maxLength: MAX_KEEP_CHARS, description: "What of it you still need (facts, paths, line numbers, decisions), kept in its place; omit to drop it entirely." })),
  }, { additionalProperties: false }), { minItems: 1, maxItems: MAX_EDITS }),
}, { additionalProperties: false });

export interface PrunableEntry {
  /** Session entry id of the tool result. */
  id: string;
  toolName: string;
  /** The call that produced it, shortened (`bash npm test`, `read src/x.ts`). */
  label: string;
  /** Characters of its text content (images count {@link IMAGE_CHARS} each). */
  chars: number;
  /** Characters from it to the end of the context (itself and every later message): what a prune of it rewrites in the cache. */
  charsFrom: number;
}
/** What an image in a tool result counts as for the size estimate. */
const IMAGE_CHARS = 6_000;

interface MessageLike { role?: string; content?: unknown; toolCallId?: string; toolName?: string }
interface EntryLike { id: string; type: string; message?: MessageLike }
interface ProjectionLike { entries: { sourceEntry: EntryLike; messages: MessageLike[] }[] }

const contentChars = (content: unknown): number => {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content as { type?: string; text?: string }[]) chars += block.type === "image" ? IMAGE_CHARS : typeof block.text === "string" ? block.text.length : 0;
  return chars;
};
/** Characters of any message for the rewrite estimate: text, thinking, tool calls (name and arguments) and images. */
const messageChars = (message: MessageLike): number => {
  if (!Array.isArray(message.content)) return contentChars(message.content);
  let chars = 0;
  for (const block of message.content as { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown }[]) {
    if (block.type === "thinking") chars += block.thinking?.length ?? 0;
    else if (block.type === "toolCall") chars += (block.name?.length ?? 0) + (JSON.stringify(block.arguments ?? {})?.length ?? 0);
    else chars += contentChars([block]);
  }
  return chars;
};
const contentText = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? (content as { type?: string; text?: string }[]).map(block => block.type === "text" ? block.text ?? "" : "").join("") : "";
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};

/** `bash npm test` / `read src/x.ts`: the tool and its main argument. */
function callLabel(toolName: string, args: unknown): string {
  const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
  const main = ["command", "path", "pattern", "query", "url"].map(key => input[key]).find(value => typeof value === "string") as string | undefined;
  return oneLine(main ? `${toolName} ${main}` : toolName, 80);
}

/**
 * The tool results of the current projection that the model may prune: model-visible, not pruned yet, not among `protect`
 * (ids queued this turn). Their call labels come from the assistant tool calls in the same projection.
 */
export function prunableEntries(projection: ProjectionLike, protect: ReadonlySet<string> = new Set()): PrunableEntry[] {
  const calls = new Map<string, { name: string; args: unknown }>();
  for (const projected of projection.entries) for (const message of projected.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: string; id?: string; name?: string; arguments?: unknown }[]) {
      if (block.type === "toolCall" && block.id) calls.set(block.id, { name: block.name ?? "tool", args: block.arguments });
    }
  }
  const entries: PrunableEntry[] = [];
  // Characters from each projected entry to the end (suffix sums), for the rewrite a prune causes.
  const from: number[] = new Array(projection.entries.length + 1).fill(0);
  for (let i = projection.entries.length - 1; i >= 0; i--) from[i] = from[i + 1]! + projection.entries[i]!.messages.reduce((sum, message) => sum + messageChars(message), 0);
  for (const [index, projected] of projection.entries.entries()) {
    const entry = projected.sourceEntry;
    if (entry.type !== "message" || protect.has(entry.id)) continue;
    const message = projected.messages[0];
    if (!message || message.role !== "toolResult") continue;
    if (contentText(message.content).startsWith(PRUNED_MARK)) continue;
    const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
    const toolName = message.toolName ?? call?.name ?? "tool";
    entries.push({ id: entry.id, toolName, label: callLabel(toolName, call?.args), chars: contentChars(message.content), charsFrom: from[index]! });
  }
  return entries;
}

export interface UsageView { tokens: number; contextWindow: number; limit: number }
const k = (tokens: number) => `${Math.round(tokens / 100) / 10}k`;

/** The results the note may list: large enough and worth pruning ({@link worthPruning}), largest first, uncapped. */
function candidates(entries: readonly PrunableEntry[], prices: CachePrices): PrunableEntry[] {
  return entries.filter(entry => entry.chars >= MIN_LISTED_CHARS && worthPruning(entry, prices)).sort((a, b) => b.chars - a.chars);
}

/** Tokens pruning every result worth pruning would save, each replacement keeping about {@link REPLACEMENT_CHARS}. */
export function pruneSavings(entries: readonly PrunableEntry[], prices: CachePrices = DEFAULT_CACHE_PRICES): number {
  return candidates(entries, prices).reduce((sum, entry) => sum + Math.max(0, entry.chars - REPLACEMENT_CHARS), 0) / CHARS_PER_TOKEN;
}

/** Whether pruning every result worth pruning brings `usage` to its limit or below (true at or below the limit already). */
export function pruneReachesLimit(usage: UsageView, entries: readonly PrunableEntry[], prices: CachePrices = DEFAULT_CACHE_PRICES): boolean {
  return usage.tokens <= usage.limit || usage.tokens - pruneSavings(entries, prices) <= usage.limit;
}

/**
 * The request-local note: usage, the limit and the largest results worth pruning ({@link worthPruning} at `prices`), asking to
 * prune them in one call. Undefined at or below the limit, and above it when nothing is worth pruning or when pruning all of it
 * would still leave main above the limit ({@link pruneReachesLimit}; main-compaction.ts compacts instead): a note without anything
 * that helps would only cost the reasoning of the turn that reads it.
 */
export function contextNote(usage: UsageView, entries: readonly PrunableEntry[], prices: CachePrices = DEFAULT_CACHE_PRICES): string | undefined {
  if (usage.tokens <= usage.limit) return undefined;
  const listed = candidates(entries, prices).slice(0, LISTED_ENTRIES);
  if (!listed.length || !pruneReachesLimit(usage, entries, prices)) return undefined;
  const percent = Math.round(usage.tokens / usage.contextWindow * 100);
  return [
    `[orche context] Your context is ${k(usage.tokens)} tokens (${percent}% of ${k(usage.contextWindow)}); your limit is ${k(usage.limit)}. You are over it: before your next step, prune what you no longer need of the results listed below, all in one context_prune call. Nothing is summarized for you.`,
    "context_prune replaces an earlier tool result with what you still need of it (`keep`), from your next request on; your own messages and the user's stay. Keep what the current task still needs: requirements, decisions, exact errors, paths and line numbers.",
    "Each prune rewrites your cached context from the pruned result on, and your earlier reasoning after that result is no longer sent, so prune once, in a single call, and only listed ids (results whose pruning saves more than it costs: recent large ones).",
    "Earlier tool results worth pruning, largest first (id · call · size):",
    ...listed.map(entry => `- ${entry.id} · ${entry.label} · ${k(Math.ceil(entry.chars / CHARS_PER_TOKEN))} tokens`),
  ].join("\n");
}

/** The replacement content of one pruned result. */
export function prunedContent(entry: PrunableEntry, keep: string | undefined): { type: "text"; text: string }[] {
  const kept = keep?.trim();
  return [{ type: "text", text: `${PRUNED_MARK}: ${entry.label}, ${k(Math.ceil(entry.chars / CHARS_PER_TOKEN))} tokens${kept ? `; kept: ${kept}` : "; nothing kept"}]` }];
}

/**
 * Whether request number `request` (above the limit, with results worth pruning) gets the note, given the request number of the
 * last note: the first time, then every {@link NOTE_EVERY} requests, never right after a note request (the cache chain needs a
 * note-free request between two notes, see the header).
 */
export function noteDue(request: number, last: number | undefined): boolean {
  return last === undefined || request - last >= Math.max(2, NOTE_EVERY);
}

export interface ContextEditDraft { type: "context_edit"; targetId: string; replacement: { content: { type: "text"; text: string }[] } }

type Api = Pick<ExtensionAPI, "on" | "getActiveTools" | "setActiveTools" | "getAllTools">;
export interface ModelContextHooks {
  /** Whether main manages its context through the model right now (direct mode and `mainCompaction.direct: "model"`). */
  enabled(): boolean;
  /** Main's limit in tokens for a window (main-compaction.ts mainThreshold), undefined without a usable window. */
  limit(contextWindow: number): number | undefined;
}

/**
 * The tool, its queue and the hooks: `turn_end` appends the queued edits, `context` adds the note, and the tool is declared from
 * the session start on whenever the model manages main's context (never mid-run, so earlier thinking blocks and the cached prefix
 * stay valid).
 */
export class ModelContext {
  private readonly pending = new Map<string, ContextEditDraft>();
  /** Requests that asked for the note so far (one `context` event each) and the last one that got it ({@link noteDue}). */
  private requests = 0;
  private lastNote: number | undefined;
  /**
   * Edits were appended at the last turn end: Pi's usage still counts the results they replaced until the next response, so
   * {@link beyondPruning} waits for it.
   */
  private settling = false;
  /** Edits appended so far in this runtime (status, tests). */
  appended = 0;
  constructor(private readonly hooks: ModelContextHooks) {}

  /** Usage against the limit, or undefined (no usage, no window, or not enabled). */
  usage(ctx: Pick<ExtensionContext, "getContextUsage">): UsageView | undefined {
    if (!this.hooks.enabled()) return undefined;
    let usage: { tokens: number | null; contextWindow: number } | undefined;
    try { usage = ctx.getContextUsage(); } catch { return undefined; }
    if (!usage || usage.tokens === null || !Number.isFinite(usage.tokens)) return undefined;
    const limit = this.hooks.limit(usage.contextWindow);
    return limit === undefined ? undefined : { tokens: usage.tokens, contextWindow: usage.contextWindow, limit };
  }

  /**
   * Whether main is above its limit and pruning cannot bring it back under ({@link pruneReachesLimit}): main-compaction.ts then
   * compacts through Pi as with `mainCompaction.direct: "api"`. False when not enabled, without usage, or at or below the limit.
   */
  beyondPruning(ctx: Pick<ExtensionContext, "getContextUsage" | "sessionManager"> & Partial<Pick<ExtensionContext, "model">>): boolean {
    const usage = this.usage(ctx);
    if (this.settling || !usage || usage.tokens <= usage.limit) return false;
    let entries: PrunableEntry[];
    try { entries = prunableEntries(ctx.sessionManager.buildSessionProjection() as unknown as ProjectionLike, new Set(this.pending.keys())); } catch { return false; }
    return !pruneReachesLimit(usage, entries, cachePrices(ctx.model));
  }

  tool(): ToolDefinition {
    return {
      name: CONTEXT_TOOL,
      label: "context prune",
      description: "Prune earlier tool results you no longer need from your context (by entry id from the [orche context] note): each is replaced by what you keep of it, from your next request on. The transcript keeps the original. Prune only when the note asks, all listed results in one call.",
      parameters: contextPruneParameters,
      // Off in Pi's default set; activate below declares it at the session start when the model manages main's context.
      defaultActive: false,
      executionMode: "sequential",
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const requested = (params as { prune: { id: string; keep?: string }[] }).prune;
        if (!this.hooks.enabled()) return { content: [{ type: "text", text: "context_prune is not available now: main's context is compacted for it (orche mode or mainCompaction.direct)." }], details: undefined, isError: true };
        const prunable = new Map(prunableEntries(ctx.sessionManager.buildSessionProjection() as unknown as ProjectionLike, new Set(this.pending.keys())).map(entry => [entry.id, entry]));
        const done: string[] = [];
        const refused: string[] = [];
        let saved = 0;
        for (const item of requested.slice(0, MAX_EDITS)) {
          const entry = prunable.get(item.id.trim());
          if (!entry) { refused.push(item.id); continue; }
          prunable.delete(entry.id);
          const content = prunedContent(entry, item.keep);
          this.pending.set(entry.id, { type: "context_edit", targetId: entry.id, replacement: { content } });
          saved += Math.max(0, entry.chars - content[0]!.text.length);
          done.push(entry.id);
        }
        const text = [
          done.length ? `Pruned ${done.length} result${done.length === 1 ? "" : "s"} (about ${k(Math.ceil(saved / CHARS_PER_TOKEN))} tokens), from your next request on: ${done.join(", ")}.` : "Nothing pruned.",
          ...refused.length ? [`Not prunable (unknown, not an earlier tool result, or already pruned): ${refused.join(", ")}.`] : [],
        ].join(" ");
        return { content: [{ type: "text", text }], details: { pruned: done, refused, savedChars: saved }, ...(done.length ? {} : { isError: true }) };
      },
    } as ToolDefinition;
  }

  /**
   * Declares the tool whenever the model manages main's context: at the session start (index.ts, after the mode's tool set) and
   * after a turn in which the mode became direct. Declaring it later, when the context first grew, changed the tool list mid-run.
   */
  activate(pi: Api): void {
    if (!this.hooks.enabled()) return;
    const active = pi.getActiveTools();
    if (active.includes(CONTEXT_TOOL) || !pi.getAllTools().some(tool => tool.name === CONTEXT_TOOL)) return;
    pi.setActiveTools([...active, CONTEXT_TOOL]);
  }

  /**
   * The request-local note for this request, if any (index.ts `context` hook appends it after the messages; called once per
   * request). Spaced by {@link noteDue}, so the prompt cache keeps an entry later requests can read.
   */
  note(pi: Pick<ExtensionAPI, "getActiveTools">, ctx: Pick<ExtensionContext, "getContextUsage" | "sessionManager"> & Partial<Pick<ExtensionContext, "model">>): string | undefined {
    const request = ++this.requests;
    const usage = this.usage(ctx);
    if (!usage || !pi.getActiveTools().includes(CONTEXT_TOOL) || usage.tokens <= usage.limit) return undefined;
    if (!noteDue(request, this.lastNote)) return undefined;
    let entries: PrunableEntry[] = [];
    try { entries = prunableEntries(ctx.sessionManager.buildSessionProjection() as unknown as ProjectionLike, new Set(this.pending.keys())); } catch { entries = []; }
    const note = contextNote(usage, entries, cachePrices(ctx.model));
    if (note) this.lastNote = request;
    return note;
  }

  register(pi: Api): void {
    // index.ts activates the tool at the end of its own session_start, once the mode and settings are known.
    pi.on("session_start", () => { this.pending.clear(); this.lastNote = undefined; this.settling = false; });
    pi.on("session_shutdown", () => { this.pending.clear(); this.lastNote = undefined; this.settling = false; });
    // After Pi persisted the turn: the queued edits as boundary drafts behind the other handlers' proposals; then the tool, if the
    // mode became direct during the turn (otherwise it is declared since the session start already).
    pi.on("turn_end", event => {
      const drafts = [...this.pending.values()];
      this.pending.clear();
      this.activate(pi);
      this.settling = drafts.length > 0;
      if (!drafts.length) return undefined;
      this.appended += drafts.length;
      return { entries: [...event.entries, ...drafts] };
    });
  }
}
