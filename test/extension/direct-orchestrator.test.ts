/**
 * Direct mode with main as the orchestrator (docs/direct-mode.md): model-driven context management (context_prune, no compaction
 * API), the profile's orchestrator tier and --effort for main's own model and thinking, and main's own parallel sub-workers
 * (orche_spawn) under single's conditions. Real AgentSessions with the whole extension and faux providers (no external API).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage as reply, fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai";
import { cachePrices, contextNote, DEFAULT_CACHE_PRICES, ModelContext, MODEL_CONTEXT_NOTE_TYPE, NOTE_EVERY, noteDue, PRUNE_HORIZON_REQUESTS, prunableEntries, prunedContent, PRUNED_MARK, pruneReachesLimit, pruneSavings, REPLACEMENT_CHARS, worthPruning } from "../../src/extension/model-context.js";
import { applyDirectTier, cliChoice } from "../../src/extension/main-model.js";
import { CONTEXT_TOOL, MAIN_SPAWN_TOOL } from "../../src/extension/mode.js";
import { createHarness, tool, type Harness } from "./harness.js";
import { deferred } from "../helpers/faux.js";

const opened: Harness[] = [];
afterEach(async () => { for (const h of opened.splice(0)) await h.dispose(); vi.restoreAllMocks(); });
async function harness(...args: Parameters<typeof createHarness>): Promise<Harness> {
  const h = await createHarness(...args);
  opened.push(h);
  return h;
}
const entries = (h: Harness) => h.session.sessionManager.getBranch() as unknown as { id: string; type: string; targetId?: string; message?: { role: string; toolName?: string; content?: unknown } }[];
const textOf = (value: unknown) => JSON.stringify(value);
/** ~44 KB of tool output (under Pi's 50 KB read limit): about 11k tokens, with the base context above a 10% limit of 128k. */
const BIG = Array.from({ length: 450 }, (_, i) => `ROW-${i} ${"x".repeat(92)}`).join("\n");
/** A limit of 12.8k tokens on the faux model's 128k window. */
const LOW_LIMIT = { usageRatio: 0.1 };
const lastToolResult = (context: { messages: { role: string }[] }) => context.messages.findLast(message => message.role === "toolResult");

