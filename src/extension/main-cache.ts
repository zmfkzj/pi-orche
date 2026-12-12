/**
 * Main's prompt cache while an orche task runs (`mainCache` in orche.config.json; docs/main-cache.md).
 *
 * While main waits for a worker it sends no request of its own, so its prompt cache entry ages out: Pi's built-in CacheWarmer
 * (pi-coding-agent `core/cache-warmer.ts`, numbers in pi-ai `cache-warming.ts`) refreshes it with a one-token replay of main's last
 * request at 90% of the model's `promptCache` TTL, but only for 60 minutes after the real request that started it, and only while
 * its economics say a refresh pays (`expectedSavings >= $0.05`), which a model priced at 0 (subscription routes) never does.
 *
 * Two levers, both main-session only:
 * - `warming` (default on): while main waits on work (an orche background job runs, or one of main's own tool calls runs: a long
 *   bash or orche_spawn in direct mode, a blocking orche_task), every `cache_warming_decision` that Pi resolved to `stop` (a model
 *   without prices, or a priced one whose refresh Pi found below its $0.05 savings threshold) is turned into `warm`. Prices are never
 *   faked (cost display unchanged). Otherwise (idle main, a model streaming) Pi's decision stands.
 * - `keepalive` (default "auto"): an attached orche_task / orche_task_attach wait is released on schedule (detach reason
 *   `keepalive`) shortly before main's cache would expire, so main's next request (re-attaching) reads and refreshes the cache and
 *   starts a new CacheWarmer window. "auto" schedules it after what the CacheWarmer covers (or from an assumed lifetime for models
 *   that declare none); a number is a fixed interval. Waits that cannot be released (direct mode's bash, orche_spawn, a blocking
 *   orche_task, a detached job while main is idle) get the keeper instead ({@link MainCacheKeeper}): a one-token replay of main's
 *   last request, like Pi's own warms, after Pi's 60-minute window or wherever Pi stopped.
 */
