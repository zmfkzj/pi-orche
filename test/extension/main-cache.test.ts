import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FALLBACK_TTL_MINUTES, DEFAULT_MAIN_CACHE, isCacheWarmRequest, keepalivePlan, MainCacheKeeper, observeMainRequests, replayPlan, MIN_AUTO_KEEPALIVE_MS, parseMainCacheConfig, warmingOverride, type KeepaliveInputs, type MainCacheSettings } from "../../src/extension/main-cache.js";
import { loadOrcheConfigFile } from "../../src/extension/config.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Main's prompt cache while an orche task runs (src/extension/main-cache.ts): the `mainCache` config, the cache_warming_decision
 * override for models without prices, and when an attached wait is released by a keepalive.
 */
const MIN = 60_000;
const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const opus = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const claude = (cost = free, promptCache: Record<string, number> | undefined = { short: 3600, long: 3600 }) =>
  ({ provider: "cliproxyapi", id: "bts/claude-opus-5-5", api: "anthropic-messages", cost, ...(promptCache ? { promptCache } : {}), compat: { forceAdaptiveThinking: true } }) as never;
const gemini = { provider: "cliproxyapi", id: "gemini-4-neon-xhigh", api: "openai-completions", cost: free } as never;
const settings = (over: Partial<MainCacheSettings> = {}): MainCacheSettings => ({ ...DEFAULT_MAIN_CACHE, assumedTtlMinutes: {}, ...over });
const plan = (over: Partial<KeepaliveInputs>) => keepalivePlan({ model: claude(), settings: settings(), warmingMode: "idle", thinking: "high", promptTokens: 200_000, jobRunning: true, ...over });