describe("model-driven context: units", () => {
  const projection = {
    entries: [
      { sourceEntry: { id: "u1", type: "message" }, messages: [{ role: "user", content: "go" }] },
      { sourceEntry: { id: "a1", type: "message" }, messages: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }, { type: "toolCall", id: "c2", name: "read", arguments: { path: "src/x.ts" } }] }] },
      { sourceEntry: { id: "r1", type: "message" }, messages: [{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "y".repeat(8_000) }] }] },
      { sourceEntry: { id: "r2", type: "message" }, messages: [{ role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: `${PRUNED_MARK}: read src/x.ts, 1k tokens; nothing kept]` }] }] },
      { sourceEntry: { id: "s1", type: "custom" }, messages: [] },
    ],
  };
  it("lists only model-visible, unpruned tool results with their call; protected (queued) ids are left out", () => {
    const prunedText = `${PRUNED_MARK}: read src/x.ts, 1k tokens; nothing kept]`;
    expect(prunableEntries(projection)).toEqual([{ id: "r1", toolName: "bash", label: "bash npm test", chars: 8_000, charsFrom: 8_000 + prunedText.length }]);
    expect(prunableEntries(projection, new Set(["r1"]))).toEqual([]);
  });
  it("the note: nothing up to the limit (no invitation to prune early), above it usage, ids and one batched prune", () => {
    const listed = prunableEntries(projection);
    expect(contextNote({ tokens: 25_000, contextWindow: 200_000, limit: 30_000 }, listed)).toBeUndefined();
    expect(contextNote({ tokens: 30_000, contextWindow: 200_000, limit: 30_000 }, listed)).toBeUndefined();
    const over = contextNote({ tokens: 31_000, contextWindow: 200_000, limit: 30_000 }, listed)!;
    expect(over).toContain("[orche context] Your context is 31k tokens (16% of 200k); your limit is 30k.");
    expect(over).toContain("You are over it: before your next step, prune what you no longer need of the results listed below, all in one context_prune call.");
    expect(over).toContain("your earlier reasoning after that result is no longer sent, so prune once, in a single call");
    expect(over).toContain("Earlier tool results worth pruning, largest first");
    expect(over).toContain("- r1 · bash npm test · 2k tokens");
    expect(prunedContent(listed[0]!, "3 tests fail in a.test.ts:12")).toEqual([{ type: "text", text: `${PRUNED_MARK}: bash npm test, 2k tokens; kept: 3 tests fail in a.test.ts:12]` }]);
  });
  it("only results worth pruning are listed: the rewrite from the result on against the reads it saves (2026-12-07 edge_emule)", () => {
    // Pi's prices for bts/claude-opus-5-5 over CLIProxyAPI: input $4/M, cache read $0.2/M, cache write $8/M.
    const opus = cachePrices({ cost: { input: 4, cacheRead: 0.2, cacheWrite: 8 } });
    expect(opus).toEqual({ read: 0.05, write: 2 });
    expect(cachePrices(undefined)).toEqual(DEFAULT_CACHE_PRICES);
    expect(cachePrices({ cost: { input: 0, cacheRead: 0, cacheWrite: 0 } })).toEqual(DEFAULT_CACHE_PRICES); // subscription routes
    expect(cachePrices({ cost: { input: 2, cacheRead: 0.5, cacheWrite: 0 } })).toEqual({ read: 0.25, write: 1 }); // writes billed as input
    // The edge_emule prunes: 1-4k tokens with ~200k after them never pay; the large result just read does.
    expect(worthPruning({ chars: 4_000 * 4, charsFrom: 200_000 * 4 }, opus)).toBe(false);
    expect(worthPruning({ chars: 20_000 * 4, charsFrom: 22_000 * 4 }, opus)).toBe(true);
    // The threshold: chars * (H * read + write) >= charsFrom * (write - read).
    const share = (opus.write - opus.read) / (PRUNE_HORIZON_REQUESTS * opus.read + opus.write);
    expect(worthPruning({ chars: Math.ceil(share * 100_000), charsFrom: 100_000 }, opus)).toBe(true);
    expect(worthPruning({ chars: Math.floor(share * 100_000) - 1, charsFrom: 100_000 }, opus)).toBe(false);
    // No cache premium (writes no dearer than reads): every prune pays.
    expect(worthPruning({ chars: 1, charsFrom: 1_000_000 }, { read: 1, write: 1 })).toBe(true);
    // Over the limit with nothing worth pruning: no note at all (it would only cost the reading turn's reasoning).
    const old = [{ id: "r0", toolName: "bash", label: "bash ls", chars: 8_000, charsFrom: 800_000 }];
    expect(contextNote({ tokens: 31_000, contextWindow: 200_000, limit: 30_000 }, old, opus)).toBeUndefined();
  });
  it("pruning that cannot reach the limit: no note, and beyondPruning hands main to compaction (2026-12-07 edge_emule: ~400k against 300k)", () => {
    const listed = prunableEntries(projection);
    expect(pruneSavings(listed)).toBe((8_000 - REPLACEMENT_CHARS) / 4);
    expect(pruneReachesLimit({ tokens: 25_000, contextWindow: 200_000, limit: 30_000 }, [])).toBe(true);
    expect(pruneReachesLimit({ tokens: 31_000, contextWindow: 200_000, limit: 30_000 }, listed)).toBe(true);
    expect(pruneReachesLimit({ tokens: 40_000, contextWindow: 200_000, limit: 30_000 }, listed)).toBe(false);
    expect(contextNote({ tokens: 40_000, contextWindow: 200_000, limit: 30_000 }, listed)).toBeUndefined();
    let tokens = 40_000;
    let enabled = true;
    const mc = new ModelContext({ enabled: () => enabled, limit: () => 30_000 });
    const ctx = { getContextUsage: () => ({ tokens, contextWindow: 200_000 }), sessionManager: { buildSessionProjection: () => projection } } as unknown as Parameters<ModelContext["note"]>[1];
    expect(mc.note({ getActiveTools: () => [CONTEXT_TOOL] }, ctx)).toBeUndefined();
    expect(mc.beyondPruning(ctx)).toBe(true);
    tokens = 31_000;
    expect(mc.beyondPruning(ctx)).toBe(false);
    tokens = 25_000;
    expect(mc.beyondPruning(ctx)).toBe(false);
    tokens = 40_000;
    enabled = false;
    expect(mc.beyondPruning(ctx)).toBe(false);
    // Right after edits were appended Pi's usage still counts the pruned results: wait for the next response.
    enabled = true;
    const handlers = new Map<string, (event: unknown) => unknown>();
    mc.register({ on: (name: string, handler: (event: unknown) => unknown) => { handlers.set(name, handler); }, getActiveTools: () => [CONTEXT_TOOL], setActiveTools: () => {}, getAllTools: () => [] } as unknown as Parameters<ModelContext["register"]>[0]);
    (mc as unknown as { pending: Map<string, unknown> }).pending.set("r1", { type: "context_edit", targetId: "r1", replacement: { content: [] } });
    handlers.get("turn_end")!({ entries: [] });
    expect(mc.beyondPruning(ctx)).toBe(false);
    handlers.get("turn_end")!({ entries: [] });
    expect(mc.beyondPruning(ctx)).toBe(true);
  });
  it("the note is spaced: at once the first time, never on two requests in a row, then every NOTE_EVERY", () => {
    expect(NOTE_EVERY).toBeGreaterThanOrEqual(2);
    expect(noteDue(5, undefined)).toBe(true);
    expect(noteDue(6, 5)).toBe(false);
    expect(noteDue(5 + NOTE_EVERY - 1, 5)).toBe(false);
    expect(noteDue(5 + NOTE_EVERY, 5)).toBe(true);
  });
  it("ModelContext.note over the limit on every request (2026-12-07 edge_emule): no two notes in a row, so each next request reads a note-free cache entry", () => {
    const mc = new ModelContext({ enabled: () => true, limit: () => 30_000 });
    let tokens = 31_000;
    const ctx = { getContextUsage: () => ({ tokens, contextWindow: 200_000 }), sessionManager: { buildSessionProjection: () => projection } } as unknown as Parameters<ModelContext["note"]>[1];
    const pi = { getActiveTools: () => [CONTEXT_TOOL] };
    const over = Array.from({ length: 10 }, () => mc.note(pi, ctx) !== undefined);
    expect(over).toEqual([true, false, false, true, false, false, true, false, false, true]);
    expect(over.some((note, i) => note && over[i - 1])).toBe(false);
    // At or below the limit: nothing, and the tool must be declared for any note.
    tokens = 30_000;
    expect(mc.note(pi, ctx)).toBeUndefined();
    tokens = 31_000;
    expect(mc.note({ getActiveTools: () => [] }, ctx)).toBeUndefined();
  });
});

