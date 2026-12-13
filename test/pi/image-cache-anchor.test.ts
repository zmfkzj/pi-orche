import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage as assistant, type Message, type Model, type ToolCall, type ToolResultMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { createAssignmentProjector } from "../../src/pi/context-projection.js";
import { IMAGE_CONTEXT_LIMITS as DEFAULT_LIMITS, compactionRebase, endsUserTurn, keptImageStart, planImageContext, type ImageContextLimits } from "../../src/pi/image-context.js";
import { anthropicToolId, chooseCacheAnchor, commitCacheAnchor, countCacheControl, createCacheAnchorState, isCacheControlLimitError, resetCacheAnchor, withCacheAnchor, type CacheAnchorState } from "../../src/pi/cache-anchor.js";
/** The anchor mechanics do not depend on the ceiling; these histories are sized for an 8 → 4 batch (the default before 2026-12-13). */
const IMAGE_CONTEXT_LIMITS = { ...DEFAULT_LIMITS, maxImages: 8 } satisfies ImageContextLimits;

const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "observe", arguments: {} });
const shot = (id: string, data = "AAAA", timestamp = 2, count = 1): ToolResultMessage => ({
  role: "toolResult", toolCallId: id, toolName: "observe", isError: false, timestamp,
  content: [{ type: "text", text: `frame ${id}` }, ...Array.from({ length: count }, () => ({ type: "image" as const, data, mimeType: "image/png" }))],
});
const text = (id: string, timestamp = 2): ToolResultMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", isError: false, timestamp, content: [{ type: "text", text: `text ${id}` }] });
const turn = (id: string, reasoning = true, timestamp = 2) => ({ ...assistant([...(reasoning ? [{ type: "thinking" as const, thinking: `why ${id}`, thinkingSignature: `sig-${id}` }] : []), call(id)], { stopReason: "toolUse" }), timestamp });
const keptImages = (messages: readonly AgentMessage[]) => messages.reduce((n, m) => n + (m.role === "toolResult" ? m.content.filter(b => b.type === "image").length : 0), 0);
const firstDifference = (before: readonly AgentMessage[], after: readonly AgentMessage[]) => {
  let index = 0;
  while (index < before.length && JSON.stringify(before[index]) === JSON.stringify(after[index])) index++;
  return index;
};

describe("opportunistic low-water trims (keptImageStart)", () => {
  const limits = { maxImages: 8, maxBase64Bytes: 1_000, keepImages: 4, keepBase64Bytes: 1_000 };
  it("trims to the low-water marks once the images exist, only when every kept image lies in the rewritten part", () => {
    const sizes = Array(6).fill(1);
    expect(keptImageStart(sizes, limits)).toBe(0);
    expect(keptImageStart(sizes, limits, [{ images: 6, from: 0 }])).toBe(2);
    expect(keptImageStart(sizes, limits, [{ images: 6, from: 1 }])).toBe(0); // image 0 is still served from cache: keep it
    expect(keptImageStart(sizes, limits, [{ images: 6, from: 1 }, { images: 6, from: 0 }])).toBe(2);
    expect(keptImageStart(sizes, limits, [{ images: 7, from: 0 }, { images: 0, from: 0 }])).toBe(0); // not reached yet / nothing
  });
  it("continues batching from the trimmed point and stays a pure function of the history", () => {
    const sizes = Array(13).fill(1);
    // Trimmed at 6 images to start 2; the ceiling (8 since the pruning point) is next exceeded at image 11 → start 7.
    expect(Array.from({ length: 13 }, (_, n) => keptImageStart(sizes.slice(0, n + 1), limits, [{ images: 6, from: 0 }])))
      .toEqual([0, 0, 0, 0, 0, 2, 2, 2, 2, 2, 7, 7, 7]);
    // Byte-triggered: a trim also enforces keepBase64Bytes, and the newest image survives on its own.
    expect(keptImageStart([400, 400, 400], { ...limits, keepBase64Bytes: 500 }, [{ images: 3, from: 0 }])).toBe(2);
    expect(keptImageStart([900], { ...limits, keepBase64Bytes: 10 }, [{ images: 1, from: 0 }])).toBe(0);
  });
});