describe("mainCache config", () => {
  it("defaults to warming on, auto keepalive and a 40-minute fallback lifetime; false turns all off; true is the defaults", () => {
    expect(DEFAULT_FALLBACK_TTL_MINUTES).toBe(40);
    expect(DEFAULT_MAIN_CACHE).toEqual({ warming: true, keepalive: "auto", assumedTtlMinutes: {}, fallbackTtlMinutes: 40 });
    expect(parseMainCacheConfig(false)).toEqual({ warming: false, keepalive: false, assumedTtlMinutes: {}, fallbackTtlMinutes: false });
    expect(parseMainCacheConfig(true)).toEqual({ warming: true, keepalive: "auto", assumedTtlMinutes: {}, fallbackTtlMinutes: 40 });
    expect(parseMainCacheConfig({ warming: false, keepalive: 45, assumedTtlMinutes: { "gemini-4-neon-*": 40 }, fallbackTtlMinutes: false })).toEqual({ warming: false, keepalive: 45, assumedTtlMinutes: { "gemini-4-neon-*": 40 }, fallbackTtlMinutes: false });
    expect(parseMainCacheConfig({ keepalive: false })).toEqual({ warming: true, keepalive: false, assumedTtlMinutes: {}, fallbackTtlMinutes: 40 });
    expect(parseMainCacheConfig({ fallbackTtlMinutes: 25 })).toMatchObject({ fallbackTtlMinutes: 25 });
    expect(parseMainCacheConfig({ keepProfileEffort: true }).keepProfileEffort).toBe(true);
    expect(parseMainCacheConfig(true).keepProfileEffort).toBeFalsy();
  });

  it("rejects unknown fields and bad values", () => {
    expect(() => parseMainCacheConfig({ ttl: 5 })).toThrow(/unknown field ttl/);
    expect(() => parseMainCacheConfig({ warming: "yes" })).toThrow(/warming: expected boolean/);
    expect(() => parseMainCacheConfig({ keepProfileEffort: "yes" })).toThrow(/keepProfileEffort: expected boolean/);
    expect(() => parseMainCacheConfig({ keepalive: 0 })).toThrow(/keepalive/);
    expect(() => parseMainCacheConfig({ keepalive: "on" })).toThrow(/keepalive/);
    expect(() => parseMainCacheConfig({ assumedTtlMinutes: { "gemini-*": -1 } })).toThrow(/assumedTtlMinutes\.gemini-\*/);
    expect(() => parseMainCacheConfig({ assumedTtlMinutes: [] })).toThrow(/assumedTtlMinutes/);
    expect(() => parseMainCacheConfig(3)).toThrow(/expected false, true or an object/);
    for (const bad of [0, -5, true, "40", 2000]) expect(() => parseMainCacheConfig({ fallbackTtlMinutes: bad })).toThrow(/fallbackTtlMinutes/);
  });

  it("loads from orche.config.json next to the other settings (default when absent, an error for a bad value)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orche-main-cache-"));
    try {
      const path = join(dir, "orche.config.json");
      await writeFile(path, JSON.stringify({ routes: {}, default: { model: "p/m" } }));
      expect((await loadOrcheConfigFile(path)).mainCache).toEqual({ warming: true, keepalive: "auto", assumedTtlMinutes: {}, fallbackTtlMinutes: 40 });
      await writeFile(path, JSON.stringify({ routes: {}, default: { model: "p/m" }, mainCache: { keepalive: 30, assumedTtlMinutes: { "cliproxyapi/gemini-*": 40 } } }));
      expect((await loadOrcheConfigFile(path)).mainCache).toEqual({ warming: true, keepalive: 30, assumedTtlMinutes: { "cliproxyapi/gemini-*": 40 }, fallbackTtlMinutes: 40 });
      await writeFile(path, JSON.stringify({ routes: {}, default: { model: "p/m" }, mainCache: { keepalive: -2 } }));
      await expect(loadOrcheConfigFile(path)).rejects.toThrow(/mainCache\.keepalive/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("cache_warming_decision override", () => {
  const stop = { action: "stop" as const };
  it("turns every stop into warm while a background job runs and warming is on, whatever the model's prices", () => {
    expect(warmingOverride(stop, true, { warming: true })).toEqual({ action: "warm" });
    expect(warmingOverride(stop, false, { warming: true })).toBeUndefined();
    expect(warmingOverride(stop, true, { warming: false })).toBeUndefined();
  });

  it("leaves a warm decision alone", () => {
    expect(warmingOverride({ action: "warm" }, true, { warming: true })).toBeUndefined();
  });
});

describe("keepalive plan", () => {
  it("1h TTL that Pi keeps warming (unpriced with the override): after the warmer's 60-minute window, before the last warm's entry expires", () => {
    // Pi warms at 54 min (90% of 60) and stops before 108 > 60: the entry lives until 114 min; 5 min margin.
    expect(plan({})).toEqual({ delayMs: 109 * MIN, basis: "warmer-window", ttlMs: 60 * MIN });
    // A priced model whose refresh pays (200k tokens of Opus) is warmed by Pi itself: same window.
    expect(plan({ model: claude(opus) })).toEqual({ delayMs: 109 * MIN, basis: "warmer-window", ttlMs: 60 * MIN });
  });

  it("5-minute TTL: Pi's warms every 4.5 minutes cover about an hour; keepalive at 58 minutes", () => {
    const p = plan({ model: claude(opus, { short: 300 }) });
    expect(p).toMatchObject({ basis: "warmer-window", ttlMs: 5 * MIN });
    // 12 warms (54 min, drift allowance) + 5 min lifetime - 1 min margin.
    expect(p!.delayMs).toBe(54 * MIN + 5 * MIN - MIN);
  });

  it("Pi cannot warm (warming off, override off for an unpriced model, budget thinking): one lifetime minus the margin", () => {
    expect(plan({ warmingMode: "off" })).toEqual({ delayMs: 55 * MIN, basis: "ttl", ttlMs: 60 * MIN });
    expect(plan({ settings: settings({ warming: false }) })).toEqual({ delayMs: 55 * MIN, basis: "ttl", ttlMs: 60 * MIN });
    const budget = { provider: "anthropic", id: "claude-x", api: "anthropic-messages", cost: opus, promptCache: { short: 3600 } } as never;
    expect(plan({ model: budget })).toEqual({ delayMs: 55 * MIN, basis: "ttl", ttlMs: 60 * MIN });
  });

  it("a priced model Pi would stop for economics: the override keeps Pi warming (warmer window); with the override off, no keepalive", () => {
    expect(plan({ model: claude(opus), promptTokens: 2_000 })).toEqual({ delayMs: 109 * MIN, basis: "warmer-window", ttlMs: 60 * MIN });
    expect(plan({ model: claude(opus), promptTokens: 0 })).toEqual({ delayMs: 109 * MIN, basis: "warmer-window", ttlMs: 60 * MIN });
    expect(plan({ model: claude(opus), promptTokens: 2_000, settings: settings({ warming: false }) })).toBeUndefined();
    expect(plan({ model: claude(opus), promptTokens: 2_000, jobRunning: false })).toBeUndefined();
    // Override off but Pi's own economics warm (a large prompt): the warmer window.
    expect(plan({ model: claude(opus), settings: settings({ warming: false }) })).toMatchObject({ basis: "warmer-window" });
  });

  it("no keepalive below the 10-minute floor", () => {
    expect(plan({ model: claude(free, { short: 300 }), warmingMode: "off" })).toBeUndefined();
    expect(MIN_AUTO_KEEPALIVE_MS).toBe(10 * MIN);
  });

  it("a model without promptCache: the first matching assumedTtlMinutes key, else the 40-minute fallback (36-minute release), unless it is false", () => {
    expect(plan({ model: gemini })).toEqual({ delayMs: 36 * MIN, basis: "fallback-ttl", ttlMs: 40 * MIN });
    expect(plan({ model: gemini, settings: settings({ fallbackTtlMinutes: 25 }) })).toEqual({ delayMs: 22.5 * MIN, basis: "fallback-ttl", ttlMs: 25 * MIN });
    expect(plan({ model: gemini, settings: settings({ fallbackTtlMinutes: false }) })).toBeUndefined();
    expect(plan({ model: gemini, settings: settings({ fallbackTtlMinutes: 8 }) })).toBeUndefined();
    expect(plan({ model: gemini, settings: settings({ assumedTtlMinutes: { "gemini-4-neon-*": 20, "*": 60 } }) })).toEqual({ delayMs: 18 * MIN, basis: "assumed-ttl", ttlMs: 20 * MIN });
    expect(plan({ model: gemini, settings: settings({ assumedTtlMinutes: { "claude-*": 20, "*": 60 } }) })).toEqual({ delayMs: 55 * MIN, basis: "assumed-ttl", ttlMs: 60 * MIN });
    // A declared promptCache wins over assumptions and the fallback.
    expect(plan({ settings: settings({ assumedTtlMinutes: { "*": 20 }, fallbackTtlMinutes: 10 }) })).toMatchObject({ basis: "warmer-window", ttlMs: 60 * MIN });
    expect(plan({ model: gemini, settings: settings({ assumedTtlMinutes: { "cliproxyapi/gemini-4-*": 40 } }) })).toEqual({ delayMs: 36 * MIN, basis: "assumed-ttl", ttlMs: 40 * MIN });
    expect(plan({ model: gemini, settings: settings({ assumedTtlMinutes: { "gemini-4-neon-xhigh": 40 } }) })).toMatchObject({ basis: "assumed-ttl" });
    expect(plan({ model: gemini, settings: settings({ assumedTtlMinutes: { "claude-*": 40 } }) })).toMatchObject({ basis: "fallback-ttl" });
    // Gemini with the cliproxyapi overlay's declared 40-minute lifetime (zero prices, warmed by the override): Pi warms at 36 min, then 76 > 58 stops; entry lives to 76, 4 min margin.
    expect(plan({ model: { ...(gemini as object), promptCache: { short: 2400, long: 2400 } } as never })).toEqual({ delayMs: 72 * MIN, basis: "warmer-window", ttlMs: 40 * MIN });
  });

  it("a configured interval is used as it is for every model; false and no model mean none", () => {
    expect(plan({ model: gemini, settings: settings({ keepalive: 30 }) })).toEqual({ delayMs: 30 * MIN, basis: "configured" });
    expect(plan({ settings: settings({ keepalive: false }) })).toBeUndefined();
    expect(plan({ model: undefined })).toBeUndefined();
  });
});

describe("replay plan (keeper)", () => {
  const replay = (over: Partial<Parameters<typeof replayPlan>[0]>) => replayPlan({ model: claude(), options: { cacheRetention: "long", reasoning: "high" }, settings: settings(), promptTokens: 200_000, ...over });
  it("a declared lifetime: just after Pi's own refresh deadline, from the last refresh (1 h: 57.6 min; 5 min: 4.8 min)", () => {
    expect(replay({})).toEqual({ delayMs: 54 * MIN + 0.6 * 6 * MIN, ttlMs: 60 * MIN, basis: "after-pi-warm" });
    expect(replay({ model: claude(opus, { short: 300 }), options: {} })).toEqual({ delayMs: 270_000 + 18_000, ttlMs: 5 * MIN, basis: "after-pi-warm" });
  });
  it("no declared lifetime: assumed, else the fallback minus the margin; a configured number as it is", () => {
    expect(replay({ model: gemini, options: {} })).toEqual({ delayMs: 36 * MIN, ttlMs: 40 * MIN, basis: "fallback-ttl" });
    expect(replay({ model: gemini, options: {}, settings: settings({ assumedTtlMinutes: { "gemini-*": 20 } }) })).toEqual({ delayMs: 18 * MIN, ttlMs: 20 * MIN, basis: "assumed-ttl" });
    expect(replay({ settings: settings({ keepalive: 30 }) })).toEqual({ delayMs: 30 * MIN, ttlMs: 60 * MIN, basis: "configured" });
  });
  it("none: keepalive off, caching off, budget thinking, fallback off, or warming off for a priced refresh Pi declines", () => {
    expect(replay({ settings: settings({ keepalive: false }) })).toBeUndefined();
    expect(replay({ options: { cacheRetention: "none" } })).toBeUndefined();
    const budget = { provider: "anthropic", id: "claude-x", api: "anthropic-messages", cost: opus, promptCache: { short: 3600 } } as never;
    expect(replay({ model: budget, options: { reasoning: "high" } })).toBeUndefined();
    expect(replay({ model: gemini, options: {}, settings: settings({ fallbackTtlMinutes: false }) })).toBeUndefined();
    expect(replay({ model: claude(opus), promptTokens: 2_000, settings: settings({ warming: false }) })).toBeUndefined();
    expect(replay({ model: claude(opus), promptTokens: 2_000 })).toBeDefined();
  });
  it("recognises one-token warms", () => {
    expect(isCacheWarmRequest({ maxTokens: 1, disableContinuation: true })).toBe(true);
    expect(isCacheWarmRequest({ maxTokens: 1 })).toBe(false);
    expect(isCacheWarmRequest(undefined)).toBe(false);
  });
});

describe("MainCacheKeeper", () => {
  afterEach(() => { vi.useRealTimers(); });
  const model = claude() as unknown as { provider: string; id: string };
  const setup = (over: { active?: () => boolean; settings?: MainCacheSettings; current?: () => unknown } = {}) => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    const warmed: unknown[] = [];
    let keeper!: MainCacheKeeper;
    keeper = new MainCacheKeeper({
      settings: () => over.settings ?? settings(),
      active: over.active ?? (() => true),
      currentModel: (over.current ?? (() => model)) as never,
      promptTokens: () => 200_000,
      // Like the observed runtime: the keeper's own warm is seen as a refresh.
      stream: (m, context, options) => { sent.push(options); keeper.observe(m, context, options as never); return { result: async () => ({ stopReason: "length", provider: "cliproxyapi", model: "bts/claude-opus-5-5", usage: { input: 0 } }) }; },
      warmed: message => warmed.push(message),
    });
    return { keeper, sent, warmed };
  };
  const real = { cacheRetention: "long", reasoning: "high", sessionId: "s" };

  it("fills in after Pi's window: replays the last request with one output token every 57.6 minutes while main waits", async () => {
    const { keeper, sent, warmed } = setup();
    keeper.observe(model as never, { messages: [] }, real);
    // Pi's own warm at 54 min resets the clock: the keeper stays quiet.
    await vi.advanceTimersByTimeAsync(54 * MIN);
    keeper.observe(model as never, { messages: [] }, { ...real, maxTokens: 1, disableContinuation: true });
    await vi.advanceTimersByTimeAsync(57 * MIN);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1 * MIN);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ maxTokens: 1, disableContinuation: true, maxRetries: 0, cacheRetention: "long", reasoning: "high" });
    expect(warmed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(58 * MIN);
    expect(sent).toHaveLength(2);
    // A new real request replaces the one kept and restarts the clock.
    keeper.observe(model as never, { messages: [1] }, real);
    await vi.advanceTimersByTimeAsync(57 * MIN);
    expect(sent).toHaveLength(2);
    keeper.stop();
  });

  it("does nothing while main is idle, after the model changed, or once the cache has expired", async () => {
    let active = false;
    const idle = setup({ active: () => active });
    idle.keeper.observe(model as never, {}, real);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(idle.sent).toEqual([]);
    // Waiting again after the lifetime: the entry is gone, nothing to keep.
    active = true;
    idle.keeper.update();
    await vi.advanceTimersByTimeAsync(1);
    expect(idle.sent).toEqual([]);
    idle.keeper.stop();
    const switched = setup({ current: () => ({ provider: "other", id: "x" }) });
    switched.keeper.observe(model as never, {}, real);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(switched.sent).toEqual([]);
    switched.keeper.stop();
  });
});

describe("observeMainRequests", () => {
  it("wraps the registry's runtime once and passes every call through; a later call replaces the observer", () => {
    const calls: unknown[] = [];
    const runtime = { streamSimple: (...args: unknown[]) => { calls.push(args); return "stream"; } };
    const ctx = { modelRegistry: { runtime } };
    const seenA: unknown[] = [], seenB: unknown[] = [];
    expect(observeMainRequests(ctx, (_m, _c, o) => seenA.push(o))).toBe(true);
    const wrapped = runtime.streamSimple;
    expect(observeMainRequests(ctx, (_m, _c, o) => seenB.push(o))).toBe(true);
    expect(runtime.streamSimple).toBe(wrapped);
    expect((runtime.streamSimple as (...args: unknown[]) => unknown)("m", "c", { sessionId: "s" })).toBe("stream");
    expect(calls).toHaveLength(1);
    expect(seenA).toEqual([]);
    expect(seenB).toEqual([{ sessionId: "s" }]);
    expect(observeMainRequests({ modelRegistry: {} }, () => undefined)).toBe(false);
  });
});
