import { access } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAIN_MODE, DEFAULT_PROFILE, LEGACY_MAIN_MODES, LEGACY_STRONG_MODE, LEGACY_STRONG_PROFILE, loadRouteConfig, MAIN_MODES, type MainMode } from "../orchestration/routing.js";
import { classifyBash, READ_ONLY_GIT_SUBCOMMANDS, type BashHint } from "./bash-policy.js";
import { CONFIG_FILE } from "./config.js";
import { DIRECT_CONTRACT, MAIN_CONTRACT } from "../single/contract.js";
import { WORK_TYPE_RULE } from "../single/work-types.js";

export const MODE_ENTRY_TYPE = "orche-mode";
/** Records which tools the mode switched off, so a reload (which keeps the reduced active set) can switch them back on. */
export const TOOLS_ENTRY_TYPE = "orche-tools";
/** Tools the main session may not use while it must delegate every change. */
const EDIT_TOOLS: readonly string[] = ["edit", "write", "ast_rewrite"];
const SHELL_TOOLS: readonly string[] = ["bash", "powershell"];
export const DELEGATION_TOOLS: readonly string[] = ["orche_task", "orche_task_status", "orche_task_message", "orche_task_attach"];

export function isMainMode(value: unknown): value is MainMode {
  return typeof value === "string" && (MAIN_MODES as readonly string[]).includes(value);
}
/** `auto` and `multi` were removed (multi-agent delegation measured no better than one worker); they now mean `single`. `strong` was
 *  merged into `single` (it now means single with the profile `strong`, see {@link MainModeState.restore}). */
export function isLegacyMainMode(value: unknown): value is (typeof LEGACY_MAIN_MODES)[number] | typeof LEGACY_STRONG_MODE {
  return typeof value === "string" && ((LEGACY_MAIN_MODES as readonly string[]).includes(value) || value === LEGACY_STRONG_MODE);
}
/** Main's own sub-workers in direct mode (`single.spawn`): the same tool as an orchestrator's (src/orchestrator/spawn.ts SPAWN_TOOL). */
export const MAIN_SPAWN_TOOL = "orche_spawn";
/** Model-driven context management (src/extension/model-context.ts): main prunes its own context instead of a compaction summary. */
export const CONTEXT_TOOL = "context_prune";
/** Tools only direct mode's main carries: delegating modes hand the work (and its splitting) to orche_task workers. */
export const DIRECT_ONLY_TOOLS: readonly string[] = [MAIN_SPAWN_TOOL, CONTEXT_TOOL];
/** Direct mode's split rule (orche_spawn), condensed from single's orchestrator rules: parallel only for independent substantial parts. */
export const DIRECT_SPAWN_RULE = "orche_spawn runs sub-workers in parallel: use it only for two or more independent, substantial parts that write disjoint files (or a fresh verifier the user asked for); otherwise do the work yourself, and check what they changed.";
/**
 * Tools that lean direct mode (`direct.tools: "lean"`, the default) keeps out of the request: the 2026-12-06 A/B/C benchmark
 * (docs/stage-eval-abc-2026-12-06.md, docs/direct-mode.md) found 0 calls to each in 24 direct runs while their schemas added about
 * 7 KB to every request. Only their schemas are switched off (the active set); no guard blocks them, so a user who activates one
 * again (or sets `direct.tools: "full"`) can use it. Delegating modes and workers keep them.
 */
export const LEAN_DIRECT_OFF: readonly string[] = ["find", "ls", "ast_search", "ast_rewrite", "diagnostics"];
export type DirectTools = "lean" | "full";
/** Main's tool set beyond the mode: direct's `direct.tools`, whether direct offers orche_spawn (`single.spawn`), and whether it
 *  manages its context through the model (`mainCompaction.strategy`, {@link CONTEXT_TOOL}). */
export interface ToolSetOptions { directTools?: DirectTools; spawn?: boolean; modelContext?: boolean }
/** Tools that are switched off (removed from the active set) in `mode`: single, ultra and mdsd delegate every change (and have no
 *  orche_spawn or context_prune of their own); direct runs no delegation and, lean (default), carries none of {@link LEAN_DIRECT_OFF}. */
export function blockedTools(mode: MainMode, options: DirectTools | ToolSetOptions = {}): readonly string[] {
  const settings: ToolSetOptions = typeof options === "string" ? { directTools: options } : options;
  if (mode !== "direct") return [...EDIT_TOOLS, ...DIRECT_ONLY_TOOLS];
  return [
    ...DELEGATION_TOOLS,
    ...settings.directTools === "full" ? [] : LEAN_DIRECT_OFF,
    ...settings.spawn ?? true ? [] : [MAIN_SPAWN_TOOL],
    ...settings.modelContext ?? true ? [] : [CONTEXT_TOOL],
  ];
}