/** Raw worker history: every turn calls `observe` (screenshots, sometimes two or a large one) or `read` (text only). */
function history(turns: number): AgentMessage[] {
  const messages: AgentMessage[] = [{ role: "user", content: "One long GUI assignment", timestamp: 1 }];
  for (let n = 0; n < turns; n++) {
    const id = `toolu_${n}`;
    messages.push(turn(id, n % 3 !== 0), n % 5 === 4 ? text(id) : shot(id, n % 7 === 6 ? "B".repeat(600) : "AAAA", 2, n % 4 === 3 ? 2 : 1));
  }
  return messages;
}

describe("image cache anchor", () => {
  it.each<[string, ImageContextLimits]>([
    ["default 20/4", DEFAULT_LIMITS],
    ["8/4", IMAGE_CONTEXT_LIMITS],
    ["count-triggered 5/2", { maxImages: 5, maxBase64Bytes: 100_000, keepImages: 2, keepBase64Bytes: 100_000 }],
    ["byte-triggered", { maxImages: 50, maxBase64Bytes: 1_500, keepImages: 25, keepBase64Bytes: 700 }],
  ])("%s: every later request, prunes included, leaves the previous request unchanged up to its anchor", (_name, limits) => {
    const raw = history(60);
    let previous: ReturnType<typeof planImageContext> | undefined, prunes = 0, anchoredPrunes = 0;
    for (let end = 1; end <= raw.length; end++) {
      if (raw[end - 1]!.role !== "toolResult") continue;
      const plan = planImageContext(raw.slice(0, end), limits);
      const anchor = plan.anchor;
      if (anchor) {
        const target = plan.messages[anchor.index] as ToolResultMessage;
        expect(target.role).toBe("toolResult");
        expect(target.toolCallId).toBe(anchor.toolCallId);
        // The anchor ends a user turn (an assistant message follows), and no later result before the oldest kept image's does.
        const kept = plan.messages.findIndex(m => m.role === "toolResult" && m.content.some(b => b.type === "image"));
        expect(endsUserTurn(plan.messages, anchor.index)).toBe(true);
        expect(plan.messages.slice(anchor.index + 1, kept).some((_m, i) => endsUserTurn(plan.messages, anchor.index + 1 + i))).toBe(false);
      }
      if (previous) {
        const changed = firstDifference(previous.messages, plan.messages);
        if (changed < previous.messages.length) {
          prunes++;
          if (previous.anchor) { anchoredPrunes++; expect(changed).toBeGreaterThan(previous.anchor.index); }
        }
      }
      previous = plan;
    }
    expect(prunes).toBeGreaterThan(2);
    expect(anchoredPrunes).toBeGreaterThanOrEqual(prunes - 1); // only the first prune may lack a result before the first image
  });

  it("counts repeated call IDs so the right occurrence is anchored", () => {
    const raw: AgentMessage[] = [{ role: "user", content: "go", timestamp: 1 }];
    for (let n = 0; n < 10; n++) raw.push(turn("same", false), n === 2 ? text("same") : shot("same"));
    const plan = planImageContext(raw, { maxImages: 3, maxBase64Bytes: 1_000, keepImages: 2, keepBase64Bytes: 1_000 });
    expect(plan.anchor).toBeDefined();
    const occurrence = plan.messages.slice(0, plan.anchor!.index + 1).filter(m => m.role === "toolResult").length;
    expect(plan.anchor!.occurrence).toBe(occurrence);
  });

  it("has no anchor without tool images or without an earlier tool result", () => {
    expect(planImageContext([{ role: "user", content: "hi", timestamp: 1 }]).anchor).toBeUndefined();
    expect(planImageContext([turn("a"), text("a")]).anchor).toBeUndefined();
    expect(planImageContext([turn("a"), shot("a")]).anchor).toBeUndefined();
    expect(planImageContext([turn("a"), text("a"), turn("b"), shot("b")]).anchor).toMatchObject({ index: 1, toolCallId: "a", occurrence: 1 });
  });
});