import {
  CACHE_WARMING_MAX_AGE_MS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";

export interface MainCacheSettings {
  /** Opt in to retaining the effort of a warm one-shot profile when returning from the idle model (main-model.ts). */
  keepProfileEffort?: boolean;
  /** Turn Pi's `stop` warming decisions into `warm` while main waits on a background job or its own tool call (`cache_warming_decision`). */
  warming: boolean;
  /** Keepalive detach of attached waits: "auto" (from the model's cache lifetime and Pi's warming), off, or a fixed interval in minutes. */
  keepalive: "auto" | false | number;
  /**
   * Cache lifetime in minutes to assume for models that declare no `promptCache` (Pi cannot warm them), by `provider/id` or `id`,
   * `*` matching any characters; the first matching key wins. Used by "auto" keepalive only.
   */
  assumedTtlMinutes: Record<string, number>;
  /**
   * Lifetime in minutes assumed for a model with neither `promptCache` nor a matching `assumedTtlMinutes` key ("auto" keepalive
   * only); `false`: no keepalive for such models. Default {@link DEFAULT_FALLBACK_TTL_MINUTES}.
   */
  fallbackTtlMinutes: number | false;
}

/**
 * Default `fallbackTtlMinutes`: CLIProxyAPI's Gemini routes kept about 96% of their cache up to 45 minutes and lost it at 45-50 minutes
 * (docs/main-cache.md), so 40 minutes, a keepalive every 36, keeps an unknown cache that behaves like them warm.
 */
export const DEFAULT_FALLBACK_TTL_MINUTES = 40;

export const DEFAULT_MAIN_CACHE: Readonly<MainCacheSettings> = Object.freeze({ warming: true, keepalive: "auto", assumedTtlMinutes: Object.freeze({}) as Record<string, number>, fallbackTtlMinutes: DEFAULT_FALLBACK_TTL_MINUTES });

/** A fresh copy of the defaults (the frozen map must not be shared). */
export const defaultMainCache = (): MainCacheSettings => ({ ...DEFAULT_MAIN_CACHE, assumedTtlMinutes: {} });

/** "auto" never releases a wait more often than this: each keepalive costs main a full request, which Pi's one-token warms avoid for short lifetimes. */
export const MIN_AUTO_KEEPALIVE_MS = 10 * 60_000;
/** Pi schedules each warm after the previous one has returned, so its warms drift late; "auto" assumes the last one lands this much earlier in the window. */
const WARM_DRIFT_MS = 2 * 60_000;

/** Bounds of a keepalive interval (minutes) in the config: a positive number up to a day. */
const MAX_KEEPALIVE_MINUTES = 24 * 60;

/**
 * `mainCache` in orche.config.json: `false` (all off), `true` (defaults), or an object with `warming`, `keepalive`
 * (`"auto"`, `false` or minutes), `assumedTtlMinutes` and `fallbackTtlMinutes` (minutes or `false`).
 */
export function parseMainCacheConfig(value: unknown): MainCacheSettings {
  if (value === false) return { warming: false, keepalive: false, assumedTtlMinutes: {}, fallbackTtlMinutes: false };
  if (value === true) return defaultMainCache();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("config.mainCache: expected false, true or an object");
  const settings = value as Record<string, unknown>;
  const unknown = Object.keys(settings).filter(key => !["warming", "keepalive", "assumedTtlMinutes", "fallbackTtlMinutes", "keepProfileEffort"].includes(key));
  if (unknown.length) throw new Error(`config.mainCache: unknown field ${unknown.join(", ")}`);
  if (settings.warming !== undefined && typeof settings.warming !== "boolean") throw new Error("config.mainCache.warming: expected boolean");
  if (settings.keepProfileEffort !== undefined && typeof settings.keepProfileEffort !== "boolean") throw new Error("config.mainCache.keepProfileEffort: expected boolean");
  const keepalive = settings.keepalive;
  if (keepalive !== undefined && keepalive !== "auto" && keepalive !== false && !(typeof keepalive === "number" && Number.isFinite(keepalive) && keepalive > 0 && keepalive <= MAX_KEEPALIVE_MINUTES)) {
    throw new Error(`config.mainCache.keepalive: expected "auto", false or minutes (0 < n <= ${MAX_KEEPALIVE_MINUTES})`);
  }
  const assumed: Record<string, number> = {};
  if (settings.assumedTtlMinutes !== undefined) {
    const map = settings.assumedTtlMinutes;
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("config.mainCache.assumedTtlMinutes: expected an object of model pattern -> minutes");
    for (const [pattern, minutes] of Object.entries(map)) {
      if (!pattern.trim()) throw new Error("config.mainCache.assumedTtlMinutes: empty model pattern");
      if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_KEEPALIVE_MINUTES) throw new Error(`config.mainCache.assumedTtlMinutes.${pattern}: expected minutes (0 < n <= ${MAX_KEEPALIVE_MINUTES})`);
      assumed[pattern] = minutes;
    }
  }
  const fallback = settings.fallbackTtlMinutes;
  if (fallback !== undefined && fallback !== false && !(typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0 && fallback <= MAX_KEEPALIVE_MINUTES)) {
    throw new Error(`config.mainCache.fallbackTtlMinutes: expected false or minutes (0 < n <= ${MAX_KEEPALIVE_MINUTES})`);
  }
  return {
    ...(settings.keepProfileEffort !== undefined ? { keepProfileEffort: settings.keepProfileEffort } : {}),
    warming: (settings.warming as boolean | undefined) ?? DEFAULT_MAIN_CACHE.warming,
    keepalive: (keepalive as MainCacheSettings["keepalive"] | undefined) ?? DEFAULT_MAIN_CACHE.keepalive,
    assumedTtlMinutes: assumed,
    fallbackTtlMinutes: (fallback as number | false | undefined) ?? DEFAULT_MAIN_CACHE.fallbackTtlMinutes,
  };
}

