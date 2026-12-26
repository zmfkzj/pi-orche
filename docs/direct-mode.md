# Lean `direct` mode, main's default bash timeout, and main as the orchestrator (2026-12-07)

`direct` mode is meant to be plain Pi plus orche's safety and hygiene. The 2026-12-06 A/B/C benchmark
([stage-eval-abc-2026-12-06.md](stage-eval-abc-2026-12-06.md), FreeHand in
[stage-eval-freehand-2026-12-06.md](stage-eval-freehand-2026-12-06.md)) showed where `orche direct` (B) differed from plain Pi (A)
in ways that cost success or tokens. Three settings come from those findings.

| Finding (B = orche direct, A = plain Pi, 8 tasks × 3 runs) | Change | Setting (`orche.config.json`, top level) |
|---|---|---|
| `find`, `ls`, `ast_search`, `ast_rewrite`, `diagnostics`: 0 calls in 24 B runs, about 7 KB of schemas on every request (B 15.9 KB median first request vs A 8.8 KB) | direct no longer carries them: its request has `read`, `bash`, `edit`, `write`, `grep` | `"direct": { "tools": "lean" }` (default) or `"full"` (all as before) |
| anchored `edit` rejected in 14 of 76 B calls (stale anchors, a line number or source text passed as an anchor) vs Pi's `edit` 2 of 55 in A; B also read 91 times vs A 29 | direct uses Pi's own `read`/`edit` (exact-text `oldText`/`newText`) | `"direct": { "readEdit": "native" }` (default) or `"anchored"` (orche's LINE#TAG pair) |
| 2 already-passing d8 runs lost: an unbounded `npm test` after `git stash` ran 70+ minutes until the 120-minute harness guard; FreeHand's 120 s default bash timeout saved 2 of 3 such runs | a main-session `bash` call without `timeout` gets 120 s | `"bashTimeout": { "enabled": true, "seconds": 120 }` (defaults) |
| direct's `orche-delegation` section was 446 characters, half of it about delegation tools direct does not carry | one sentence (209 characters): only the external-path contract | — |

Subsequent prompt changes: direct also carries the optional split rule below and a targeted contract check (`src/single/contract.ts`). Before dependent edits, distinguish materially different external behaviors or missing required names with an example. Use the request, authoritative docs and consumers first; ask one question with options only if the user must decide. In an unattended run, state a safe assumption or blocker. The agreed example becomes a regression test. This adds no tools, mandatory review phase or extra agent. The byte counts above are historical.

What stays exactly as it was in direct: the Jev Bash safety review (`bashReview`, [bash-review.ts](../src/extension/bash-review.ts)), the
output filter and spill of long bash/grep output ([spill.ts](../src/tools/spill.ts), `.orche/artifacts/`), the context warning, and
`/orche direct <PROMPT>` / `/orche mode direct`. The delegating modes (`single`, `ultra`, `mdsd`), `orche_task` workers, sub-workers and
`pi-eval-loop` configs are unchanged: they keep every tool and orche's anchored `read`/`edit`.

## Tools (`direct.tools`)

`MainModeState.apply` ([mode.ts](../src/extension/mode.ts)) already removed the delegation tools in direct and recorded what it removed
(the `orche-tools` session entry), so a switch back restores exactly those. Lean direct adds `LEAN_DIRECT_OFF` to that set; a switch to
`single` (`/orche mode single`, a one-shot `/orche single <PROMPT>`) restores them, a reload or resume keeps the mode's set, and tools of
other extensions (MCP, browser, GUI, `tool_search`) are never touched. Only the schemas are switched off: no guard blocks those tools, so
re-activating one by hand works. `--tools` selections are subject to the same mode set as before; use `"tools": "full"` to keep them.

## read/edit (`direct.readEdit`): the decision

Options considered: keep orche's anchored `read`/`edit` in direct (as workers use them), Pi's native pair, or configurable.

- Anchors protect against editing a stale view, and orche's `read` outlines large JS/TS files. But in direct the main model is whatever
  the user runs (Claude Opus 5.5 in the benchmark), and it fell back to Pi habits: 14 of 76 anchored edits were rejected and retried, each
  retry a full extra request on a long context, and the model re-read files 3x as often as plain Pi to get anchors.
- The output filter is not a reason to keep anchored read: `read` is exempt from spill in both pairs, and Pi's `read` truncates at the same
  2,000 lines / 50 KB with offset/limit paging. Spill of bash and grep output is a separate `tool_result` hook and works with either pair.

Decision: **native by default in direct, configurable** (`"readEdit": "anchored"` restores the previous behaviour). Implementation:
`syncReadEdit` in [index.ts](../src/extension/index.ts) runs at the start of every `MainModeState.apply` and re-registers `read`/`edit`
with Pi's `createReadToolDefinition`/`createEditToolDefinition` (bound to the call's cwd) when direct is in force, and with orche's anchored
definitions otherwise. Pi refreshes its registry in place and keeps each tool's active state, so the mode's tool set is unchanged; the
swap only happens on a mode change, which changes the tool set (and the prompt prefix) anyway.