describe("rebases: compaction and assignment clears trim kept images to the low-water marks", () => {
  const summary = (timestamp: number): AgentMessage => ({ role: "compactionSummary", summary: "earlier work", tokensBefore: 500_000, timestamp } as AgentMessage);
  /** After a compaction: the summary, six kept screenshots older than it, then `later` new ones. */
  const compacted = (later: number) => {
    const messages: AgentMessage[] = [summary(100)];
    for (let n = 0; n < 6; n++) messages.push(turn(`k${n}`, true, 50 + n), shot(`k${n}`, "AAAA", 50 + n));
    for (let n = 0; n < later; n++) messages.push(turn(`n${n}`, true, 200 + n), shot(`n${n}`, "AAAA", 200 + n));
    return messages;
  };

  it("derives the compaction rebase from the summary and the kept messages' timestamps", () => {
    expect(compactionRebase(compacted(0))).toEqual({ before: 13, from: 0 });
    expect(compactionRebase(compacted(3))).toEqual({ before: 13, from: 0 });
    expect(compactionRebase(history(4))).toBeUndefined();
  });

  it("keeps 4 of the 6 kept screenshots right after compaction, stably on every later request, and never touches raw history", () => {
    const counts: number[] = [];
    let previous: AgentMessage[] | undefined;
    for (let later = 0; later <= 9; later++) {
      const raw = compacted(later);
      const before = JSON.stringify(raw);
      const plan = planImageContext(raw, IMAGE_CONTEXT_LIMITS);
      expect(JSON.stringify(raw)).toBe(before);
      counts.push(keptImages(plan.messages));
      if (previous && keptImages(plan.messages) === keptImages(previous) + 1) expect(firstDifference(previous, plan.messages)).toBe(previous.length);
      previous = plan.messages;
    }
    // Without the trim the first request would carry 6 and prune at the 9th; with it: 4, growing to 8, pruned again to 4.
    expect(counts).toEqual([4, 5, 6, 7, 8, 4, 5, 6, 7, 8]);
    expect(keptImages(planImageContext(compacted(0).filter(m => m.role !== "compactionSummary"), IMAGE_CONTEXT_LIMITS).messages)).toBe(6);
  });

  it("an assignment clear trims only kept images after the earliest newly cleared result", () => {
    const raw = history(12);
    const imagesIn = (rebases: { before: number; from: number }[]) => keptImages(planImageContext(raw, IMAGE_CONTEXT_LIMITS, rebases).messages);
    const all = keptImages(raw);
    expect(all).toBeLessThanOrEqual(IMAGE_CONTEXT_LIMITS.maxImages * 2);
    const untrimmed = keptImages(planImageContext(raw, IMAGE_CONTEXT_LIMITS).messages);
    expect(imagesIn([{ before: raw.length, from: 0 }])).toBeLessThanOrEqual(IMAGE_CONTEXT_LIMITS.keepImages);
    expect(imagesIn([{ before: raw.length, from: raw.length - 1 }])).toBe(untrimmed);
  });

  it("records a rebase per boundary that newly clears, cumulatively, until compaction resets the projector", () => {
    const projector = createAssignmentProjector();
    const raw: AgentMessage[] = [{ role: "user", content: "first", timestamp: 1 }, turn("a"), shot("a"), turn("b"), text("b")];
    projector.beginAssignment(raw, raw.length, { minClearTokens: 0 });
    expect(projector.imageRebases).toEqual([{ before: 5, from: 2 }]);
    raw.push({ role: "user", content: "second", timestamp: 3 }, turn("c"), text("c"));
    projector.beginAssignment(raw, raw.length, { minClearTokens: 1_000_000 }); // below threshold: nothing newly cleared
    expect(projector.imageRebases).toEqual([{ before: 5, from: 2 }]);
    projector.beginAssignment(raw, raw.length, { enabled: false });
    expect(projector.imageRebases).toHaveLength(1);
    projector.reset();
    expect(projector.imageRebases).toEqual([]);
  });
});