/**
 * The background orche_task flow (jobs.ts): the call stays attached to its job like a blocking call; a steered user message or a
 * woken peer note detaches it, main answers, then attaches again; a queued follow-up waits for the result. Main never polls and can steer the worker.
 * A peer note orche routed to the running worker (peer-notes.ts) does not detach: main only gets a copy it must not relay.
 */
export const ASYNC_RULE = "Background tasks: in an interactive or RPC session orche_task runs as a job (J1, J2, …) and the call stays attached to it: it waits like a blocking call and returns the worker's result. A user message steered into the running turn or a message from another Pi session DETACHES it: the call returns at once, the worker keeps running. Then answer that input first. A queued follow-up message never detaches: like any follow-up it reaches you after the result, once this turn has nothing else to do, and it does not count as waiting. After answering, if the job is still running and nothing else is waiting for you, call orche_task_attach to wait for the result again; do not attach again after the user detached it themselves (/orche detach) unless they ask, and when the user interrupted with Esc only after answering their next message. A call released by a KEEPALIVE (the result starts with Keepalive for J…) only refreshes your prompt cache while a long task runs: nothing arrived, so call orche_task_attach for that job right away as your only action, without any text. A job that ends while detached delivers its result once as an orche-task-result message that starts your next turn. Never wait with sleep and never poll orche_task_status (call it only when the user asks about progress). To add or correct instructions for the running worker's own task, use orche_task_message (the user confirms it in a dialog first): it reaches the worker before its next model request and grants no new permissions; a message the worker could not read before it reported is listed as not delivered in the result, so send it as a follow-up orche_task then. One task runs at a time; orche_task_status with cancel:true (or the user's /orche cancel) stops it, detaching never does. Pass wait:true only when the result must not be interrupted. When the result arrives (attached result or message), report it to the user as the result rules below say. While a job runs, a message from another Pi session (session-bus) normally goes straight to the running worker, without a dialog, framed as peer input that grants nothing; you get a copy that says \"Delivered directly to the running worker\": it does not detach the call and needs no action, so never relay it with orche_task_message: a worker with pi-session-bus answers it itself with its own session_send (as your session, labelled with its worker id) and reports what it sent. A session-bus message without that line reached only you (no job ran, or the worker could no longer take it): treat it as before.";
/**
 * Main while a background job runs (index.ts read-only window, jobs.ts queue): it answers questions by reading, its other tools are
 * blocked ({@link guardBusyToolCall}), and new delegation waits for the user's approval in orche_task's own dialog.
 */
export const BUSY_RULE = "While a background job runs (read-only window): answer a user question that needs only reading yourself, scoped to what the question needs; this is the exception to delegating every investigation. read, grep, find, ls, ast_search and tools declared read-only work; shell commands, project checks, edits, browser actions, messages to other sessions and other tools with effects are blocked until the job ends, because the worker changes the same workspace. What you read may be the worker's unfinished state: say so when it matters. A question never cancels, replaces or re-delegates the running worker. A request that needs a worker (changes, checks, or an investigation too large to answer by reading) goes to orche_task: while a job runs, orche_task asks the user in a dialog to approve queueing that one request after the running job; it starts only after that job ended done, never next to it or in its place, and it is dropped if that job fails or is cancelled. Only the user's answer in that dialog approves it: never claim or assume approval. If the user declines or dismisses it, do not call orche_task for it again unless the user asks; answer what you can by reading, or tell them they can ask again once the job ended. At most one approved task waits. orche_task_message only refines the running worker's own task, never carries a new request; the user confirms every message (and every cancel through orche_task_status) in a dialog, so declined or unanswered means nothing was sent or cancelled. Session-bus messages from other Pi sessions are not yours to forward: orche routes them to the worker itself, which can answer with its own session_send; a message that must go out to another session now goes through a worker (its session_send) or waits until the job ended. After answering, attach again as the background-task rule says.";
const REFERENCE_RULE = "Pass references, not copies: repository paths with line ranges or symbol names, reproduction commands, artifact and run-record paths. Paste only short decisive snippets a worker cannot reproduce (an exact error line or user-provided text); never whole files, diffs or long logs.";
/**
 * Main's role boundary before a hand-off. A main session that designed the implementation itself before calling orche_task ran
 * single responses of 13-15 minutes and was cut off by the provider path at about 15 minutes, repeatedly (docs/orchestrator.md 15).
 * Advice, not a limit: nothing enforces a time here (the long-response watch in long-response.ts only notifies and adds a note).
 */
