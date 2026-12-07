/**
 * One sub-worker of an orche_spawn call: a fresh one-shot session (src/specialists/session.ts) that sees only its own request, works
 * with the worker tool set, may write only its own files, cannot spawn, and ends with one report_result. Standard roles inherit the
 * orchestrator's model and thinking unless the config sets `models.worker` (a model profile: `profiles.<name>.worker`; under `"thinkingPolicy": "phase"` implement/answer run one
 * supported level below the orchestrator's assignment level and verify at it: docs/thinking-policy.md); game-asset and video use their
 * specialist routes (and generate_image when images are set up). An MDSD replication cell (mdsd.replication) runs on its own model
 * route (`worker.route`); an MDSD explorer with mdsd.explorerScratch may also write its private scratch directory (`worker.scratch`).
 */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { formatSchemaErrors } from "../orchestration/schema-errors.js";
import type { ModelRuntime, RetrySettings, Skill, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ModelRoute, SubWorkerModelSource, SubWorkerThinkingSource } from "../orchestration/routing.js";
import type { TaskItem } from "../orchestration/backlog.js";
import { relative, resolve, sep } from "node:path";
import { checkWriteRealPath, WRITE_TOOLS } from "../orchestration/ownership.js";
import { checkBashWrites } from "../orchestration/bash-writes.js";
import { orchestrationResultSchemas, reportData, reportDataHint } from "../orchestration/result-schemas.js";
import { WORKER_TOOL_NAMES } from "../tools/index.js";
import { mergeCapabilities, type WorkerCapabilityProvider } from "../extension/capabilities.js";
import { runSpecialistSession, SpecialistError, type SpecialistDeadline, type SpecialistReport, type SpecialistStats } from "../specialists/session.js";
import { guardBashReview, runtimeAccess, type BashReviewSettings } from "../extension/bash-review.js";
import { resolveCompaction, type WorkerCompactionSettings } from "../pi/compaction-policy.js";
import type { SummaryBudgetProfile } from "../pi/summary-budget.js";
import { composeEssentials, renderReference, renderWorkLog } from "../pi/compaction-state.js";
import { evidenceLedgerOf } from "../pi/tool-evidence.js";
import type { TaskCompaction } from "../pi/session-factory.js";
import { DEPTH_LIMIT_MESSAGE, SPAWN_TOOL, subWorkerDeadline, type PlannedWorker, type RunSubWorker, type SubWorkerOutcome, type SubWorkerRole } from "./spawn.js";

export const SUB_WORKER_INSTRUCTIONS = "You are a sub-worker of an orchestrator in a coding agent. Work only on your one assignment; you cannot see the orchestrator's conversation and you cannot spawn workers. Use the available tools to establish evidence. Never edit outside your owned files. Never commit or push. Reply in the language of the request. Complete the assignment with report_result, called alone.";