describe("model-driven context in a real direct session", () => {
  it("over the limit the model is told and prunes; the edit persists, shrinks the next request and survives a reload; no compaction API", async () => {
    let noteSeen = "";
    let afterPrune = "";
    let pruneResult = "";
    const h = await harness({
      mainMode: "direct", mainCompaction: LOW_LIMIT, settings: { compaction: { enabled: false } },
      mainSteps: [
        tool("read", { path: "big.txt" }),
        context => {
          noteSeen = textOf(context.messages.at(-1));
          const id = /- ([0-9a-f]{6,}) · read big\.txt/.exec(noteSeen)?.[1];
          return tool(CONTEXT_TOOL, { prune: [{ id: id ?? "missing", keep: "big.txt has 450 ROW lines" }] });
        },
        context => {
          pruneResult = textOf(lastToolResult(context));
          afterPrune = textOf(context.messages);
          return reply("done");
        },
      ],
      orcheSteps: [],
    });
    const compact = vi.spyOn(h.session, "compact");
    await writeFile(join(h.cwd, "big.txt"), BIG);
    // Declared from the session start, so the tool list never changes mid-run (Anthropic's thinking-block prefix binding).
    expect(h.session.getActiveToolNames()).toContain(CONTEXT_TOOL);
    await h.session.prompt("Read big.txt.");
    // The note at the end of the request (request-local), with the read's entry id; the tool was declared for that request.
    expect(MODEL_CONTEXT_NOTE_TYPE).toBe("orche-context");
    expect(noteSeen).toContain("[orche context] Your context is");
    expect(noteSeen).toContain("You are over it");
    expect(h.session.getActiveToolNames()).toContain(CONTEXT_TOOL);
    expect(pruneResult).toContain("Pruned 1 result");
    // The next request: the read result is replaced by what the model kept; the original text is gone from the request.
    expect(afterPrune).toContain(`${PRUNED_MARK}: read big.txt`);
    expect(afterPrune).toContain("kept: big.txt has 450 ROW lines");
    expect(afterPrune).not.toContain("ROW-449");
    expect(compact).not.toHaveBeenCalled();
    expect(entries(h).filter(entry => entry.type === "compaction")).toHaveLength(0);
    // Raw history keeps the original; one context_edit names it; the note itself was never persisted.
    const read = entries(h).find(entry => entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === "read")!;
    expect(textOf(read.message?.content)).toContain("ROW-449");
    expect(entries(h).filter(entry => entry.type === "context_edit").map(entry => entry.targetId)).toEqual([read.id]);
    expect(textOf(entries(h))).not.toContain("[orche context] Your context is");
    await h.session.reload();
    const projected = textOf(h.session.sessionManager.buildSessionProjection().messages);
    expect(projected).toContain(`${PRUNED_MARK}: read big.txt`);
    expect(projected).not.toContain("ROW-449");
  }, 30_000);

  it("below the limit no note is added; context_prune is declared in the leading system message and the tool set never changes mid-run", async () => {
    let seen = "";
    type SystemLike = { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: unknown[] };
    const requests: SystemLike[][] = [];
    const record = (context: { messages: unknown[] }) => { requests.push((context.messages as SystemLike[]).filter(message => message.role === "system")); };
    const h = await harness({ mainMode: "direct", mainCompaction: LOW_LIMIT, mainSteps: [context => { record(context); return tool("read", { path: "greeting.txt" }); }, context => { record(context); seen = textOf(context.messages); return reply("ok"); }], orcheSteps: [] });
    await h.session.prompt("Read greeting.txt.");
    expect(seen).not.toContain("[orche context] Your context is");
    expect(h.session.getActiveToolNames()).toContain(CONTEXT_TOOL);
    expect(requests).toHaveLength(2);
    for (const systems of requests) {
      // Anthropic binds thinking blocks to the prefix, tools included: a tool added later would drop every earlier block.
      expect(systems[0]!.toolsAdded?.map(item => item.name)).toContain(CONTEXT_TOOL);
      expect(systems.slice(1).filter(message => message.toolsAdded?.length || message.toolsRemoved?.length)).toEqual([]);
    }
  });

  it("mainCompaction.direct api: direct keeps the compaction path and never gets context_prune; single never has it", async () => {
    const api = await harness({ mainMode: "direct", mainCompaction: { ...LOW_LIMIT, direct: "api" }, mainSteps: [tool("read", { path: "big.txt" }), reply("ok")], orcheSteps: [] });
    await writeFile(join(api.cwd, "big.txt"), BIG);
    await api.session.prompt("Read big.txt.");
    expect(api.session.getActiveToolNames()).not.toContain(CONTEXT_TOOL);
    const single = await harness({ mainMode: "single", mainCompaction: LOW_LIMIT, mainSteps: [reply("ok")], orcheSteps: [] });
    expect(single.session.getActiveToolNames()).not.toContain(CONTEXT_TOOL);
    expect(single.session.getActiveToolNames()).not.toContain(MAIN_SPAWN_TOOL);
  });
});

