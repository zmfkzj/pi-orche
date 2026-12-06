# Lean `direct` mode and main's default bash timeout (2026-12-07)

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
request-local, once the tool images since the last pruning point exceed 8 images or 8 MB, the older ones are replaced by a short note down
to the newest 4 / 4 MB; user attachments and the transcript are untouched, and a request with fewer images is unchanged. (Before, only
worker sessions had this; a screenshot-heavy direct session carried every image on every request.) Main has no worker cache anchors.

## Verification

`test/extension/direct.test.ts` (settings, timeout fill/override/disable, real Pi sessions: default timeout hit and note, explicit
override, delegating mode, Jev refusal before the timeout, Esc abort, spill of a defaulted call, image batching in main),
`test/extension/mode.test.ts` (direct/single tool matrix, `full`, direct → one-shot single → saved single → reload → direct, external
paths with Pi's native edit), `test/extension/extension.test.ts` (lean set, the `full`/`anchored` opt-out, and the first request of a faux session: 12.2 KB full vs 7.0 KB lean, system prompt + tool schemas),
`test/extension/single-mode.test.ts` (direct rule snapshot). No new live benchmark was run for this change.
