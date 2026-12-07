# Main's prompt cache during long orche tasks (`mainCache`)

Source: `src/extension/main-cache.ts`, wiring in `src/extension/index.ts` (`attachOptions`, `turn_start`, `cache_warming_decision`),
the release itself in `src/extension/jobs.ts` (`TaskJobs.wait` / `keepalive`), its text in `src/extension/job-view.ts`.

## Why main's cache expires while a worker runs

While an attached `orche_task` (or `orche_task_attach`) waits for its job, main's agent run sits inside that tool call and sends
no model request. Progress updates are UI events only; they never reach the provider. Main's prompt cache entry therefore ages from
the request that made the call. Pi 1.6+ has a built-in **CacheWarmer** (pi-coding-agent `core/cache-warmer.ts`, numbers in pi-ai
`cache-warming.ts`) that replays main's last request with one output token at 90% of the model's `promptCache` lifetime, but:

- it never warms later than **60 minutes** after the real request that started it (30 minutes once main is idle, i.e. after a
  detached job left main without a run), and warm requests do not extend that window;
- it needs the model's `promptCache` lifetime (declared by the provider, e.g. the CLIProxyAPI bundle for Gemini 4 Neon, or
  `models.json` `modelOverrides[...].promptCache`); without one it does nothing;
- each refresh must pass Pi's economics (`expectedSavings >= $0.05`); a model registered with price 0 (subscription routes such as
  CLIProxyAPI's `bts/*`) is "cache economics unavailable", and a priced one with a small prompt is below the threshold: both stop;
- Anthropic budget thinking (no `compat.forceAdaptiveThinking`) cannot be replayed.

With a 1-hour lifetime the CacheWarmer warms once (at 54 minutes) and the entry lives until about 114 minutes after main's last
request; a longer task loses it.

## What orche does

```json
{ "mainCache": { "warming": true, "keepalive": "auto", "assumedTtlMinutes": {}, "fallbackTtlMinutes": 40 } }
```

| value | meaning |
|---|---|
| omitted, `true` | the defaults above |
| `false` | all off: Pi's own warming alone, attached waits are never released for the cache |
| `warming` | `true` (default): while main **waits on work**: an orche **background job** runs (attached or detached; queued jobs wait for it) or one of **main's own tool calls** runs (direct mode's long `bash` or `orche_spawn`, a blocking `orche_task`), every `cache_warming_decision` that Pi resolved to `stop` is returned as `warm`: a model **without prices** ("cache economics unavailable") and a priced model whose refresh Pi found below its $0.05 savings threshold alike. Prices are not faked: session cost totals stay what they were, and warms of priced models are billed. Between tool calls (main idle, or streaming its own response) Pi's decision stands. Pi's CacheWarmer warms for at most 60 minutes after main's last request; beyond that the keeper (below) takes over. Pi only asks when its own warming is on (`cacheWarming` not `off`), the model declares a `promptCache` lifetime and the request can be replayed. |
| `keepalive` | `"auto"` (default), `false`, or a fixed interval in minutes (`0 < n <= 1440`) for every model: the release of attached `orche_task` waits and the keeper's replays |
| `assumedTtlMinutes` | `{ "<provider/id or id, * matches anything>": minutes }`: a cache lifetime to assume for models that declare no `promptCache`; the first matching key wins, so put `"*"` last to override the fallback for all of them. Used by `"auto"` only. Default: none. |
| `fallbackTtlMinutes` | the lifetime assumed for a model with neither a `promptCache` nor a matching `assumedTtlMinutes` key (`"auto"` only): minutes, default **40** (a release every 36 minutes, from the Gemini measurement below), or `false` for no keepalive for such models |