const anthropicModel: Model<"anthropic-messages"> = {
  api: "anthropic-messages", provider: "cliproxyapi", id: "claude-test", name: "Claude test", baseUrl: "https://invalid.example",
  reasoning: false, input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
async function anthropicPayload(messages: readonly AgentMessage[], cacheRetention?: "none" | "short" | "long", apiKey = "test-key"): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> | undefined;
  const system = { role: "system", content: "system", toolsAdded: [{ name: "observe", description: "Observe", parameters: { type: "object", properties: {} } }], timestamp: 0 };
  const output = await streamAnthropic(anthropicModel, { messages: [system, ...messages] as Message[] } as unknown as TranscriptContext, {
    apiKey, ...(cacheRetention ? { cacheRetention } : {}),
    onPayload: value => { payload = structuredClone(value) as Record<string, unknown>; throw new Error("stop before transport"); },
  }).result();
  expect(output.errorMessage).toContain("stop before transport");
  return payload!;
}
type WireBlock = { type: string; tool_use_id?: string; cache_control?: unknown };
const wireBlocks = (payload: unknown) => ((payload as { messages: { content: WireBlock[] | string }[] }).messages).flatMap(m => Array.isArray(m.content) ? m.content : []);

describe("anchor marker on Pi's real Anthropic request body (no network)", () => {
  const raw = history(14);
  const plan = planImageContext(raw, IMAGE_CONTEXT_LIMITS);
  const state = { ...createCacheAnchorState(), anchor: plan.anchor };

  it("marks the anchor's tool_result with a copy of Pi's marker (same TTL), within four markers, without mutating the input", async () => {
    expect(plan.anchor).toBeDefined();
    const payload = await anthropicPayload(plan.messages, "long");
    expect(countCacheControl(payload)).toBe(3); // system, last tool, last message block
    const before = JSON.stringify(payload);
    const anchored = withCacheAnchor(payload, state) as Record<string, unknown>;
    expect(JSON.stringify(payload)).toBe(before);
    expect(countCacheControl(anchored)).toBe(4);
    const marked = wireBlocks(anchored).filter(b => b.type === "tool_result" && b.cache_control);
    // The anchor plus Pi's own marker on the last block (the newest result).
    expect(marked.map(b => b.tool_use_id)).toEqual([anthropicToolId(plan.anchor!.toolCallId), "toolu_13"]);
    expect(marked[0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(withCacheAnchor(anchored, state)).toBeUndefined(); // full budget / already marked: no change
  });

  it("adds nothing when caching is off, the budget is full (OAuth layout), anchors are disabled, or the result is absent", async () => {
    expect(withCacheAnchor(await anthropicPayload(plan.messages, "none"), state)).toBeUndefined();
    const oauth = await anthropicPayload(plan.messages, "short", "sk-ant-oat01-test");
    expect(countCacheControl(oauth)).toBe(4);
    expect(withCacheAnchor(oauth, state)).toBeUndefined();
    const payload = await anthropicPayload(plan.messages, "short");
    expect(withCacheAnchor(payload, { anchor: plan.anchor, disabled: true })).toBeUndefined();
    expect(withCacheAnchor(payload, { disabled: false })).toBeUndefined();
    expect(withCacheAnchor(payload, { disabled: false, anchor: { index: 0, toolCallId: "missing", occurrence: 1 } })).toBeUndefined();
    expect(withCacheAnchor({ input: [{ type: "function_call_output", call_id: plan.anchor!.toolCallId }] }, state)).toBeUndefined();
    expect((wireBlocks(withCacheAnchor(payload, state)).find(b => b.cache_control && b.tool_use_id === plan.anchor!.toolCallId))?.cache_control).toEqual({ type: "ephemeral" });
  });

  it("finds normalized and repeated call IDs", () => {
    const blocks = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x" }] });
    const reply = { role: "assistant", content: [{ type: "text", text: "ok" }] };
    const payload = { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: [blocks("call_1_fc_1"), reply, blocks("call_1_fc_1"), reply, { role: "user", content: [{ type: "text", text: "t", cache_control: { type: "ephemeral" } }] }] };
    const anchored = withCacheAnchor(payload, { disabled: false, anchor: { index: 9, toolCallId: "call_1|fc_1", occurrence: 2 } });
    expect(wireBlocks(anchored).map(b => !!b.cache_control)).toEqual([false, false, true, false, true]);
  });

  it("recognizes the provider's marker-limit rejection", () => {
    expect(isCacheControlLimitError("400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"A maximum of 4 blocks with cache_control may be provided. Found 5.\"}}")).toBe(true);
    expect(isCacheControlLimitError("prompt is too long")).toBe(false);
    expect(isCacheControlLimitError(undefined)).toBe(false);
  });
});

/** One assistant turn calling every ID at once: Pi serializes the results as one merged user message. */
const calls = (ids: string[], timestamp = 2) => ({ ...assistant(ids.map(call), { stopReason: "toolUse" }), timestamp });
type WireMessage = { role: string; content: WireBlock[] | string };
const wireMessages = (payload: unknown) => (payload as { messages: WireMessage[] }).messages;
/** Anchor markers: marked blocks before the last message (Pi marks only the last message's last block). */
const anchorMarks = (payload: unknown) => wireMessages(payload).flatMap((message, m, all) =>
  m === all.length - 1 || !Array.isArray(message.content) ? [] : message.content.flatMap((block, b) => block.cache_control ? [{ m, b, id: block.tool_use_id, last: b === message.content.length - 1, next: all[m + 1]?.role }] : []));
/** Wire messages `0..end` without markers (markers move; the cached content must not). */
const wirePrefix = (payload: unknown, end: number) => JSON.stringify(wireMessages(payload).slice(0, end + 1), (key, value) => key === "cache_control" ? undefined : value);

describe("anchors sit on Anthropic message boundaries (merged tool results)", () => {
  it("never anchors a result before the end of its run: first group, middle of a group, user separators, dropped assistants", () => {
    const steer: AgentMessage = { role: "user", content: "steer", timestamp: 2 };
    const failed = { ...assistant([{ type: "text", text: "overloaded" }], { stopReason: "error", errorMessage: "overloaded" }), timestamp: 2 } as AgentMessage;
    const u: AgentMessage = { role: "user", content: "go", timestamp: 1 };
    // The oldest kept image is in the very first group: its earlier result `a` is mid-message, so no anchor at all.
    expect(planImageContext([u, calls(["a", "b"]), text("a"), shot("b")]).anchor).toBeUndefined();
    expect(planImageContext([u, calls(["a", "b", "c"]), text("a"), shot("b"), text("c")]).anchor).toBeUndefined();
    // An earlier, completed group ends a message: anchor its last result, not the kept group's earlier results.
    expect(planImageContext([u, calls(["z"]), text("z"), calls(["a", "b"]), text("a"), shot("b")]).anchor).toEqual({ index: 2, toolCallId: "z", occurrence: 1 });
    expect(planImageContext([u, calls(["y", "z"]), text("y"), text("z"), calls(["a", "b", "c"]), text("a"), shot("b"), text("c")]).anchor).toEqual({ index: 3, toolCallId: "z", occurrence: 1 });
    // A user message after a group continues the user turn on the wire: that group is skipped.
    expect(planImageContext([u, calls(["a"]), text("a"), steer, calls(["b"]), shot("b")]).anchor).toBeUndefined();
    expect(planImageContext([u, calls(["z"]), text("z"), calls(["a"]), text("a"), steer, calls(["b"]), shot("b")]).anchor).toMatchObject({ index: 2, toolCallId: "z" });
    // Errored assistants are dropped by Pi's serializer: the next real assistant still ends the turn.
    expect(planImageContext([u, calls(["a"]), text("a"), failed, calls(["b"]), shot("b")]).anchor).toMatchObject({ index: 2, toolCallId: "a" });
    expect(endsUserTurn([u, calls(["a"]), text("a"), failed], 2)).toBe(false);
  });

  it("on Pi's real serializer every planned anchor marks the last block of a user message that an assistant message follows", async () => {
    const raw: AgentMessage[] = [{ role: "user", content: "parallel GUI work", timestamp: 1 }];
    for (let n = 0; n < 40; n++) {
      const ids = Array.from({ length: 1 + (n % 3) }, (_, i) => `toolu_${n}_${i}`);
      raw.push(calls(ids), ...ids.map((id, i) => i === n % ids.length ? shot(id) : text(id)));
    }
    let anchored = 0, prunes = 0, previous: ReturnType<typeof planImageContext> | undefined;
    for (let end = 2; end <= raw.length; end++) {
      if (raw[end - 1]!.role !== "toolResult" || raw[end]?.role === "toolResult") continue; // a complete group per request
      const plan = planImageContext(raw.slice(0, end), IMAGE_CONTEXT_LIMITS);
      if (previous) {
        const changed = firstDifference(previous.messages, plan.messages);
        if (changed < previous.messages.length) { prunes++; if (previous.anchor) expect(changed).toBeGreaterThan(previous.anchor.index + 1); }
      }
      previous = plan;
      if (!plan.anchor) continue;
      expect(endsUserTurn(plan.messages, plan.anchor.index)).toBe(true);
      const payload = withCacheAnchor(await anthropicPayload(plan.messages, "long"), { ...createCacheAnchorState(), anchor: plan.anchor });
      expect(countCacheControl(payload as Record<string, unknown>)).toBe(4);
      const marks = anchorMarks(payload);
      expect(marks).toEqual([expect.objectContaining({ id: plan.anchor.toolCallId, last: true, next: "assistant" })]);
      anchored++;
    }
    expect(prunes).toBeGreaterThan(3);
    expect(anchored).toBeGreaterThan(10);
  });

  it("marks the message's last block after error-result images, and refuses mid-message or mid-turn positions", async () => {
    const failedShot: ToolResultMessage = { ...shot("a"), isError: true };
    const payload = await anthropicPayload([{ role: "user", content: "go", timestamp: 1 }, calls(["a"]), failedShot, calls(["b"]), text("b")], "long");
    const grouped = wireMessages(payload)[2]!.content as WireBlock[];
    expect(grouped.map(b => b.type)).toEqual(["tool_result", "text", "image"]); // Pi moves error images after the results
    const marked = withCacheAnchor(payload, { disabled: false, anchor: { index: 2, toolCallId: "a", occurrence: 1 } });
    expect(anchorMarks(marked)).toEqual([{ m: 2, b: 2, id: undefined, last: true, next: "assistant" }]);
    // Synthetic bodies: `a` is followed by another result in its message, or its message by another user message.
    const marker = { type: "ephemeral" }, reply = { role: "assistant", content: [{ type: "text", text: "ok" }] };
    const last = { role: "user", content: [{ type: "text", text: "t", cache_control: marker }] };
    const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "x" });
    const state = { disabled: false, anchor: { index: 0, toolCallId: "a", occurrence: 1 } };
    expect(withCacheAnchor({ messages: [{ role: "user", content: [result("a"), result("b")] }, reply, last] }, state)).toBeUndefined();
    expect(withCacheAnchor({ messages: [{ role: "user", content: [result("a")] }, { role: "user", content: [{ type: "text", text: "steer" }] }, reply, last] }, state)).toBeUndefined();
    expect(anchorMarks(withCacheAnchor({ messages: [{ role: "user", content: [result("b"), result("a")] }, reply, last] }, state))).toEqual([{ m: 0, b: 1, id: "a", last: true, next: "assistant" }]);
  });
});