## Default bash timeout (`bashTimeout`)

Pi's `bash` has no default timeout. orche's `tool_call` handler (main session, every mode, codemode's nested bash calls included) now
runs in this order: mode guard, read-only window, Jev review; only for a call that will run, a missing `timeout` is filled with
`bashTimeout.seconds` (Pi 1.8 lets a handler mutate `event.input`). Pi's own bash enforces it: it kills the process tree, keeps the
output it collected, honours Esc (the abort signal) as before, and its result goes through the output filter. A `timeout` the model passed
is never changed. A result that hit the default gets one appended line saying the limit was orche's default and how to lift it (an
explicit larger `timeout`). `enabled: false` restores Pi's unbounded bash. Workers are not affected (their assignment time limits and the
heartbeat bash apply there).

## Image context

Main now batches its tool images the way workers do ([request-size.md](request-size.md), [image-context.ts](../src/pi/image-context.ts)):
request-local, once the tool images since the last pruning point exceed 20 images or 8 MB, the older ones are replaced by a short note down
to the newest 4 / 4 MB; user attachments and the transcript are untouched, and a request with fewer images is unchanged. (Before, only
worker sessions had this; a screenshot-heavy direct session carried every image on every request.) Like workers, main uses one spare
Anthropic cache marker before the oldest retained image and hands off the marker after a prune. Other transports keep their usual payload.

## Main as the orchestrator (2026-12-07, second step)

In direct mode main does the work itself, so it is also the orchestrator (`orchestrator = main`). Three capabilities follow from that.

### Context: the model manages it (`mainCompaction.direct`, default `"model"`)

FreeHand (F in [stage-eval-freehand-2026-12-06.md](stage-eval-freehand-2026-12-06.md)) leaves context management to the model: it
sees its context size after every turn and edits its own transcript. Direct applies part of that ([model-context.ts](../src/extension/model-context.ts)):

- The limit stays `mainCompaction` (`usageRatio` of the current window, `maxTokens` cap), measured with Pi's own estimate.
  `context_prune` is declared from the session start (direct with `"model"`), never mid-run: the tool list is part of the prefix
  Anthropic binds thinking blocks to, and declaring it when the context first reached 80% of the limit dropped every earlier thinking
  block (`prefix_binding_mismatch`; 2026-12-06 agent_workflow: 65 at once, 2026-12-07 razy_miniapp: 31) and rewrote the prompt cache.
- Only above the limit, and only when some result is worth pruning (below), a request-local note (never persisted) ends some
  requests: usage, the limit, and those results with their entry ids, asking to prune them first, all in one `context_prune` call.
  Nothing is forced: no run is interrupted, no turn started, no summary written. Every prune also changes the conversation before the
  reasoning that follows the pruned result, so the provider stops sending that reasoning; the note therefore no longer invites
  pruning from 80% of the limit on (each early prune lost it again), and asks for one batch at the limit, like a compaction would.