**Keepalive release.** When an attached wait reaches its keepalive time while the job still runs, the call returns with detach reason
`keepalive` (not an error, nothing cancelled) and a one-line result: `Keepalive for J1 (worker W1 implement, running 1h 48m): … Call
orche_task_attach {"job":"J1"} now, as your only action and without any text.` Main's next request reads (and refreshes) the cache,
re-attaches, and Pi's CacheWarmer starts a fresh 60-minute window from that request. The time counts from the start of main's turn
that made the call (`turn_start`, at or before Pi's own warming clock); every attach has its own timer, so a re-attach starts a new
one. If input for main is waiting at that moment (a steer or a woken session-bus note), the call detaches as `input` instead. A job
that ends first returns its result to the call as before; a job that ends between the release and the re-attach delivers its result
once as an `orche-task-result` message (exactly-once delivery is unchanged). Blocking calls (`wait:true`, print/JSON mode),
`wait:false`, `/orche detach`, Esc, steers, peer notes, cancel and queued tasks behave as before.

**Keeper (keepalive for main's own waits).** A wait that is not an attached `orche_task` cannot be released: direct mode's long
`bash`, an `orche_spawn` round, a blocking `orche_task wait:true`, or a detached job while main is idle. For these the keeper
(`MainCacheKeeper`, `replayPlan`) refreshes main's cache itself, with the same one-token replay Pi's CacheWarmer sends: it observes
every `streamSimple` call of main's session on the model runtime behind `ctx.modelRegistry` (`observeMainRequests`; the agent loop,
Pi's warms and its own), keeps main's last real request, and while main waits on work replays it (`getCacheWarmingRequestOptions`:
one output token, no retries) when nothing else refreshed the cache in time. Each delay counts from the last refresh, so Pi's warms
inside their 60-minute window come first and the keeper only fills in after it (or where Pi stopped):

| situation | keeper's replay after the last refresh |
|---|---|
| `promptCache` lifetime declared | 90% of the lifetime (Pi's warm) + 60% of the rest, i.e. just after Pi's refresh deadline: **1 h → 57.6 min** (first at 111.6 min after main's request, after Pi's warm at 54), 5 min → 4.8 min; none with `warming: false` for a priced refresh Pi declines |
| no `promptCache` | `assumedTtlMinutes` or `fallbackTtlMinutes` − margin (40 min → 36 min) |
| `keepalive` a number | that interval |
| `keepalive: false`, budget thinking (not replayable), `cacheRetention: "none"`, fallback `false` | none |

A replay is skipped once the cache has expired (main's next request writes it anyway), after a model switch, and while main is idle
with no job running. Each successful replay is recorded as a `cache_warm` usage entry with the note `orche keepalive` (Pi records its
own warms the same way). With "auto" an attached `orche_task` is released (109 min for 1 h) before the keeper would replay (111.6 min),
so the two do not double up.

**`"auto"`** (`keepalivePlan`), from the current main model:

| situation | keepalive after main's last request |
|---|---|
| `promptCache` lifetime declared and Pi will keep warming it (warming not `off`, replayable request, and either the `warming` override during a background job, or Pi's own economics saying `warm`) | the CacheWarmer's last warm inside its 60 minutes (2 minutes of drift allowance) + one lifetime − margin: **1 h → 109 min**, 40 min → 72 min, 5 min → 58 min |
| lifetime declared, Pi will not warm (warming `off`, budget thinking, or `warming: false` for an unpriced model) | one lifetime − margin (1 h → 55 min) |
| lifetime declared, `warming: false`, priced model that Pi stops for its economics (small prompt) | none: a full main request costs more than the one-token refresh Pi declined |
| no `promptCache`, `assumedTtlMinutes` matches | assumed lifetime − margin (40 min → 36 min) |
| no `promptCache`, no match | `fallbackTtlMinutes` − margin (default 40 min → 36 min); none when it is `false` |

The margin is 10% of the lifetime, between 1 and 5 minutes. `"auto"` never releases more often than every 10 minutes: each release
costs main one full request (cache read of the whole prompt plus a few output tokens), which only pays for long prompts. The fallback
also applies to models that cache nothing at all (a release then only costs that request); set `fallbackTtlMinutes: false` for them.

## Gemini (CLIProxyAPI `gemini-4-neon-high` / `-xhigh`): measured, declared as 2400 s

Gemini on CLIProxyAPI uses implicit, provider-managed caching without a documented lifetime. Measured from all local session files on
2026-11-28 (pairs of consecutive requests of the same provider/API/model on the session tree, no compaction or model change between,
errors excluded; hit = second request read at least half of the first one's prompt from cache, zero = read nothing):

| `gemini-4-neon-xhigh` gap | pairs | hit | zero |
|---|---|---|---|
| < 10 min | 1,218 | 91.2–100% per minute bucket | 22 |
| 10–30 min | 561 | 90.9–97.9% per bucket | 28 |
| 30–45 min | 88 | 85 (96.6%) | 2 |
| 45–50 min | 4 | 0 | 4 |
| 50–60 min | 4 | 3 | 0 |
| 60–150 min | 13 | 6 (4 partial) | 3 |
| ≥ 180 min | 6 | 0 | 6 |

Longest hit 108.2 min; zero-read misses as early as 0.2 min. `gemini-4-neon-high` (92 pairs): hits up to 57.5 min, misses at 40.3,
60.2 and 226.7 min. The entry usually survives about 45 minutes. The CLIProxyAPI bundle (`cliproxyapi/` overlay of the provider's
`src/registration.ts`, see its overlay/README.md) therefore declares `promptCache: { short: 2400, long: 2400 }` for exactly these two
models (also routing-prefixed IDs). With it, Pi's CacheWarmer schedules a one-token refresh at 36 minutes; the models are priced 0,
so Pi's economics stop it, and orche's `warming` override sends it while a background job runs; keepalive releases at 72 minutes.
40 minutes is an empirical scheduling estimate, not a provider guarantee: it is not established that the one-token replay renews
Gemini's implicit cache, and Pi's idle horizon (30 minutes once main has no run) still applies. Other Gemini models get the 40-minute
keepalive fallback only. `models.json` `modelOverrides[...].promptCache` overrides the declared value per model.

The tables come from `python3 scripts/cache-gaps.py gemini` (read-only over `~/.pi/agent/sessions`; `GAPS_LIST=1` lists every gap of
30 minutes or more); re-run it before changing the value.

### Cross-run boundary: zero reads that are not orche's (2026-12-01)

Session `--home-arthur-analysis-kimchi--/2026-12-01T04-56-55-884Z_01a22ff6-…` (main `cliproxyapi/gemini-4-neon-xhigh`): run 1
delegated an attached `orche_task` (J1, 12.8 min, read 18,966 when its result came back), answered, and the user's next prompt
started run 2 4.1 minutes later. Its first request read **0 of 24,831** prompt tokens (input 26,655); the request after it read
26,656. Nothing between them changed main's prefix:

- the transcript has no system/tool-loadout patch, compaction, model or thinking change, and no image;
- CLIProxyAPI's log (`oauth/logs/core-start-output.log`, local time) shows the request (`b15f3607`, 14:15:37) as
  `session-affinity: LCP cache hit | session=lcp:v1:a... prefix=13 auth=antigravity-kzzang131@gmail.com.json`: the gateway's
  Merkle prefix of the request matched all 13 messages of the previous request (`6f6598fe`, `prefix=11`), on the same and only
  Antigravity credential, one attempt, no retry, fallback or reasoning-replay warning;
- `test/extension/main-cross-run-prefix.test.ts` pins this boundary in a real Pi session: after an attached `orche_task` and
  the answer, the next prompt's first request repeats the previous request's messages unchanged, also as serialized for a
  Chat Completions gateway without mid-conversation system messages (where a changed `orche-delegation` section, added
  request-locally by `context_with_system`, would be folded into the leading system message and change the whole prefix).

The zero read is the upstream implicit cache's (Antigravity/Gemini, best effort, no documented lifetime). Across all local
sessions, `gemini-4-neon-xhigh` read nothing on 6 of 895 tool continuations and 24 of 959 new-prompt requests within 5
minutes; in direct main sessions 33 of 40 new-prompt requests within 10 minutes read the whole previous prompt, and the two
unexplained zero reads (this one and `agent_workflow` 2026-11-30 10:40 UTC) both have the same gateway signature (LCP hit,
same credential). The smaller notices Pi shows on the same session (`Cache miss` with about 2,050 tokens at requests 2 and 3)
are Gemini's prefix granularity: 299 of 439 partial reads above Pi's 1,024-token noise floor fall 2,048 to 2,559 tokens short.
Neither is controllable from orche; the warming/keepalive above is for gaps of tens of minutes and does not apply to 4 minutes.

## Miss cost: keep main small (`mainCompaction.maxTokens`)

A miss re-writes main's whole prompt, so its cost grows with main's context. `mainCompaction.usageRatio` alone scales with the
window: on a 1M-token window, `0.5` lets main reach 524k tokens. `mainCompaction.maxTokens` (whole tokens, 30,000 to 10,000,000;
unset by default) compacts above the lower of the two, e.g. `{ "mainCompaction": { "usageRatio": 0.5, "maxTokens": 300000 } }`.
Each compaction itself replaces the prefix once (one full write), so a ceiling far below the working size only trades misses for
compactions. See docs/compaction.md.