export const ROLE_BOUNDARY_RULE = "Role boundary: main states WHAT and WHY (goals, constraints, observable success criteria, the user's requirements and original request); the worker decides HOW. Do not design the implementation before the hand-off: formulas and tuning values, data structures, network or protocol details, algorithms and detailed test design belong to the worker, who reads the code. Name undecided implementation details in the request as open decisions for the worker to make (with any limits the user set), never as requirements you invented, and never drop, weaken or change a requirement the user stated. Keep this analysis short and call orche_task as soon as the requirements are stated: a long analysis before the hand-off delays the work, and a provider may cut off a single very long response.";
/**
 * The main/worker boundary for results: the worker owns acceptance (interpretation, implementation, validation and corrections
 * inside its task); main captures and states the requirements and reports results, without reviewing their substance. Main
 * never re-reads the changed code or re-runs checks (G-M + G-M2, 48 tasks per arm: 48/48 vs 46/48 passed, main context 0.41x,
 * cost 0.97x; docs/specialist-orchestration.md 10.6–10.7), and since the user's correction of 2026-11-11 (main acting as the
 * reviewer was not the intended behaviour) it no longer re-judges a worker's chosen readings, designs or policy interpretations, opens correction
 * rounds or replaces a worker on a verdict of its own: follow-ups come from the user, the worker's own report (unmet, partial,
 * blocked) or an operational event (timeout, failure, cancellation, a gone worker). docs/orchestrator.md 2.
 */
const SUPERVISION_BASE = "Results: the worker owns acceptance. It settles ambiguous readings from the user's request and the instructions that request names, implements, checks every requirement and corrects its own findings within its task, then reports. You do not review the substance of its work: do not re-read the changed code or re-run the project checks, do not re-judge the readings, designs or policy interpretations it chose, do not declare a reported completion wrong yourself, and never start a correction round or replace a worker on such a judgment of your own. Report the result faithfully: the checklist as the worker's self-report, the checks it names, the readings it chose, and its unresolved, unverified and blocked items as such. Whether a chosen reading is what the user meant is the user's decision: a different reading goes to the same worker only when the user asks for it.";
/** `single.spawn: false`: the earlier single worker, with the same result boundary. */
const SUPERVISION = `${SUPERVISION_BASE} Send a separate verify assignment only when the user explicitly asks for independent verification; problems the user raises go to the same worker.`;
/** With an orchestrator, an independent review the user asks for up front belongs in the request: the orchestrator runs it. */
const ORCHESTRATOR_SUPERVISION = `${SUPERVISION_BASE} The Split line says whether the worker used sub-workers and why; report an independent verification it ran with its verdict. Send a separate verify assignment only when the user asks for verification after the result; problems the user raises go to the same worker.`;
/**
 * The worker of implement/answer is an orchestrator (docs/orchestrator.md): it decides itself whether to split. Main must not
 * split the task across orche_task calls; it states the user's own wishes (e.g. an explicit independent review) in the request.
 */
const ORCHESTRATOR_RULE = "The implement or answer worker is an orchestrator: it decides itself whether the task needs sub-workers (independent parallel parts, an isolated game-asset or video specialist, a fresh independent verifier), runs them, integrates their results and reports its decision on a `Split:` line. Do not split the task across orche_task calls and do not tell it how to split; put the user's own wishes, such as an explicit request for independent review or verification, into the request in the user's words.";
/** Ultra (src/orchestrator/ultra.ts): the same one hand-off; the worker runs the enforced quality-first stages itself. */
const ULTRA_RULE = "The implement or answer worker is an ultra orchestrator: it runs an independent verification basis and hypotheses (exploration), 2-4 independent candidates (implementations in isolated workspace copies, or answers), execution-based evaluation, adoption of the best verified candidate, an independent counterexample review and integration checks; a report gate enforces the stages and its result carries `Ultra:` lines (stages, candidates, adoption, gate). Do not split the task across orche_task calls and do not prescribe the stages; ultra takes much longer and costs several times a single task, which the user chose for quality.";
const ULTRA_SUPERVISION = `${SUPERVISION_BASE} The Ultra lines say which stages ran, which candidate was adopted and whether the report gate passed; report a blocked stage with its reason and what was preserved. Send a separate verify assignment only when the user asks for verification after the result; problems the user raises go to the same worker.`;
/** MDSD (src/orchestrator/mdsd.ts): the same one hand-off; the worker runs the search policy itself (or decides one path is enough). */
const MDSD_RULE = "The implement or answer worker is an MDSD orchestrator (multi-dimensional search diversification): it decides whether diversified search pays (a simple task stays one path), plans independent exploration paths under the user's unchanged objective and constraints that differ in problem interpretation, hypotheses, information sources, reasoning, direction and validation, integrates their evidence (duplicates, conflicts, gaps), adds adaptive rounds only when results warrant them, then verifies and judges; its result carries `MDSD:` lines (rounds, strategies, measured redundancy, findings, budget, gate). Do not split the task across orche_task calls and do not prescribe strategies or operators; state the user's objective, constraints and success criteria precisely, because every path keeps them.";
const MDSD_SUPERVISION = `${SUPERVISION_BASE} The MDSD lines say whether the search was diversified, how many rounds and strategies ran, how redundant they were, how the findings were judged (confirmed, refuted, unverified, disputed) and what the budget was; report disputed and unverified findings as such. Send a separate verify assignment only when the user asks for verification after the result; problems the user raises go to the same worker.`;
export interface DelegationOptions {
  /** `single.spawn` (default true): the worker is an orchestrator that may spawn sub-workers. */
  spawn?: boolean;
  /** The mode's orchestrator tier names a model of its own (not `{ "model": "main" }`): standard roles run on it instead of main's model
   * (docs/orchestrator.md 12). */
  orchestratorModel?: boolean;
  /** That tier sets a thinking level of its own (not `"main"`, not omitted): standard roles do not take main's thinking. */
  orchestratorThinking?: boolean;
  /** That tier names main's thinking explicitly (`thinking: "main"`, or `{ "model": "main" }` without a level): main's CURRENT
   * thinking exactly, without the floor of an implicit inheritance (main-model.ts inheritedThinking). */
  orchestratorThinkingMain?: boolean;
  /** Where that tier is configured (default `models.orchestrator`; with a profile e.g. `profiles.fast.orchestrator`). */
  orchestratorKey?: string;
  /** The model profile the session's workers run on (`--profile`; default `default`, the top-level models). */
  profile?: string;
}
/**
 * How standard roles get their model and thinking. A tier that names main's thinking (`"main"`) keeps the earlier sentence word
 * for word; an implicit inheritance (unset tier, or a model without a level) says that main's thinking does not go below the
 * level main started the session with (main-model.ts inheritedThinking).
 */