- The note is spaced: at once the first time, never on two requests in a row, then every 3 requests while it applies. Pi marks the last message block for the prompt cache, and on a note request that block is the note, so its cache entry
  is never read again; the next request reads the entry of the last note-free request (within the provider's ~20-block lookback).
  A note on every request left no such entry: on 2026-12-07 (edge_emule, `bts/claude-opus-5-5` over CLIProxyAPI, ~237k context
  above the limit) 18 requests in a row read only the ~13k-token system prompt from cache and rewrote ~230k tokens each.
- Only results worth pruning are listed (`worthPruning`): a prune rewrites the cache from the pruned result to the end, so the next
  request writes everything after it at the cache write price instead of reading it, while each later request reads the pruned
  size less. A result is listed when `chars × (20 × read + write) ≥ charsFrom × (write − read)` (prices relative to input from the
  model's Pi `cost`, Anthropic's 0.1 / 1.25 without prices; savings counted over 20 later requests). With the prices of
  `bts/claude-opus-5-5` over CLIProxyAPI (read 0.05, write 2) a result must be about 65% of the context from it on, so in practice
  a large result just read; of the 189 results pruned in the 2026-12-07 edge_emule session 8 pass. Above the limit with nothing
  worth pruning there is no note (it would only cost the reasoning of the turn that reads it).
- Pruning must also be able to bring main back under the limit: every result worth pruning, minus about 400 characters each for
  its replacement (`pruneReachesLimit`). When it cannot, there is no note either, and orche's ratio compaction compacts through
  `ctx.compact()` as with `"api"` (`ModelContext.beyondPruning`, `MainCompactionHooks.modelDriven` → `"fallback"`; mid-run it
  interrupts and continues the response the same way). On 2026-12-07 (edge_emule, after a reload) main was at ~400k against a
  300k limit with only 0.4–1.8k-token results to prune: the model pruned one result at a time, 7 times in 4 minutes, without ever
  getting under. When that compaction cannot run (Pi's `compaction.enabled: false`, a failed or cancelled attempt, or a summary
  that left main above the limit) the user is told once to run `/compact` or start a new session. Right after a prune Pi's
  estimate still counts the pruned results, so the check waits for the next response.
- `context_prune({ prune: [{ id, keep? }] })` replaces the content of earlier tool results with `[pruned by you with context_prune: <call>,
  <size>; kept: <keep>]`. Only tool results (the bulk of a coding session, and the safe choice: every tool call keeps its result, the
  user's and the model's own messages stay). The edits are queued and appended as Pi `context_edit` entries at the end of the turn
  (`turn_end` boundary drafts, after Pi persisted it), so they apply from the next request; the raw transcript, UI and exports keep
  the original, and a reload or resume keeps the edits (Pi's projection).
- Otherwise orche's ratio compaction never calls `ctx.compact()` in direct with `"model"` (`checkMainCompaction` reason `model`); the delegating
  modes keep compacting through the API as before. `"api"` restores that for direct too; `mainCompaction.enabled: false` turns both off.
  Pi's own auto-compaction (`settings.json` `compaction`) is separate: turn it off (`compaction.enabled: false`) so that it does not
  summarize before the model prunes. Pi's overflow recovery is unchanged.

### Model and effort: profiles (`--profile`, `--effort`)

Direct takes the same profiles as single, with main in the orchestrator's place ([main-model.ts](../src/extension/main-model.ts)
`applyDirectTier`): `profiles.<name>.orchestrator`, else `models.orchestrator` (routing.ts `profileTiers`; `null` drops the profile's
own; `{ "model": "main" }` keeps main's model); the first candidate Pi can use (in its model list, with credentials, `extendedContext`)
wins, the others are warnings. Thinking: `--effort` over the tier's level.

| Where | What happens |
|---|---|
| fresh session in direct (startup, `/new`) | the session profile's orchestrator tier; `--model` / `--thinking` on the command line each keep theirs; `models.main` only when no orchestrator tier is set; resumed/reloaded/forked sessions keep their model |
| `/orche mode direct [--profile NAME] [--effort LEVEL]` | saved with the session (`orche-mode` entry) and applied now; without `--profile` the default profile |
| `/orche direct --profile NAME [--effort LEVEL] <PROMPT>` | this request runs on it; model and thinking go back when it ends (settle, abort, or no start), unless the user changed them meanwhile; `--effort` alone keeps the earlier behaviour (thinking only) |
| switching to a delegating mode | main keeps what it runs on (single's orchestrator is the orche_task worker) |

An effort-only change on the same model keeps the existing cache protection (cache-effort.ts): refused with a warning where the provider
has no cache-preserving effort switch. A real model change starts a new cache, so its effort applies. Switching back from an idle
model to the same warm one-shot profile is different: orche warns and honors the requested change by default. To retain the previous
effort even over `--effort`, opt in with [`mainCache.keepProfileEffort`](main-cache.md#returning-to-a-one-shot-profile).

### Sub-workers: `orche_spawn` in direct (`single.spawn`, default on)

Main gets the orchestrator's `orche_spawn` with single's conditions ([workers.ts](../src/extension/workers.ts) `mainSpawnContext`):
the same sub-worker runner, roles (implement, answer, verify, game-asset, video), owned-file write scopes and the after-the-fact conflict
check, `single.maxSubWorkers` per call, at most 2 verification rounds per main run, Jev review of every sub-worker's Bash, capabilities
(browser_fetch, CodeGraph, skills), and the active profile's routing: `profiles.<name>.worker` / `models.worker`, else main's current
model and thinking (the orchestrator's); specialists on their routes, `images` for the image tool. One spawn context per main run; the
run's end, Esc and the session's end cancel what it started. Main itself stays unrestricted: it edits, runs Bash and never has to
delegate. Lean overhead: a compact schema (enums, one-line descriptions) and one sentence in the direct section; a faux first request
is 8.5 KB with it (7.0 KB without, 13.7 KB with `direct.tools: "full"`). `single.spawn: false` removes it.

### GUI sub-workers (`gui: true` in direct's `orche_spawn`)

Direct has no `orche_task`, so its `orche_spawn` is the only way main hands GUI work to a worker with its own desktop. A sub-worker with
`gui: true` asks the session's extensions for the `gui` capability exactly like orche_task's `gui` (same `orche:worker-capability`
request: the sub-worker's id `main.N`, its role and `readOnly` for read-only roles), so pi-gui gives a writing role its persistent agent
browser profile (`workerBrowserProfile`) and a read-only role a desktop without it. The provider's tools, instructions and timeouts join
that sub-worker's session only and end with it. No provider or a refusal fails that sub-worker before it starts (`notStarted`, error
`gui: …`); sub-workers without `gui` ask nothing. A writing-role GUI sub-worker may own no files (`files: []`): its write guard then
refuses every workspace write. `gui` is refused in every other orche_spawn (orche_task workers' sub-workers): there orche_task `gui` stays
the way. Tests: `test/extension/capability.test.ts` "gui capability (direct mode's orche_spawn sub-workers)".

## Verification

`test/extension/direct.test.ts` (settings, timeout fill/override/disable, real Pi sessions: default timeout hit and note, explicit
override, delegating mode, Jev refusal before the timeout, Esc abort, spill of a defaulted call, image batching in main),
`test/extension/mode.test.ts` (direct/single tool matrix, `full`, direct → one-shot single → saved single → reload → direct, external
paths with Pi's native edit), `test/extension/extension.test.ts` (lean set, the `full`/`anchored` opt-out, and the first request of a faux session: 12.2 KB full vs 7.0 KB lean, system prompt + tool schemas),
`test/extension/single-mode.test.ts` (direct rule snapshot), `test/extension/direct-orchestrator.test.ts` (model-driven context in a real
session: note, prune, persisted `context_edit`, smaller next request, reload, no `ctx.compact()`, `api` and single unchanged; profile and
effort at startup, `/orche mode direct`, one-shot with restore, CLI precedence and cache protection; parallel writers, write scopes,
profile worker tier, verification cap, `single.spawn: false`, Esc). The live re-measurement is
[stage-eval-direct-lean-2026-12-07.md](stage-eval-direct-lean-2026-12-07.md).