/** Screenshots with `gap` text-only tool turns after each: the anchor moves by (gap + 1) * keepImages turns per prune. */
function spaced(images: number, gap: number): AgentMessage[] {
  const messages: AgentMessage[] = [{ role: "user", content: "Long GUI assignment with reading in between", timestamp: 1 }];
  let n = 0;
  for (let image = 0; image < images; image++) for (let step = 0; step <= gap; step++, n++) messages.push(turn(`toolu_${n}`, false), step ? text(`toolu_${n}`) : shot(`toolu_${n}`));
  return messages;
}
const requestsOf = (raw: readonly AgentMessage[]) => raw.flatMap((message, index) => message.role === "toolResult" ? [raw.slice(0, index + 1)] : []);

/** One worker request through Pi's real serializer: plan, choose, mark; `answered` commits as the provider's reply does. */
async function send(state: CacheAnchorState, messages: readonly AgentMessage[], options: { limits?: ImageContextLimits; answered?: boolean; apiKey?: string; cache?: "none" | "short" | "long" } = {}) {
  const plan = planImageContext(messages, options.limits ?? IMAGE_CONTEXT_LIMITS);
  chooseCacheAnchor(state, plan.anchor);
  const raw = await anthropicPayload(plan.messages, options.cache ?? "long", options.apiKey);
  const payload = (withCacheAnchor(raw, state) ?? raw) as Record<string, unknown>;
  if (options.answered !== false) commitCacheAnchor(state);
  return { plan, payload, marks: anchorMarks(payload) };
}