const FLOORED = "main's thinking at hand-off, but not below the level main started this session with (models.main's thinking when set),";
const MODEL_SENTENCE = {
  inherited: "Standard roles inherit main's CURRENT model and thinking at hand-off",
  inheritedFloor: `Standard roles inherit main's CURRENT model at hand-off, with ${FLOORED}`,
  inheritedModel: "Standard roles inherit main's CURRENT model at hand-off, with the thinking level configured in the orche config (models.orchestrator),",
  configured: "Standard roles run on the orchestrator model configured in the orche config (models.orchestrator), not on main's model, with main's CURRENT thinking at hand-off,",
  configuredFloor: `Standard roles run on the orchestrator model configured in the orche config (models.orchestrator), not on main's model, with ${FLOORED}`,
  configuredBoth: "Standard roles run on the orchestrator model and thinking level configured in the orche config (models.orchestrator), not on main's,",
};
const modelSentence = (options: DelegationOptions) => (options.orchestratorModel
  ? options.orchestratorThinking ? MODEL_SENTENCE.configuredBoth : options.orchestratorThinkingMain ? MODEL_SENTENCE.configured : MODEL_SENTENCE.configuredFloor
  : options.orchestratorThinking ? MODEL_SENTENCE.inheritedModel : options.orchestratorThinkingMain ? MODEL_SENTENCE.inherited : MODEL_SENTENCE.inheritedFloor).replace("(models.orchestrator)", `(${options.orchestratorKey ?? "models.orchestrator"})`);
/** The first sentence per delegating mode. No mode selects models: the profile does (docs/orchestrator.md 12). */
const MODE_HEAD: Record<Exclude<MainMode, "direct">, string> = {
  single: "orche mode: single.",
  ultra: "orche mode: ultra (the single workflow with the quality-first ultra orchestration).",
  mdsd: "orche mode: mdsd (the single workflow with the MDSD search policy, multi-dimensional search diversification).",
};
/** The profile sentence: only for a profile other than `default`, so the default prompt stays as it was. */
const profileSentence = (profile: string | undefined) => profile && profile !== DEFAULT_PROFILE
  ? ` Model profile: ${profile} (profiles.${profile} in orche.config.json, selected with --profile): orche_task workers run on its orchestrator, worker and advisor models.`
  : "";