export interface SubWorkerEnvironment {
  orchestrator: string;
  cwd: string;
  runtime: ModelRuntime;
  /** Project/user claudeNative routing setting, inherited by every sub-worker. */
  claudeNative?: boolean;
  /** `workerExtensions` of the config (absolute paths), loaded into every sub-worker's session (specialists included). Absent: none. */
  extensionPaths?: readonly string[];
  /** The Bash safety review of every sub-worker (the orchestrator assignment's `bashReview`; src/extension/bash-review.ts), on `runtime`. Absent: none. */
  bashReview?: BashReviewSettings;
  /** The route standard roles run on: `models.worker` when configured, else the orchestrator's current route. */
  route: ModelRoute;
  /** Where `route` comes from (recorded per sub-worker): `models.worker`'s model, main's model named by it, or the orchestrator's. */
  routeSource: Exclude<SubWorkerModelSource, "route">;
  /** Where `route.thinking` comes from: `models.worker`'s level, main's current thinking named by it, or the orchestrator's. */
  thinkingSource: Exclude<SubWorkerThinkingSource, "route">;
  /**
   * The route of `verify` sub-workers when it differs from `route` (the phase thinking policy: standard roles at the step level,
   * an independent verification at the orchestrator's baseline), with where its thinking comes from.
   */
  verifyRoute?: ModelRoute;
  verifyThinkingSource?: Exclude<SubWorkerThinkingSource, "route">;
  /** The output-limit recovery ladder of standard sub-workers (the thinking policy's; src/pi/length-recovery.ts). */
  lengthLadder?: "redecompose" | "step-down";
  inheritedContextWindow?: number;
  /** The route of a specialist role (its own configured route, as orche_task resolves it). */
  specialistRoute(role: "game-asset" | "video"): ModelRoute;
  /** generate_image for specialists when images are configured. */
  imageTool?(): ToolDefinition | undefined;
  /** The assignment prompt of one sub-worker (src/extension/workers.ts builds it like an orche_task prompt). */
  prompt(worker: PlannedWorker, imagesAvailable: boolean): string;
  /** Fixed time cap of a sub-worker; only without `deadline`. */
  timeoutMs: number;
  /**
   * The activity-aware deadline of every sub-worker: the orchestrator assignment's resolved limits (base `assignmentMs`, the
   * extension schedule, activity window, observation period), counted from each sub-worker's own start and judged by its own
   * session only. The orchestrator's assignment still bounds it: when that stops, the sub-worker is cancelled.
   */
  deadline?: Pick<SpecialistDeadline, "limits" | "toolTimeoutsMs">;
  /** Completion wait of the orchestrator's Pi process (`--orche-completion-wait unbounded`): no wall-clock or inactivity stop of a sub-worker. */
  unbounded?: boolean;
  /** An optional fixed turn cap (absent: none, as orche_spawn runs them: the request count is never a stop). */
  maxTurns?: number;
  /**
   * Requests at which a sub-worker gets its one progress checkpoint notice (`limits.assignmentRequests`; absent or 0: none). A
   * budgeted worker (MDSD) uses its allocation's `requests` instead. A checkpoint never stops the session.
   */
  requestCheckpoint?: number;
  sessionFile?(id: string): string | undefined;
  /** Every event of a sub-worker's session (its orchestrator's liveness tracks it), and the end of that session. Throws are ignored. */
  onSessionEvent?(id: string, event: { type: string; [key: string]: unknown }): void;
  onSessionEnd?(id: string): void;
  /** Main's discovered skills (metadata) every sub-worker lists, as an orche_task worker does (src/pi/worker-skills.ts). */
  skills?: readonly Skill[];
  /** The host's effective Pi `retry` settings every sub-worker session uses (SessionOptions.retry); absent: Pi's defaults. */
  retry?: RetrySettings;
  /**
   * The web-fetch capability of one sub-worker (pi-browser's own browser_fetch in its session), asked with its own id and role,
   * as an orche_task worker gets it; `unavailable` is told to the sub-worker. Absent: none.
   */
  webFetch?(worker: PlannedWorker): { provider?: WorkerCapabilityProvider; unavailable?: string };
  /**
   * The GUI desktop of one sub-worker that asked for it (`gui: true`, direct mode's own orche_spawn — docs/direct-mode.md "GUI sub-workers"),
   * asked with its own id and role like orche_task's `gui` (pi-gui scopes by role). Unlike the other capabilities it is not optional for that
   * worker: no provider or a refusal fails the sub-worker before it starts. Absent: `gui: true` fails the same way.
   */
  gui?(worker: PlannedWorker): WorkerCapabilityProvider | { error: string };
  /**
   * `workerCompaction` of the orchestrator's assignment: with `subWorkers` on, a standard sub-worker (not game-asset/video) compacts
   * by its policy (role `sub-worker`) and gets back its own assignment verbatim (and, with extended essentials, its own work log and
   * the checked reference to its own transcript); never another worker's state. Absent or off: compaction stays off, as before.
   */
  compaction?: WorkerCompactionSettings;
  /** The orchestrator assignment's one-shot `--summary-budget` (absent: standard) for standard sub-workers' compactions. */
  summaryBudget?: SummaryBudgetProfile;
  /** The codegraph capability of one sub-worker (pi-codegraph's MCP tools in its session), asked like `webFetch`. Absent: none. */
  codeGraph?(worker: PlannedWorker): { provider?: WorkerCapabilityProvider; unavailable?: string };
  /** Read-only local evidence cache for trusted workers. */
  skillCache?(worker: PlannedWorker): { provider?: WorkerCapabilityProvider; unavailable?: string };
}

const reportSchema = Type.Object({ kind: Type.String(), summary: Type.String({ minLength: 1 }), data: Type.Optional(Type.Unknown()) });
interface Report { kind: string; summary: string; data?: unknown }