/** Reasoning faux models: a level other than off is kept. */
const tierProvider = (provider: string, id: string) => fauxProvider({ provider, models: [{ id, reasoning: true }] });
const modelOf = (h: Harness) => `${h.session.model?.provider}/${h.session.model?.id}`;

describe("direct: --profile and --effort (orchestrator = main)", () => {
  const profiles = { fast: { orchestrator: { model: "tier-fast/f1", thinking: "low" } } };
  const models = { orchestrator: { model: "tier-orch/o1", thinking: "medium" } };
  async function direct(options: { mainMode?: "direct" | "single"; profiles?: Record<string, unknown>; models?: Record<string, unknown> } = {}) {
    const providers = [tierProvider("tier-orch", "o1"), tierProvider("tier-fast", "f1")];
    return harness({ mainSteps: Array(6).fill(reply("ok")), orcheSteps: [], mainMode: options.mainMode ?? "direct", models: options.models ?? models, profiles: options.profiles ?? profiles, providers: providers.map(item => ({ provider: item.provider })) });
  }
  it("startup: a fresh direct session runs on the default profile's orchestrator tier (models.orchestrator) and its thinking", async () => {
    const h = await direct();
    expect(modelOf(h)).toBe("tier-orch/o1");
    expect(h.session.thinkingLevel).toBe("medium");
  });
  it("startup in single keeps main's model (models.orchestrator is the worker's there)", async () => {
    const h = await direct({ mainMode: "single" });
    expect(modelOf(h)).not.toBe("tier-orch/o1");
  });
  it("/orche mode direct --profile <name> --effort <level>: main switches now, saved with the session; plain /orche mode direct back to default", async () => {
    const h = await direct({ mainMode: "single" });
    await h.session.prompt("/orche mode direct --profile fast --effort high");
    expect(modelOf(h)).toBe("tier-fast/f1");
    expect(h.session.thinkingLevel).toBe("high");
    expect(h.notifications.at(-1)?.message).toMatch(/^orche mode: direct · profile fast \(saved in this session\); main: tier-fast\/f1 high \(profiles\.fast\.orchestrator, --effort high\)/);
    await h.session.prompt("/orche mode direct");
    expect(modelOf(h)).toBe("tier-orch/o1");
    expect(h.session.thinkingLevel).toBe("medium");
    // Back to a delegating mode: main keeps what it runs on (single's orchestrator is a worker).
    await h.session.prompt("/orche mode single");
    expect(modelOf(h)).toBe("tier-orch/o1");
  });
  it("one-shot /orche direct --profile --effort: the request runs on it; model and thinking come back when it ends", async () => {
    const seen: string[] = [];
    const providers = [tierProvider("tier-orch", "o1"), tierProvider("tier-fast", "f1")];
    providers[1]!.setResponses([(_context, options) => { seen.push(`f1 ${options?.reasoning ?? "off"}`); return reply("fast answer"); }]);
    const h = await harness({ mainSteps: [reply("ok")], orcheSteps: [], mainMode: "direct", models, profiles, providers: providers.map(item => ({ provider: item.provider })) });
    expect(modelOf(h)).toBe("tier-orch/o1");
    await h.session.prompt("/orche direct --profile fast --effort minimal say hi");
    expect(seen).toEqual(["f1 minimal"]);
    expect(modelOf(h)).toBe("tier-orch/o1");
    expect(h.session.thinkingLevel).toBe("medium");
  });
  it("an unknown profile changes nothing", async () => {
    const h = await direct();
    await h.session.prompt("/orche mode direct --profile nope");
    expect(h.notifications.at(-1)?.message).toContain("nope");
    expect(modelOf(h)).toBe("tier-orch/o1");
  });
  it.each([false, true])("a one-shot return to a warm profile respects keepProfileEffort=%s and restores the idle tier", async keepProfileEffort => {
    const fast = fauxProvider({ provider: "tier-fast", api: "openai-responses", models: [{ id: "f1", reasoning: true }] });
    const seen: string[] = [];
    fast.setResponses([tool("read", { path: "greeting.txt" }), reply("done"), (_context, options) => { seen.push(options?.reasoning ?? "off"); return reply("ok"); }]);
    const h = await harness({ mainMode: "direct", models, profiles, mainSteps: [], orcheSteps: [], mainCache: { keepProfileEffort },
      providers: [tierProvider("tier-orch", "o1"), fast].map(item => ({ provider: item.provider })) });
    await h.session.prompt("/orche direct --profile fast --effort high read greeting.txt");
    expect(modelOf(h)).toBe("tier-orch/o1");
    await h.session.prompt("/orche direct --profile fast --effort medium follow up");
    expect(seen).toEqual([keepProfileEffort ? "high" : "medium"]);
    expect(h.notifications.some(n => n.type === "warning" && n.message.includes("high → medium"))).toBe(true);
    expect(modelOf(h)).toBe("tier-orch/o1");
    expect(h.session.thinkingLevel).toBe("medium");
  });
  it("a restored idle model between one-shot profiles is not a new cache: warn by default, reuse only on opt-in", async () => {
    const model = { provider: "cliproxyapi", id: "gpt-6.2-sol", api: "openai-responses", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, contextWindow: 400_000 };
    const last = { role: "assistant", provider: model.provider, model: model.id, api: model.api, thinkingLevel: "xhigh", usage: { cacheRead: 180_000 }, timestamp: Date.now(), stopReason: "stop" };
    const resume = async (keepEffort: boolean, patch = {}, extra: object[] = [], compat = {}) => {
      let thinking = "medium"; // already the requested level after setModel: still check the actual previous request
      const pi = { setModel: async () => true, setThinkingLevel: (level: string) => { thinking = level; }, getThinkingLevel: () => thinking };
      const ctx = { model: { provider: "other", id: "idle" }, modelRegistry: { find: () => ({ ...model, compat }) } };
      const branch = [{ type: "message", message: { ...last, ...patch } }, { type: "model_change" }, { type: "thinking_level_change" }, ...extra];
      return applyDirectTier(pi as never, ctx as never, [{ key: "profiles.run.orchestrator", tier: { model: `${model.provider}/${model.id}` } }],
        { effort: "medium", reentry: { branch: branch as never, keepEffort } });
    };
    const requested = await resume(false);
    expect(requested.thinking).toBe("medium");
    expect(requested.warnings[0]).toContain("xhigh → medium");
    const kept = await resume(true);
    expect(kept.thinking).toBe("xhigh");
    expect(kept.warnings[0]).toContain("kept xhigh");
    for (const result of [
      await resume(true, { model: "another" }), await resume(true, { api: "another" }), await resume(true, { provider: "another" }),
      await resume(true, { stopReason: "error" }), await resume(true, { usage: { cacheRead: 0 } }), await resume(true, { thinkingLevel: undefined }),
      await resume(true, { timestamp: Date.now() - 31 * 60_000 }), await resume(true, {}, [], { supportsMidConvoEffort: true }),
      ...await Promise.all(["compaction", "branch_summary", "context_edit"].map(type => resume(true, {}, [{ type }]))),
    ]) expect(result).toMatchObject({ thinking: "medium", warnings: [] });
  });
  it("applyDirectTier: CLI --model / --thinking each stay; unresolvable or locked candidates fall through; effort-only changes respect cache protection", async () => {
    const model = { provider: "p", id: "m", contextWindow: 100 };
    const other = { provider: "q", id: "n", contextWindow: 100 };
    const pi = { setModel: vi.fn(async () => true), setThinkingLevel: vi.fn(), getThinkingLevel: vi.fn(() => "high" as const) };
    const ctx = { model: other, modelRegistry: { find: vi.fn((provider: string) => provider === "p" ? model : undefined) } };
    const candidates = [{ key: "profiles.x.orchestrator", tier: { model: "gone/x" } }, { key: "models.orchestrator", tier: { model: "p/m", thinking: "low" as const } }];
    const applied = await applyDirectTier(pi as never, ctx as never, candidates);
    expect(pi.setModel).toHaveBeenCalledWith(model);
    expect(pi.setThinkingLevel).toHaveBeenCalledWith("low");
    expect(applied.warnings).toEqual(["orche direct: profiles.x.orchestrator gone/x is not in Pi's model list (see /model); trying models.orchestrator p/m."]);
    const kept = { setModel: vi.fn(async () => true), setThinkingLevel: vi.fn(), getThinkingLevel: vi.fn(() => "high" as const) };
    await applyDirectTier(kept as never, ctx as never, candidates, { keepModel: true, keepThinking: true });
    expect(kept.setModel).not.toHaveBeenCalled();
    expect(kept.setThinkingLevel).not.toHaveBeenCalled();
    const locked = { setModel: vi.fn(async () => false), setThinkingLevel: vi.fn(), getThinkingLevel: vi.fn(() => "high" as const) };
    expect((await applyDirectTier(locked as never, ctx as never, candidates.slice(1))).warnings[0]).toContain("has no configured credentials; keeping main's model");
    // Same model, effort only, on a provider without a cache-preserving switch: refused with a warning.
    const same = { setModel: vi.fn(async () => true), setThinkingLevel: vi.fn(), getThinkingLevel: vi.fn(() => "high" as const) };
    const refused = await applyDirectTier(same as never, { model, modelRegistry: ctx.modelRegistry } as never, candidates.slice(1), { effort: "low", refuseEffort: () => true });
    expect(same.setThinkingLevel).not.toHaveBeenCalled();
    expect(refused.warnings[0]).toContain("thinking low was NOT applied");
    expect(cliChoice(["node", "pi", "--model", "a/b"])).toEqual({ model: true, thinking: false });
    expect(cliChoice(["node", "pi", "--thinking=high"])).toEqual({ model: false, thinking: true });
  });
});