/** Stable per effective mode and config: never include session state or a worker roster here. */
export function delegationRules(mode: MainMode, options: DelegationOptions = {}): string {
  // Keep direct close to plain Pi (docs/direct-mode.md): external paths, a targeted contract check and an optional split rule.
  if (mode === "direct") {
    const base = `orche mode: direct. You may edit user-requested paths outside the cwd, including absolute and ../ paths; workers' workspace confinement does not apply to you, and OS permissions and other policies still apply. ${DIRECT_CONTRACT}`;
    // orche_spawn (single.spawn, on by default): one condensed split rule instead of single's orchestrator rules (docs/direct-mode.md).
    return options.spawn ?? true ? `${base} ${DIRECT_SPAWN_RULE}` : base;
  }
  // ultra and mdsd always orchestrate (their stages and search rounds are orche_spawn calls); single follows single.spawn.
  const spawn = mode === "ultra" || mode === "mdsd" || (options.spawn ?? true);
  return [
    `${MODE_HEAD[mode]}${profileSentence(options.profile)} You cannot edit files in this session: edit, write and ast_rewrite are disabled; explicit shell mutations and unverified shell syntax are blocked. You keep the conversation and the requirements, with limited inspection to state the task precisely, and you report results; acceptance belongs to the worker and rests on the checks it ran and reports, not on a review of yours. Do not explore or implement the codebase yourself; delegate with orche_task (the one exception: read-only answers while a background job runs, below).`,
    "orche_task (single): one persistent worker; available roles: explore | answer | implement | verify | game-asset | video. For this workflow choose implement for changes, answer for read-only questions. The worker owns the whole task end to end: investigate, settle ambiguous readings from the user's request and the instructions it names, implement completely, add or update tests, run relevant project checks and iterate until they pass, check the result against every requirement and correct what falls short, then report.",
    WORK_TYPE_RULE,
    "Git: workers never commit or push on their own, and this session cannot run commits itself. Only when the user explicitly asked in this conversation to commit or push, pass `git` ({commit:true} or {push:true, remote?, branch?}) to an implement, game-asset or video orche_task; explore, answer and verify reject it. The grant covers that assignment only, so scope the commit to the task's files where possible (pass `files` and name the paths in `request`) and check the commits listed in the result before reporting.",
    `Single workflow: refine the requirements with the user: goal, constraints and acceptance criteria. Inspect only what is needed to state the task precisely. Ask the user only about decisions you cannot reasonably make. ${MAIN_CONTRACT} Hand the whole task to ONE orche_task in ONE end-to-end assignment, even when it is large or risky: role implement for changes, answer for read-only questions. Do not split the task into explore/implement/verify phases, and never send an explore before an implement for the same request. Never stop to ask the user to switch modes in order to proceed, and never end a turn without attempting the requested change because of its size or risk. This workflow is the same with and without a UI.`,
    ROLE_BOUNDARY_RULE,
    ...(spawn ? [mode === "ultra" ? ULTRA_RULE : mode === "mdsd" ? MDSD_RULE : ORCHESTRATOR_RULE] : []),
    `Single hand-off: main analyses the user's intent, purpose and requirements. A NEW worker (\`worker\` omitted) starts without any context: write its \`request\` as: Intent/Purpose; numbered requirements checklist R1..Rn as lines \`R1: …\`, each testable with acceptance criteria; Constraints and non-goals; Assumptions (explicit when there is no UI); and a final Original request section containing the user's ORIGINAL request text verbatim. Put relevant background and file/evidence references in \`context\`. A follow-up for a LIVE worker that already holds the task is a concise follow-up instead (Reuse, below). One end-to-end assignment per round: implement for changes, answer for read-only questions. The worker analyses requirements, creates a Task DAG with task_plan and executes nodes sequentially without main intervention while it runs. ${modelSentence(options)} and compact above 50% context, preserving requirements, original request and the assignment's plan. Specialists keep their routes and do not receive task_plan or 50% compaction.`,
    ASYNC_RULE,
    BUSY_RULE,
    "Reuse: user follow-ups go to the SAME worker (pass its id in `worker`). Workers stay live for this whole session (no idle expiry), and a live worker keeps its earlier assignments in its context: the user's earlier requests, requirements, constraints, decisions and evidence. So send a concise follow-up, not the full hand-off again: only the new or revised requirements as `R…: …` lines (new ids continue the numbering, a reused id revises that requirement); only the constraints, assumptions, decisions or authorization boundaries that changed; references to new evidence; Intent/Purpose in one line only when it changed; and a final Original request section with the user's NEW message verbatim. Do not restate earlier background, requirements or evidence the worker already has, and omit `context` unless there is new evidence. A different, unrelated task sent to a reused worker states its own intent and the constraints that apply. Grants (`git`, `writeRoots`, `files`, `gui`) are per assignment: pass them again whenever they are needed. A requirement the worker itself reported unmet or partial, or a blocked report, is remaining work, not a verdict of yours: continue remaining work with the SAME worker by passing its reported items and evidence unchanged, without a diagnosis of your own. For a user-only contract blocker, relay the worker's question, example and options instead of reviewing or deciding it yourself. Wait for the user's answer, then resume the SAME worker with that answer and the affected R-lines revised to capture it. If questions are disallowed or nobody can reply, report the blocker without asking or retrying. This clarification takes priority over the following reassignment rule. When a requirement remains unmet or partial in 2 consecutive REPORTED results of that worker, hand ONLY the unmet items to a NEW worker (omit worker) in the full hand-off format, with their requirements, relevant file references and the previous worker's evidence; do not resend the whole task. A timeout is not an unmet result and never counts towards that rule: continue a timed-out assignment with the SAME worker and task (pass both) and only the remaining work, as its result's Resume line says; the worker keeps its context while it is live, and the task ledger keeps its last recorded Task DAG checkpoint for whichever worker continues. When a result names a task ledger (`Task ledger T…`), pass that id in `task` for every follow-up of the same task, including the new worker that takes over unmet items; omit `task` for a different user task, even when you reuse the worker. Never claim a reuse that did not happen: unknown ids are errors, and a worker that is gone (/orche stop, a reload or session switch, a capability or mode change) is continued by a NEW worker briefed from its transcript, which recovers what a concise follow-up leaves out; the result names the new id, use it from then on.",
    mode === "ultra" ? ULTRA_SUPERVISION : mode === "mdsd" ? MDSD_SUPERVISION : spawn ? ORCHESTRATOR_SUPERVISION : SUPERVISION,
    REFERENCE_RULE,
  ].join("\n");
}