/** report_result of a sub-worker: the kind must be its role and `data` must satisfy that role's result contract. */
function reportFor(role: SubWorkerRole, extra?: (data: unknown) => string | undefined): SpecialistReport<typeof reportSchema> {
  return {
    name: "report_result",
    label: "Report result",
    description: "Complete the current assignment with your result. Call alone, not alongside other tools.",
    parameters: reportSchema,
    // `data` sent as a JSON string of the object is parsed before the contract check, as for orche_task workers (agent-manager).
    normalize: value => value.data === undefined ? value : { ...value, data: reportData(value.data) },
    check: value => {
      if (value.kind !== role) return `Expected report kind "${role}"; received "${value.kind}".`;
      const contract = orchestrationResultSchemas[role];
      // An extra contract (an MDSD search worker's output fields) applies after the role's own, also to absent data.
      if (contract && !((value.data === undefined || value.data === null) && contract.optional) && !Value.Check(contract.schema, value.data))
        return `Invalid data: ${formatSchemaErrors(contract.schema, value.data, 6)}${reportDataHint(value.data, contract.schema)}. Expected data: ${JSON.stringify(contract.schema)}.`;
      return extra?.(value.data);
    },
  };
}

function statusOf(role: SubWorkerRole, data: unknown): string {
  const record = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  if (role === "verify") return record.passed === true ? "passed" : "not passed";
  return record.status === "blocked" ? "blocked" : "done";
}

/**
 * The guard of one sub-worker: no spawning; writes only inside its own files and never into a sibling's (symlinks resolved), plus its
 * private scratch directory when it has one (an MDSD explorer with mdsd.explorerScratch: the `scratch` write root every orche worker
 * has, checked by real path like any other root). An
 * ultra candidate works in its own workspace copy: its siblings' copies are elsewhere, so only its own files count, the protected
 * verification basis is refused, and literal shell writes outside its copy are blocked.
 */
export function subWorkerGuard(worker: PlannedWorker, siblings: readonly PlannedWorker[], cwd: string) {
  const root = worker.workspace ?? cwd;
  const tasks: TaskItem[] = (worker.workspace ? [worker] : siblings).map(sibling => ({ id: sibling.id, owner: sibling.id, description: sibling.name, files: sibling.files ?? [], status: "running" }));
  const protectedPaths = worker.protectedPaths ?? [];
  const outsidePaths = worker.outsidePaths ?? [];
  const under = (path: string, owned: string) => path === owned || path.startsWith(`${owned.replace(/\/$/, "")}/`);
  return async (toolName: string, input: Record<string, unknown>): Promise<string | undefined> => {
    if (toolName === SPAWN_TOOL) return DEPTH_LIMIT_MESSAGE;
    if (worker.workspace && toolName === "bash" && typeof input.command === "string") {
      const verdict = checkBashWrites(input.command, { cwd: root, roots: [], readOnly: false });
      if (!verdict.allowed) return `${verdict.reason} (a candidate writes only inside its workspace copy ${root})`;
    }
    if (!WRITE_TOOLS.has(toolName)) return undefined;
    if ((protectedPaths.length || outsidePaths.length) && typeof input.path === "string") {
      const path = relative(root, resolve(root, input.path)).split(sep).join("/");
      if (protectedPaths.some(owned => under(path, owned))) return `Blocked: ${path} is part of the protected verification basis of this ultra task; implement against it, never change it (report a basis problem in your result instead).`;
      if (outsidePaths.some(owned => under(path, owned))) return `Blocked: ${path} is inside a submodule, which ultra candidate copies do not contain; a candidate cannot change submodules (report what it would need there instead).`;
    }
    return (await checkWriteRealPath({ toolName, input, cwd: root, agentId: worker.id, assignmentKind: worker.role, tasks, ...(worker.scratch ? { extraRoots: [{ path: worker.scratch, kind: "scratch" as const }] } : {}) }))?.reason;
  };
}