type CacheModel = Pick<Model<Api>, "provider" | "id" | "api" | "cost"> & Partial<Pick<Model<Api>, "promptCache" | "compat">>;

/** A model without any price (subscription routes registered at 0, or no cost at all): Pi cannot weigh a refresh for it. */
export function hasNoPricing(model: CacheModel | undefined): boolean {
  const cost = model?.cost as Partial<Model<Api>["cost"]> | undefined;
  if (!cost) return true;
  return !(cost.input || cost.output || cost.cacheRead || cost.cacheWrite);
}

/**
 * The `cache_warming_decision` override: `warm` whenever Pi resolved a refresh to `stop` while main waits on work (`waiting`: an
 * orche background job or one of main's own tool calls runs) and `warming` is on, whatever the model's prices (none, or a refresh
 * below Pi's savings threshold); nothing (Pi's decision stands) otherwise. Pi only asks when warming is on, the model declares a
 * lifetime and the request can be replayed.
 */
export function warmingOverride(event: { action: "warm" | "stop" }, waiting: boolean, settings: Pick<MainCacheSettings, "warming">): { action: "warm" } | undefined {
  if (!settings.warming || !waiting || event.action !== "stop") return undefined;
  return { action: "warm" };
}

/** `*`-glob match of a config key against `provider/id` or `id`. */
function matches(pattern: string, model: CacheModel): boolean {
  const regex = new RegExp(`^${pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return regex.test(`${model.provider}/${model.id}`) || regex.test(model.id);
}

export function assumedTtlMs(model: CacheModel, settings: Pick<MainCacheSettings, "assumedTtlMinutes">): number | undefined {
  for (const [pattern, minutes] of Object.entries(settings.assumedTtlMinutes)) if (matches(pattern, model)) return minutes * 60_000;
  return undefined;
}

export interface KeepalivePlan {
  /** Time from main's last request (the turn that started the wait) to the keepalive detach. */
  delayMs: number;
  /** Why this interval: for tests and the tool's details. */
  basis: "configured" | "warmer-window" | "ttl" | "assumed-ttl" | "fallback-ttl";
  /** The cache lifetime it was computed from, when known. */
  ttlMs?: number;
}

export interface KeepaliveInputs {
  model: CacheModel | undefined;
  settings: MainCacheSettings;
  /** Pi's `cacheWarming` setting (`off` | `streaming` | `idle`; Pi's default is idle). */
  warmingMode: string | undefined;
  /** Main's thinking level: Anthropic budget thinking cannot be replayed. */
  thinking: string | undefined;
  /** Main's last prompt size in tokens (Pi's economics); 0 when unknown. */
  promptTokens: number;
  /** Whether an orche background job runs (the `warming` override applies). */
  jobRunning: boolean;
}

/** Margin before the cache's expiry at which keepalive fires: 10% of the lifetime, between 1 and 5 minutes. */
const marginMs = (ttlMs: number) => Math.min(5 * 60_000, Math.max(60_000, Math.floor(ttlMs * 0.1)));

/**
 * When an attached wait should be released so that main refreshes its cache, measured from main's last request; undefined: no
 * keepalive. "auto":
 * - the model declares a cache lifetime and Pi's CacheWarmer will keep refreshing it (warming on, replayable request, and either the
 *   `warming` override during a background job or Pi's own economics saying `warm`): after the CacheWarmer's 60-minute window, i.e.
 *   its last warm plus one lifetime, minus a margin (1h TTL: 109 minutes; 40m: 72; 5m: 58);
 * - it declares a lifetime but Pi will not warm it: one lifetime minus the margin, unless the override is off and Pi stops for a
 *   priced model's economics (then a full request is not worth it either);
 * - no declared lifetime: `assumedTtlMinutes` (first matching key), else `fallbackTtlMinutes`, minus the margin; nothing when the
 *   fallback is `false`.
 * Intervals below {@link MIN_AUTO_KEEPALIVE_MS} are skipped. A configured number is used as it is.
 */
export function keepalivePlan(inputs: KeepaliveInputs): KeepalivePlan | undefined {
  const { model, settings } = inputs;
  if (settings.keepalive === false) return undefined;
  if (typeof settings.keepalive === "number") return { delayMs: Math.round(settings.keepalive * 60_000), basis: "configured" };
  if (!model) return undefined;
  const auto = (delayMs: number, basis: KeepalivePlan["basis"], ttlMs: number): KeepalivePlan | undefined => delayMs >= MIN_AUTO_KEEPALIVE_MS ? { delayMs, basis, ttlMs } : undefined;
  let ttlMs: number | undefined;
  try { ttlMs = getPromptCacheTtlMs(model as Model<Api>, undefined); } catch { ttlMs = undefined; }
  if (ttlMs === undefined) {
    const assumed = assumedTtlMs(model, settings);
    if (assumed !== undefined) return auto(assumed - marginMs(assumed), "assumed-ttl", assumed);
    if (settings.fallbackTtlMinutes === false) return undefined;
    const fallback = settings.fallbackTtlMinutes * 60_000;
    return auto(fallback - marginMs(fallback), "fallback-ttl", fallback);
  }
  const delay = getCacheWarmingDelayMs(ttlMs);
  const replayable = isCacheWarmingReplayable(model as Model<Api>, inputs.thinking && inputs.thinking !== "off" ? { reasoning: inputs.thinking as never } : undefined);
  const warmingOn = inputs.warmingMode !== "off" && delay !== undefined && replayable;
  if (warmingOn) {
    const overridden = settings.warming && inputs.jobRunning;
    let economics: ReturnType<typeof evaluateCacheWarming> | undefined;
    try { economics = evaluateCacheWarming(model as Model<Api>, Math.max(0, inputs.promptTokens), "streaming"); } catch { economics = undefined; }
    if (overridden || economics?.action === "warm") {
      const warms = Math.max(0, Math.floor((CACHE_WARMING_MAX_AGE_MS - WARM_DRIFT_MS) / delay!));
      return auto(warms * delay! + ttlMs - marginMs(ttlMs), "warmer-window", ttlMs);
    }
    // Override off, and Pi weighed a refresh of a priced model and found it not worth $0.05: a full main request is not worth it either.
    if (economics?.economicsAvailable) return undefined;
  }
  return auto(ttlMs - marginMs(ttlMs), "ttl", ttlMs);
}

/** A `streamSimple` call's options as far as the keeper reads them (Pi's `ModelsSimpleStreamOptions`). */
type RequestOptions = { maxTokens?: number; disableContinuation?: boolean; cacheRetention?: string; reasoning?: unknown; sessionId?: string } & Record<string, unknown>;

/** One-token cache refreshes (Pi's CacheWarmer and the keeper alike) are sent with `getCacheWarmingRequestOptions`. */
export const isCacheWarmRequest = (options: RequestOptions | undefined): boolean => options?.maxTokens === 1 && options.disableContinuation === true;

export interface ReplayPlan {
  /** Time from the last refresh of main's cache (its last request or warm) to the keeper's warm. */
  delayMs: number;
  /** The cache lifetime: a warm after it has passed would only write the cache afresh, so the keeper skips it. */
  ttlMs: number;
  basis: "configured" | "after-pi-warm" | "assumed-ttl" | "fallback-ttl";
}

/**
 * When the keeper (MainCacheKeeper) refreshes main's cache with a one-token replay of its last request while main waits on work;
 * undefined: never. Each delay counts from the last refresh, so Pi's own warms (which reset it) go first and the keeper only fills
 * in where Pi stopped: past its 60-minute window, or a decision that stayed `stop`.
 * - `keepalive: false`, a request that cannot be replayed (Anthropic budget thinking) or one without caching: none.
 * - A configured number: that interval.
 * - A declared `promptCache` lifetime: just after Pi's own refresh would have been too late (its warm at 90% of the lifetime plus
 *   60% of the rest; 1 h: 57.6 min), unless `warming` is off and Pi stops a priced refresh for its economics.
 * - No declared lifetime: `assumedTtlMinutes`, else `fallbackTtlMinutes` (none when `false`), minus the keepalive margin.
 */
export function replayPlan(inputs: { model: CacheModel; options: RequestOptions | undefined; settings: MainCacheSettings; promptTokens: number }): ReplayPlan | undefined {
  const { model, options, settings } = inputs;
  if (settings.keepalive === false || options?.cacheRetention === "none") return undefined;
  if (!isCacheWarmingReplayable(model as Model<Api>, options as never)) return undefined;
  let declared: number | undefined;
  try { declared = getPromptCacheTtlMs(model as Model<Api>, options as never); } catch { declared = undefined; }
  let ttlMs = declared;
  let basis: ReplayPlan["basis"] = "after-pi-warm";
  if (ttlMs === undefined) {
    const assumed = assumedTtlMs(model, settings);
    if (assumed !== undefined) { ttlMs = assumed; basis = "assumed-ttl"; }
    else if (settings.fallbackTtlMinutes !== false) { ttlMs = settings.fallbackTtlMinutes * 60_000; basis = "fallback-ttl"; }
    else return undefined;
  }
  if (typeof settings.keepalive === "number") return { delayMs: Math.round(settings.keepalive * 60_000), ttlMs, basis: "configured" };
  if (declared === undefined) return { delayMs: ttlMs - marginMs(ttlMs), ttlMs, basis };
  if (!settings.warming) {
    let economics: ReturnType<typeof evaluateCacheWarming> | undefined;
    try { economics = evaluateCacheWarming(model as Model<Api>, Math.max(0, inputs.promptTokens), "streaming"); } catch { economics = undefined; }
    if (economics?.economicsAvailable && economics.action === "stop") return undefined;
  }
  const piDelay = getCacheWarmingDelayMs(declared);
  if (piDelay === undefined) return undefined;
  return { delayMs: piDelay + Math.floor((declared - piDelay) * 0.6), ttlMs, basis };
}

type StreamResult = { stopReason?: string; provider: string; model: string; responseModel?: string; usage: unknown };

export interface MainCacheKeeperDeps {
  settings: () => MainCacheSettings;
  /** Whether main waits on work now: one of its tool calls runs (direct mode's bash, orche_spawn, an attached orche_task) or an orche job. */
  active: () => boolean;
  /** Main's current model: a replay is skipped once the model changed. */
  currentModel: () => Pick<Model<Api>, "provider" | "id"> | undefined;
  /** Main's last prompt size in tokens (Pi's economics when `warming` is off). */
  promptTokens: () => number;
  /** Main's model runtime `streamSimple` (the observed one: the keeper's own warm is seen as a refresh). */
  stream: (model: Model<Api>, context: unknown, options: Record<string, unknown>) => { result(): Promise<StreamResult> };
  /** A successful warm, to record its usage. */
  warmed: (message: StreamResult) => void;
  now?: () => number;
}

/**
 * Keepalive for main's own waits (docs/main-cache.md "Keeper"): main's prompt cache beyond Pi's CacheWarmer. Pi refreshes main's
 * cache for at most 60 minutes after main's last real request, so a tool call that keeps main waiting longer (a long bash, an
 * orche_spawn round, an attached orche_task between keepalive releases) let the cache expire. The keeper observes every request of
 * main's session ({@link observe}: the real ones it may replay, the warms that refresh it) and, while main waits on work, sends the
 * same one-token replay Pi's CacheWarmer would ({@link replayPlan}): only when nothing else refreshed the cache in time.
 */
export class MainCacheKeeper {
  private last: { model: Model<Api>; context: unknown; options: RequestOptions | undefined; refreshedAt: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  constructor(private readonly deps: MainCacheKeeperDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** A `streamSimple` call of main's session: a real request becomes the one to replay, a warm (Pi's or ours) refreshes it. */
  observe(model: Model<Api>, context: unknown, options: RequestOptions | undefined): void {
    if (isCacheWarmRequest(options)) {
      if (this.last) this.last.refreshedAt = this.now();
    } else {
      this.controller?.abort();
      this.controller = undefined;
      this.last = { model, context, options, refreshedAt: this.now() };
    }
    this.update();
  }

  /** (Re)schedule the next replay from the last refresh; call when main starts waiting (a tool call starts). */
  update(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const last = this.last;
    if (!last || !this.deps.active()) return;
    const plan = this.plan(last);
    if (!plan) return;
    this.timer = setTimeout(() => void this.fire(last, plan), Math.max(0, last.refreshedAt + plan.delayMs - this.now()));
    this.timer.unref?.();
  }

  /** The replay plan of the request being kept (tests, /orche status). */
  plan(last = this.last): ReplayPlan | undefined {
    if (!last) return undefined;
    try { return replayPlan({ model: last.model, options: last.options, settings: this.deps.settings(), promptTokens: this.deps.promptTokens() }); } catch { return undefined; }
  }

  private async fire(last: NonNullable<MainCacheKeeper["last"]>, plan: ReplayPlan): Promise<void> {
    this.timer = undefined;
    if (this.last !== last || !this.deps.active()) return;
    // The cache was refreshed meanwhile (a warm the timer did not see yet): wait from that refresh instead.
    if (this.now() < last.refreshedAt + plan.delayMs) { this.update(); return; }
    // Expired already: a replay would only write it afresh, which main's next request does anyway.
    if (this.now() >= last.refreshedAt + plan.ttlMs) return;
    const current = this.deps.currentModel();
    if (!current || current.provider !== last.model.provider || current.id !== last.model.id) return;
    const controller = new AbortController();
    this.controller = controller;
    last.refreshedAt = this.now();
    try {
      const message = await this.deps.stream(last.model, last.context, getCacheWarmingRequestOptions((last.options ?? {}) as never, controller.signal) as Record<string, unknown>).result();
      if (this.last === last && message.stopReason !== "error" && message.stopReason !== "aborted") this.deps.warmed(message);
    } catch {
      // Best effort, like Pi's own warms: never affects main's run.
    }
    if (this.controller === controller) this.controller = undefined;
    if (this.last === last) this.update();
  }

  /** Forget the request (session end, a new session). */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.last = undefined;
  }
}

type Observer = (model: Model<Api>, context: unknown, options: RequestOptions | undefined) => void;
const OBSERVER_SLOT = Symbol.for("pi-orche.main-cache.observer");

/**
 * Sees every `streamSimple` call of main's model runtime: Pi's agent loop, its CacheWarmer and extensions all stream through the
 * runtime behind `ctx.modelRegistry` (Pi builds that registry on the session's runtime). The runtime is wrapped once; a later call
 * (a new session, /reload) only replaces the observer. False when this Pi does not expose the runtime (no keeper then).
 */
export function observeMainRequests(ctx: { modelRegistry: unknown }, observer: Observer): boolean {
  const runtime = (ctx.modelRegistry as { runtime?: Record<string | symbol, unknown> } | undefined)?.runtime;
  if (!runtime || typeof runtime.streamSimple !== "function") return false;
  let slot = runtime[OBSERVER_SLOT] as { observer: Observer } | undefined;
  if (!slot) {
    slot = { observer };
    const original = (runtime.streamSimple as (...args: unknown[]) => unknown).bind(runtime);
    const held = slot;
    runtime.streamSimple = (model: Model<Api>, context: unknown, options: RequestOptions | undefined) => {
      try { held.observer(model, context, options); } catch { /* observing never affects the request */ }
      return original(model, context, options);
    };
    runtime[OBSERVER_SLOT] = slot;
  }
  slot.observer = observer;
  return true;
}