/** A concrete allowed alternative for a blocked shell command, derived from the verdict's hint. */
function hintSuggestion(hint: BashHint): string {
  switch (hint.kind) {
    case "expansion":
      return "quote literal patterns or use the find/grep/ls tools (e.g. find with pattern '**/*.ts')";
    case "leading-option": {
      const run = hint.tool === "git" ? "git <subcommand>" : `${hint.tool} run <script>`;
      return `use \`cd <dir> && ${run}\`${hint.option ? ` instead of the leading ${hint.option} option` : ""}`;
    }
    case "git-subcommand":
      return `allowed read-only git: ${READ_ONLY_GIT_SUBCOMMANDS.slice(0, 4).join(", ")}, …`;
  }
}

/**
 * Why a tool call must not run in `mode`, or undefined if it may. Delegation guards are against habitual direct edits,
 * not a sandbox: see bash-policy.ts for what the shell allowlist can and cannot know.
 */
export function guardToolCall(mode: MainMode, toolName: string, input: Record<string, unknown>): string | undefined {
  const prefix = `Blocked by orche mode "${mode}":`;
  if (mode === "direct") {
    if (DELEGATION_TOOLS.includes(toolName)) return `${prefix} ${toolName} is disabled; make the change directly with your own tools.`;
    return undefined;
  }
  if (DIRECT_ONLY_TOOLS.includes(toolName)) return `${prefix} ${toolName} belongs to direct mode; in this mode orche_task workers do the work (and split it) and the context is compacted for you.`;
  const delegate = "Do not retry it directly: delegate the change with the orche_task tool (a self-contained request for a new worker: goal, decisions so far, relevant files and findings, constraints, acceptance criteria; for a live worker that already holds the task, only what is new).";
  const shellAdvice = "Use read with offset/limit, grep, simple static Bash inspection commands, or delegate with orche_task. Supported tests and linters are trusted project checks that may create generated files and execute project configuration, not guaranteed read-only.";
  if (EDIT_TOOLS.includes(toolName)) return `${prefix} ${toolName} is disabled in this session. ${delegate}`;
  if (SHELL_TOOLS.includes(toolName)) {
    if (toolName === "powershell") return `${prefix} PowerShell is unsupported; this command could not be verified without a dedicated PowerShell parser. ${shellAdvice}`;
    if (typeof input.command !== "string" || !input.command.trim()) return `${prefix} invalid command; command must be a non-blank string and could not be verified. ${shellAdvice}`;
    const verdict = classifyBash(input.command);
    if (!verdict.allowed) {
      const suggestion = verdict.hint ? ` Suggestion: ${hintSuggestion(verdict.hint)}.` : "";
      if (verdict.category === "mutation") return `${prefix} this shell command explicitly requests mutation (${verdict.reason}). ${delegate} ${shellAdvice}${suggestion}`;
      return `${prefix} this shell command could not be verified (${verdict.reason}); unsupported does not mean mutating. ${shellAdvice}${suggestion}`;
    }
  }
  return undefined;
}

/** What main may still read while a background job runs (the read-only window; see {@link guardBusyToolCall}). */
export const BUSY_READ_TOOLS: readonly string[] = ["read", "grep", "find", "ls", "ast_search"];
/**
 * Why a tool call must not run while background job `job` (or the approved task waiting for it) is in the workspace, or undefined
 * if it may: the read-only window of a delegating mode (index.ts applies it only there; direct mode keeps its own meaning). Allowed:
 * {@link BUSY_READ_TOOLS}, the orche tools that wait for, inspect, refine or (through the user's dialog) queue work, and tools that
 * declare themselves read-only (`annotations.readOnlyHint`, not destructive) and reach no other tools (`reachesTools`: codemode,
 * tool_search). Everything else is blocked: shell (bash, powershell) and the project checks it runs, diagnostics, edits, browser
 * actions, messages to other sessions, image generation, tools without hints. The hints are the tool author's, not verified.
 */