/** The compaction of one standard sub-worker: its own verbatim assignment (plus work log and transcript reference when extended). */
export function subWorkerCompaction(settings: WorkerCompactionSettings, prompt: string, counters: { compactions: number; cancelled: number; failed: number }, onEvent?: (event: Record<string, unknown>) => void): TaskCompaction {
  const extended = settings.essentials === "extended";
  return {
    essentials: ({ session, reference }) => composeEssentials([
      { name: "request", text: `Your sub-worker assignment, verbatim (the only instructions you have; nothing from other workers):\n${prompt}`, required: true },
      ...(extended ? [
        { name: "work-log", text: renderWorkLog(evidenceLedgerOf(session)) },
        { name: "reference", text: renderReference(reference), required: true },
      ] : []),
    ]),
    onCompact: stats => { counters.compactions++; onEvent?.({ type: "compaction", ...stats }); },
    onEvent: event => { if (event.type === "compaction_failed") counters.failed++; else counters.cancelled++; onEvent?.({ ...event }); },
    policy: model => resolveCompaction(settings, { contextWindow: model.contextWindow, model: `${model.provider}/${model.id}`, role: "sub-worker" }),
    retrieval: extended,
  };
}

export function createSubWorkerRunner(env: SubWorkerEnvironment): RunSubWorker {
  return async (worker, siblings, signal, onTool, onModel, onDeadline) => {
    const specialist = worker.role === "game-asset" || worker.role === "video";
    const verifyRoute = worker.role === "verify" && env.verifyRoute ? env.verifyRoute : undefined;
    // An MDSD replication cell runs on its own model (its own thinking, else the orchestrator's); everyone else as before.
    const cellRoute = !specialist && worker.route ? { role: env.route.role, model: worker.route.model, ...(worker.route.thinking ?? env.route.thinking ? { thinking: (worker.route.thinking ?? env.route.thinking)! } : {}), ...(worker.route.extendedContext !== undefined ? { extendedContext: worker.route.extendedContext } : {}) } : undefined;
    const route = specialist ? env.specialistRoute(worker.role as "game-asset" | "video") : cellRoute ?? verifyRoute ?? env.route;
    const image = specialist ? env.imageTool?.() : undefined;
    const guard = subWorkerGuard(worker, siblings, env.cwd);
    const gui = worker.gui ? env.gui?.(worker) ?? { error: "gui: true needs the pi-gui package (no extension provides the GUI capability in this session)." } : undefined;
    const webFetch = env.webFetch?.(worker) ?? {};
    const codeGraph = env.codeGraph?.(worker) ?? {};
    const skillCache = env.skillCache?.(worker) ?? {};
    const capabilities = mergeCapabilities([gui && !("error" in gui) ? gui : undefined, webFetch.provider, codeGraph.provider, skillCache.provider]);
    const cwd = worker.workspace ?? env.cwd;
    const sessionFile = env.sessionFile?.(worker.id);
    const ownThinking = specialist || (!!cellRoute && worker.route?.thinking !== undefined);
    const prompt = env.prompt(worker, !!image);
    const counters = { compactions: 0, cancelled: 0, failed: 0 };
    const compaction = !specialist && env.compaction?.subWorkers ? subWorkerCompaction(env.compaction, prompt, counters) : undefined;
    const compactionFields = () => compaction ? { compactions: counters.compactions, ...(counters.cancelled || counters.failed ? { compactionEvents: { cancelled: counters.cancelled, failed: counters.failed } } : {}) } : {};
    const base = { id: worker.id, name: worker.name, role: worker.role, reason: worker.reason, ...(worker.files ? { files: [...worker.files] } : {}), ...(worker.workspace ? { workspace: worker.workspace } : {}), changes: [] as string[], modelSource: specialist || cellRoute ? "route" as const : env.routeSource, thinkingSource: ownThinking ? "route" as const : verifyRoute ? env.verifyThinkingSource ?? env.thinkingSource : env.thinkingSource };
    if (gui && "error" in gui) {
      return { ...base, status: "failed", summary: "", error: gui.error.startsWith("gui") ? gui.error : `gui: ${gui.error}`, model: route.model, ...(route.thinking ? { thinking: route.thinking } : {}), notStarted: true as const, requests: 0, models: {}, startedAt: Date.now(), durationMs: 0, costUSD: 0 } satisfies SubWorkerOutcome;
    }
    let started = false;
    const fromStats = (stats: SpecialistStats) => ({ model: stats.model, ...(stats.thinking ? { thinking: stats.thinking } : {}), ...(started ? {} : { notStarted: true as const }), requests: stats.requests, models: { ...stats.models }, startedAt: stats.startedAt, durationMs: stats.durationMs, costUSD: stats.usage.cost, ...(stats.requests ? { usage: { input: stats.usage.input, output: stats.usage.output, cacheRead: stats.usage.cacheRead, cacheWrite: stats.usage.cacheWrite } } : {}), ...(stats.budget ? { budget: { ...stats.budget } } : {}), ...(stats.sessionFile ? { sessionFile: stats.sessionFile } : {}), ...(stats.deadline ? { deadline: subWorkerDeadline(stats.deadline) } : {}) });
    try {
      const { value, stats } = await runSpecialistSession({
        actor: worker.id, route, runtime: env.runtime, claudeNative: env.claudeNative, cwd, prompt,
        instructions: [SUB_WORKER_INSTRUCTIONS, ...capabilities.instructions, ...(webFetch.unavailable ? [webFetch.unavailable] : []), ...(codeGraph.unavailable ? [codeGraph.unavailable] : [])].join("\n"),
        tools: [...WORKER_TOOL_NAMES, ...(image ? [image.name] : []), ...capabilities.tools], ...(image ? { customTools: [image] } : {}), report: reportFor(worker.role, worker.check),
        ...(capabilities.extensionFactories.length ? { extensionFactories: capabilities.extensionFactories } : {}),
        ...(env.extensionPaths?.length ? { extensionPaths: env.extensionPaths } : {}),
        // The Bash safety review runs after the sub-worker's own guard allowed the call (it can only refuse more), with its own request and cwd.
        toolGuard: async (name, input) => await guard(name, input) ?? await guardBashReview(name, input, { settings: env.bashReview, access: () => runtimeAccess(env.runtime), cwd, task: worker.request, signal }),
        writeFileGuard: (file, abort) => abort?.aborted ? "cancelled" : guard("ast_rewrite", { path: file }),
        maxTurns: env.maxTurns, requestCheckpoint: worker.budget?.requests ?? env.requestCheckpoint, timeoutMs: env.timeoutMs, signal, nudges: 1, onTool, ...(worker.budget ? { budget: worker.budget } : {}), ...(env.unbounded ? { unbounded: true } : {}),
        ...(env.deadline ? { deadline: { ...env.deadline, toolTimeoutsMs: { ...env.deadline.toolTimeoutsMs, ...capabilities.toolTimeoutsMs }, onExtended: extension => onDeadline?.({ type: "extended", extension }), onObservation: observation => onDeadline?.({ type: "observation", observation }) } } : {}),
        onSession: use => { started = true; onModel?.(use); },
        ...(env.onSessionEvent ? { onEvent: (event: { type: string; [key: string]: unknown }) => env.onSessionEvent!(worker.id, event) } : {}),
        ...(sessionFile ? { sessionFile } : {}), ...(!specialist && !cellRoute && env.inheritedContextWindow ? { inheritedContextWindow: env.inheritedContextWindow } : {}),
        ...(env.skills?.length ? { skills: env.skills } : {}),
        ...(env.retry ? { retry: env.retry } : {}),
        ...(!specialist && env.lengthLadder ? { lengthRecovery: { ladder: env.lengthLadder } } : {}),
        ...(compaction ? { taskCompaction: compaction } : {}),
        ...(compaction && env.summaryBudget ? { summaryBudget: env.summaryBudget } : {}),
      });
      const report = value as Report;
      return { ...base, status: statusOf(worker.role, report.data), summary: report.summary, ...(report.data !== undefined ? { data: report.data } : {}), ...fromStats(stats), ...compactionFields() } satisfies SubWorkerOutcome;
    } catch (error) {
      const stats = error instanceof SpecialistError ? error.stats : undefined;
      const cancelled = error instanceof SpecialistError ? error.cancelled : signal.aborted;
      return {
        ...base, status: cancelled ? "cancelled" : "failed", summary: "", error: error instanceof Error ? error.message : String(error),
        ...(stats ? fromStats(stats) : { model: route.model, ...(route.thinking ? { thinking: route.thinking } : {}), ...(started ? {} : { notStarted: true as const }), requests: 0, models: {}, startedAt: Date.now(), durationMs: 0, costUSD: 0 }), ...compactionFields(),
      } satisfies SubWorkerOutcome;
    } finally {
      try { env.onSessionEnd?.(worker.id); } catch { /* an observer cannot alter the outcome */ }
    }
  };
}