describe("direct: main's own parallel sub-workers (orche_spawn)", () => {
  /** A sub-worker script: write the file its request names, then report; both sub-workers wait for each other first (parallel). */
  const subWorker = (barrier: { arrived: number; all: PromiseWithResolvers<void> }, count: number): FauxResponseStep => async context => {
    const request = textOf(context.messages.find(message => message.role === "user"));
    const file = /write (\w+\.txt)/.exec(request)?.[1] ?? "unknown.txt";
    if (!context.messages.some(message => message.role === "toolResult")) {
      barrier.arrived += 1;
      if (barrier.arrived >= count) barrier.all.resolve();
      await barrier.all.promise;
      return tool("write", { path: file, content: `${file} done\n` });
    }
    return tool("report_result", { kind: "implement", summary: `${file} written`, data: { status: "done", evidence: [file] } });
  };
  const twoWriters = { reason: "parallelism", workers: [
    { name: "a", role: "implement", request: "write a.txt with 'a.txt done'", files: ["a.txt"] },
    { name: "b", role: "implement", request: "write b.txt with 'b.txt done'", files: ["b.txt"] },
  ] };

  it("runs two writers at the same time, each in its own files; main gets both reports and keeps its own tools", async () => {
    const barrier = { arrived: 0, all: deferred() };
    let result = "";
    const h = await harness({
      mainMode: "direct", orcheSteps: Array(4).fill(subWorker(barrier, 2)),
      mainSteps: [tool(MAIN_SPAWN_TOOL, twoWriters), context => { result = textOf(lastToolResult(context)); return reply("both done"); }],
    });
    execFileSync("git", ["init", "-q"], { cwd: h.cwd });
    expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["edit", "write", "bash", MAIN_SPAWN_TOOL]));
    await h.session.prompt("Write a.txt and b.txt in parallel.");
    expect(await readFile(join(h.cwd, "a.txt"), "utf8")).toBe("a.txt done\n");
    expect(await readFile(join(h.cwd, "b.txt"), "utf8")).toBe("b.txt done\n");
    expect(result).toContain("orche_spawn (parallelism): 2 sub-workers");
    expect(result).toContain("main.1 a (implement");
    expect(result).toContain("main.2 b (implement");
    expect(result).toContain("Owned: a.txt; changed: a.txt");
  }, 30_000);

  it("write scopes: overlapping owned files are refused before anything runs; a writer outside its files is denied", async () => {
    const outside: FauxResponseStep = context => context.messages.some(message => message.role === "toolResult")
      ? tool("report_result", { kind: "implement", summary: "write denied", data: { status: "blocked", reason: "outside my files" } })
      : tool("write", { path: "other.txt", content: "x" });
    const h = await harness({
      mainMode: "direct", orcheSteps: Array(4).fill(outside),
      mainSteps: [
        tool(MAIN_SPAWN_TOOL, { reason: "parallelism", workers: [{ name: "a", role: "implement", request: "write a.txt", files: ["a.txt"] }, { name: "b", role: "implement", request: "write a.txt too", files: ["a.txt"] }] }),
        tool(MAIN_SPAWN_TOOL, twoWriters),
        reply("ok"),
      ],
    });
    await h.session.prompt("Try it.");
    const results = entries(h).filter(entry => entry.message?.role === "toolResult" && entry.message.toolName === MAIN_SPAWN_TOOL).map(entry => textOf(entry.message?.content));
    expect(results[0]).not.toContain("main.1");
    expect(results[0]).toMatch(/a\.txt/);
    expect(results[1]).toContain("main.1 a (implement");
    expect(results[1]).toContain("main.2 b (implement");
    await expect(readFile(join(h.cwd, "other.txt"), "utf8")).rejects.toThrow();
  }, 30_000);

  it("sub-workers run on the active profile's worker tier; the verification cap holds per main run", async () => {
    const worker = tierProvider("tier-worker", "w1");
    const verdict = () => tool("report_result", { kind: "verify", summary: "ok", data: { passed: true, evidence: ["cat greeting.txt"], issues: [] } });
    worker.setResponses(Array(4).fill(verdict()));
    const verify = { reason: "verification", workers: [{ name: "check", role: "verify", request: "Check greeting.txt says hello." }] };
    let third = "";
    const h = await harness({
      mainMode: "direct", inheritMainModel: true, profiles: { team: { worker: { model: "tier-worker/w1", thinking: "low" } } },
      providers: [{ provider: worker.provider }],
      mainSteps: [tool(MAIN_SPAWN_TOOL, verify), tool(MAIN_SPAWN_TOOL, verify), tool(MAIN_SPAWN_TOOL, verify), context => { third = textOf(lastToolResult(context)); return reply("ok"); }],
      orcheSteps: [],
    });
    await h.session.prompt("/orche mode direct --profile team");
    await h.session.prompt("Verify greeting.txt three times.");
    const results = entries(h).filter(entry => entry.message?.role === "toolResult" && entry.message.toolName === MAIN_SPAWN_TOOL).map(entry => textOf(entry.message?.content));
    expect(results[0]).toContain("tier-worker/w1 · thinking low");
    expect(results[1]).toContain("main.2 check (verify");
    expect(third).toContain("Refused: this assignment already ran 2 verification rounds");
  }, 30_000);

  it("single.spawn false: direct has no orche_spawn; Esc during a spawn cancels its sub-workers and the run ends cleanly", async () => {
    const off = await harness({ mainMode: "direct", single: { spawn: false }, mainSteps: [reply("ok")], orcheSteps: [] });
    expect(off.session.getActiveToolNames()).not.toContain(MAIN_SPAWN_TOOL);
    const started = deferred();
    const release = deferred();
    const h = await harness({
      mainMode: "direct",
      orcheSteps: [async () => { started.resolve(); await release.promise; return reply("late"); }],
      mainSteps: [tool(MAIN_SPAWN_TOOL, { reason: "isolation", workers: [{ name: "slow", role: "answer", request: "Look at greeting.txt slowly." }] }), reply("stopped")],
    });
    const run = h.session.prompt("Start it.");
    await started.promise;
    const begin = Date.now();
    const aborting = h.session.abort();
    release.resolve();
    await aborting;
    await run;
    expect(Date.now() - begin).toBeLessThan(10_000);
    expect(h.session.isIdle).toBe(true);
  }, 40_000);
});