export function guardBusyToolCall(toolName: string, job: string, tool?: Pick<ToolInfo, "annotations" | "reachesTools">): string | undefined {
  if (BUSY_READ_TOOLS.includes(toolName) || DELEGATION_TOOLS.includes(toolName)) return undefined;
  if (tool?.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true && !tool.reachesTools) return undefined;
  return `Blocked while orche ${job} runs (read-only window): a worker is changing the same workspace, so main answers by reading only: ${BUSY_READ_TOOLS.join(", ")} and tools declared read-only. ${toolName} stays off until ${job} has ended: shell commands, project checks, edits, browser actions, messages to other sessions and other tools with effects could change the worker's files or race it. What you read may be its unfinished state. Work that needs a worker goes to orche_task, which asks the user to approve queueing it after ${job}.`;
}

export interface MainModeLookup {
  mode?: MainMode;
  /** The config file that was read. */
  path?: string;
  /** The file exists but is invalid: the default mode applies. */
  error?: string;
  /** The file names a removed mode (`auto`/`multi`: read as `single`; `strong`: read as single with the profile `strong`). */
  legacyMode?: (typeof LEGACY_MAIN_MODES)[number] | typeof LEGACY_STRONG_MODE;
}
/** `mainMode` from the same selected config file as the routes: trusted project file, else user file, else none. */
export async function discoverMainMode(options: { cwd: string; agentDir: string; projectTrusted: boolean }): Promise<MainModeLookup> {
  const candidates = [...(options.projectTrusted ? [join(options.cwd, ".pi", CONFIG_FILE)] : []), join(options.agentDir, CONFIG_FILE)];
  for (const path of candidates) {
    try {
      await access(path);
    } catch {
      continue;
    }
    try {
      const { mainMode } = await loadRouteConfig(path);
      return { ...(mainMode ? { mode: mainMode } : {}), path };
    } catch (error) {
      return { path, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return {};
}

export type ModeSource = "session" | "config" | "default";
interface SessionEntryLike { type: string; customType?: string; data?: unknown }
type ModeHost = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "getAllTools" | "appendEntry">;

/**
 * The main session's delegation mode and model profile, and the tool set that goes with the mode. The effective mode is, in order:
 * a one-shot `/orche <mode> <prompt>` override (for the run of that request only; with task ledgers its tasks keep the mode, see workers.ts RequestMode),
 * the mode chosen with `/orche mode` (persisted in the session), `mainMode` from the
 * orche config, `direct`. Only tools this class removed are ever restored (and the removed set is recorded in the session, because
 * Pi carries the reduced active set over a reload), so an explicit `--tools` selection is respected.
 *
 * The profile goes with the mode: a one-shot request's `--profile` (default `default`) for its run, else the profile chosen with
 * `/orche mode <mode> [--profile <name>]` (default `default`, persisted in the same entry), else the config's (only a legacy
 * `mainMode: "strong"` sets one), else `default`. The former `strong` mode, in an entry or the config, is single with the profile
 * `strong` when the config defines it, else `default`.
 */
export class MainModeState {
  private configured: MainMode | undefined;
  private configuredProfile: string | undefined;
  private configPath: string | undefined;
  private known: ReadonlySet<string> = new Set([DEFAULT_PROFILE]);
  private chosen: MainMode | undefined;
  private chosenProfile: string = DEFAULT_PROFILE;
  private override: MainMode | undefined;
  private overrideProfile: string = DEFAULT_PROFILE;
  private readonly removed = new Set<string>();
  private recorded = "";
  private toolSet: ToolSetOptions = {};

  /** `beforeApply` runs at the start of every {@link apply} with the effective mode (index.ts swaps main's read/edit there). */
  constructor(private readonly host: ModeHost, private readonly beforeApply?: (mode: MainMode) => void) {}

  /** The mode the guard enforces right now. */
  get effective(): MainMode {
    return this.override ?? this.session;
  }
  /** The mode of the session, ignoring a one-turn override. */
  get session(): MainMode {
    return this.chosen ?? this.configured ?? DEFAULT_MAIN_MODE;
  }
  /** The model profile orche_task workers run on right now (a one-shot request's, else the session's). */
  get effectiveProfile(): string {
    return this.override ? this.overrideProfile : this.sessionProfile;
  }
  /** The model profile of the session, ignoring a one-turn override. */
  get sessionProfile(): string {
    return this.chosen ? this.chosenProfile : this.configured ? this.configuredProfile ?? DEFAULT_PROFILE : DEFAULT_PROFILE;
  }
  get source(): { source: ModeSource; path?: string } {
    if (this.chosen) return { source: "session" };
    if (this.configured) return { source: "config", ...(this.configPath ? { path: this.configPath } : {}) };
    return { source: "default" };
  }
  get overriding(): boolean {
    return this.override !== undefined;
  }

  /**
   * The config's mode, its profile (a legacy `mainMode: "strong"`), and the profiles it defines (`default` always): a restored
   * legacy `strong` choice takes the profile `strong` only when it is one of them.
   */
  setConfig(mode: MainMode | undefined, path?: string, options: { profile?: string; profiles?: readonly string[] } & ToolSetOptions = {}): void {
    this.configured = mode;
    this.configPath = path;
    this.configuredProfile = options.profile;
    this.known = new Set([DEFAULT_PROFILE, ...options.profiles ?? []]);
    this.toolSet = { directTools: options.directTools ?? "lean", spawn: options.spawn ?? true, modelContext: options.modelContext ?? true };
  }
  /** The profile a legacy `strong` mode maps to: `strong` when the config defines it, else `default`. */
  legacyStrongProfile(): string {
    return this.known.has(LEGACY_STRONG_PROFILE) ? LEGACY_STRONG_PROFILE : DEFAULT_PROFILE;
  }
  /** Adopt the last `/orche mode` choice recorded in the session branch. */
  restore(entries: readonly SessionEntryLike[]): void {
    this.chosen = undefined;
    this.chosenProfile = DEFAULT_PROFILE;
    this.override = undefined;
    this.overrideProfile = DEFAULT_PROFILE;
    this.removed.clear();
    this.recorded = "";
    for (const entry of entries) {
      if (entry.type !== "custom") continue;
      if (entry.customType === TOOLS_ENTRY_TYPE) {
        const removed = entry.data && typeof entry.data === "object" && "removed" in entry.data && Array.isArray(entry.data.removed) ? entry.data.removed : [];
        this.removed.clear();
        for (const name of removed) if (typeof name === "string") this.removed.add(name);
        this.recorded = JSON.stringify([...this.removed].sort());
        continue;
      }
      if (entry.customType !== MODE_ENTRY_TYPE) continue;
      const data = entry.data && typeof entry.data === "object" ? entry.data as { mode?: unknown; profile?: unknown } : {};
      // Entries come from the session file: a profile that is no valid name is `default`. A saved profile the config no longer
      // defines is kept: orche_task then refuses it with the defined names instead of silently running on another model.
      const profile = typeof data.profile === "string" && data.profile ? data.profile : DEFAULT_PROFILE;
      if (isMainMode(data.mode)) { this.chosen = data.mode; this.chosenProfile = profile; }
      else if (data.mode === LEGACY_STRONG_MODE) { this.chosen = "single"; this.chosenProfile = this.legacyStrongProfile(); }
      else if (isLegacyMainMode(data.mode)) { this.chosen = "single"; this.chosenProfile = DEFAULT_PROFILE; }
    }
  }
  /** `/orche mode <mode> [--profile <name>]`: the session's mode and profile (`default` when none is given), saved in the session. */
  choose(mode: MainMode, profile: string = DEFAULT_PROFILE): void {
    this.chosen = mode;
    this.chosenProfile = profile;
    this.host.appendEntry(MODE_ENTRY_TYPE, { mode, profile });
    this.apply();
  }
  /** A one-shot request's mode and profile for its run (`default` when it gives none); no argument ends it. */
  setOverride(mode?: MainMode, profile: string = DEFAULT_PROFILE): void {
    this.override = mode;
    this.overrideProfile = profile;
    this.apply();
  }
  /** Make the active tool set match the effective mode. */
  apply(): void {
    this.beforeApply?.(this.effective);
    const blocked = new Set(blockedTools(this.effective, this.toolSet));
    const registered = new Set(this.host.getAllTools().map(tool => tool.name));
    const active = this.host.getActiveTools();
    const next = active.filter(name => !blocked.has(name));
    for (const name of active) if (blocked.has(name)) this.removed.add(name);
    for (const name of [...this.removed]) {
      if (blocked.has(name) || !registered.has(name)) continue;
      this.removed.delete(name);
      if (!next.includes(name)) next.push(name);
    }
    if (next.length !== active.length || next.some((name, index) => name !== active[index])) this.host.setActiveTools(next);
    const record = JSON.stringify([...this.removed].sort());
    if (record !== this.recorded) {
      this.recorded = record;
      this.host.appendEntry(TOOLS_ENTRY_TYPE, { removed: [...this.removed].sort() });
    }
  }
}