/** Requests up to (not including) the first one whose planned anchor moves after an earlier request carried a marker. */
async function warmUntilHandoff(requests: readonly AgentMessage[][]) {
  const state = createCacheAnchorState();
  let previous: string | undefined, marks: ReturnType<typeof anchorMarks> = [];
  for (let r = 0; r < requests.length; r++) {
    const planned = planImageContext(requests[r]!, IMAGE_CONTEXT_LIMITS).anchor;
    if (state.sent?.marked && planned && planned.toolCallId !== previous) return { state, r, before: marks[0]!, planned };
    ({ marks } = await send(state, requests[r]!));
    previous = planned?.toolCallId;
  }
  throw new Error("no handoff in this history");
}

describe("prune-turn handoff: the prune request marks A_k, the next request A_{k+1}", () => {
  it("keeps the cached prefix through A_k when A_{k+1} lies more than 20 wire messages later, one anchor marker per request", async () => {
    const requests = requestsOf(spaced(20, 5));
    const sent: Awaited<ReturnType<typeof send>>[] = [];
    const state = createCacheAnchorState();
    for (const messages of requests) sent.push(await send(state, messages));
    let handoffs = 0, firstPrune = true;
    sent.forEach((request, r) => {
      expect(countCacheControl(request.payload)).toBeLessThanOrEqual(4);
      expect(request.marks.length).toBeLessThanOrEqual(1);
      for (const mark of request.marks) expect(mark).toMatchObject({ last: true, next: "assistant" });
      const previous = sent[r - 1];
      if (!previous || !request.plan.anchor || previous.plan.anchor?.toolCallId === request.plan.anchor.toolCallId) return;
      // The planned anchor moved: this is a prune request.
      expect(firstDifference(previous.plan.messages, request.plan.messages)).toBeLessThan(previous.plan.messages.length);
      if (!previous.marks.length) {
        // First prune: nothing was marked before (the first screenshot is in the first result), so A_{k+1} is marked directly.
        expect(firstPrune).toBe(true);
        expect(request.marks[0]!.id).toBe(request.plan.anchor.toolCallId);
        firstPrune = false;
        return;
      }
      const [before] = previous.marks, [now] = request.marks, [next] = sent[r + 1]!.marks;
      // The prune request marks the same block as the request before (A_k), whose wire prefix it leaves unchanged...
      expect(now).toEqual(before);
      expect(wirePrefix(request.payload, now!.m)).toBe(wirePrefix(previous.payload, before!.m));
      expect(now!.id).not.toBe(request.plan.anchor.toolCallId);
      // ...and the next request marks A_{k+1}, beyond the ~20-message lookback of A_k.
      expect(next!.id).toBe(request.plan.anchor.toolCallId);
      expect(next!.m - now!.m).toBeGreaterThan(20);
      handoffs++;
    });
    expect(firstPrune).toBe(false);
    expect(handoffs).toBeGreaterThanOrEqual(2);
  });

  it("repeated prunes on consecutive requests keep A_k until a request does not prune", async () => {
    const rolling = { maxImages: 3, maxBase64Bytes: 100_000, keepImages: 3, keepBase64Bytes: 100_000 };
    const raw = spaced(8, 0);
    raw.push(turn("toolu_text", false), text("toolu_text"));
    const state = createCacheAnchorState();
    const marked: (string | undefined)[] = [], planned: (string | undefined)[] = [];
    for (const messages of requestsOf(raw)) {
      const { marks, plan } = await send(state, messages, { limits: rolling });
      marked.push(marks[0]?.id); planned.push(plan.anchor?.toolCallId);
    }
    // Every screenshot request from the 4th on prunes; the first prune marks its planned anchor, later ones keep it.
    expect(planned).toEqual([undefined, undefined, undefined, "toolu_0", "toolu_1", "toolu_2", "toolu_3", "toolu_4", "toolu_4"]);
    expect(marked).toEqual([undefined, undefined, undefined, "toolu_0", "toolu_0", "toolu_0", "toolu_0", "toolu_0", "toolu_4"]);
  });

  it("a prune request the provider did not answer is retried with A_k; steady requests mark the planned anchor", async () => {
    const requests = requestsOf(spaced(16, 5));
    const { state, r, before, planned } = await warmUntilHandoff(requests);
    expect(state.sent?.marked?.anchor.toolCallId).toBe(before.id);
    const failed = await send(state, requests[r]!, { answered: false });
    expect(failed.marks[0]!.id).toBe(before.id);
    const retried = await send(state, requests[r]!);
    expect(retried.marks[0]!.id).toBe(before.id);
    for (const messages of requests.slice(r + 1, r + 4)) expect((await send(state, messages)).marks[0]!.id).toBe(planned.toolCallId);
  });

  it("hands over to A_{k+1} at once when compaction, a projection rewrite or A_k's removal changes the prefix through A_k", async () => {
    const requests = requestsOf(spaced(16, 5));
    const prune = (messages: AgentMessage[]) => warmUntilHandoff(requests).then(async ({ state, r, before }) => {
      const result = await send(state, messages.length ? messages : requests[r]!);
      return { result, before };
    });
    const { r } = await warmUntilHandoff(requests);
    const unchanged = await prune([]);
    expect(unchanged.result.marks[0]!.id).toBe(unchanged.before.id); // control: A_k kept

    // Assignment projection rewrote the start of the request (here: the first user message).
    const rewritten = await prune([{ role: "user", content: "cleared earlier assignment", timestamp: 1 }, ...requests[r]!.slice(1)]);
    expect(rewritten.result.marks[0]!.id).toBe(rewritten.result.plan.anchor!.toolCallId);
    expect(rewritten.result.marks[0]!.id).not.toBe(rewritten.before.id);

    // A_k is no longer in the outgoing messages.
    const removed = await prune(requests[r]!.map(message => {
      if (message.role === "toolResult" && message.toolCallId === unchanged.before.id) return { ...message, toolCallId: "renamed" };
      if (message.role === "assistant") return { ...message, content: message.content.map(block => block.type === "toolCall" && block.id === unchanged.before.id ? { ...block, id: "renamed" } : block) };
      return message;
    }));
    expect(removed.result.marks.map(mark => mark.id)).toEqual([removed.result.plan.anchor!.toolCallId]);

    // Compaction: the summary starts the request, so A_k's prefix is gone even without the session's reset.
    const summary = { role: "compactionSummary", summary: "earlier work", tokensBefore: 500_000, timestamp: 1 } as AgentMessage;
    const compacted = await prune([summary, ...requests[r]!.slice(1 + 6 * 2 * 4)]);
    expect(compacted.result.marks.map(mark => mark.id)).toEqual(compacted.result.plan.anchor ? [compacted.result.plan.anchor.toolCallId] : []);
    expect(compacted.result.marks.map(mark => mark.id)).not.toContain(compacted.before.id);
    // The session also resets on `session_compact`: nothing is left to hand over.
    const { state } = await warmUntilHandoff(requests);
    resetCacheAnchor(state);
    expect(state).toEqual({ disabled: false });
    chooseCacheAnchor(state, { index: 1, toolCallId: "x", occurrence: 1 });
    expect(state.handoff).toBeUndefined();
  });

  it("a request that carried no anchor (caching off, full OAuth budget) leaves nothing to hand over", async () => {
    const requests = requestsOf(spaced(16, 5));
    for (const options of [{ cache: "none" as const }, { cache: "short" as const, apiKey: "sk-ant-oat01-test" }]) {
      const { state, r } = await warmUntilHandoff(requests);
      const unmarked = await send(state, requests[r - 1]!, options);
      expect(unmarked.marks).toEqual([]);
      expect(state.sent?.marked).toBeUndefined();
      const next = await send(state, requests[r]!);
      expect(next.marks.map(mark => mark.id)).toEqual([next.plan.anchor!.toolCallId]);
    }
  });
});
