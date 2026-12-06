import { access, readFile } from "node:fs/promises";
import { parseWorkerCompaction, type WorkerCompactionSettings } from "../pi/compaction-policy.js";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { parseRouteConfig, RouteConfigError, type RouteConfig } from "../orchestration/routing.js";
import { parseMdsdConfig, type MdsdSettings } from "../orchestrator/mdsd-config.js";
import { DEFAULT_WINDOW_MS } from "./concurrent-sessions.js";
import { DEFAULT_CONTEXT_WARNING, type ContextWarningSettings } from "./context-warning.js";
import { DEFAULT_MAIN_COMPACTION, parseMainCompactionConfig, type MainCompactionSettings } from "./main-compaction.js";
import { defaultMainCache, parseMainCacheConfig, type MainCacheSettings } from "./main-cache.js";
import { DEFAULT_THINKING_POLICY, resolveThinkingPolicy, type ThinkingPolicySettings } from "../pi/thinking-policy.js";
import { DEFAULT_OUTPUT_CAP, type OutputCapSettings } from "../pi/output-cap.js";
import { MAX_SUB_WORKERS, SUB_WORKER_CAP_MAX, SUB_WORKER_CAP_MIN } from "../orchestrator/instructions.js";
import { BASH_REVIEW_TIMEOUT_RANGE, DEFAULT_BASH_REVIEW, type BashReviewSettings } from "./bash-review.js";
import { DEFAULT_BASH_TIMEOUT, DEFAULT_DIRECT, parseBashTimeoutConfig, parseDirectConfig, type BashTimeoutSettings, type DirectSettings } from "./direct.js";

export const CONFIG_FILE = "orche.config.json";

export interface SessionModel {
  /** `provider/modelId` of the interactive session's current model. */
  model?: string;
  thinking?: ThinkingLevel;
}
export type ConfigSource =
  | { kind: "project"; path: string }
  | { kind: "user"; path: string }
  | { kind: "session"; model: string; thinking?: ThinkingLevel };
export interface DiscoveredConfig {
  routes: RouteConfig;
  /** `concurrentSessions` of the selected file with defaults applied (enabled, 10 minutes). */
  concurrentSessions: ConcurrentSessionsSettings;
  /** `records` of the selected file with defaults applied (enabled, 30 days retention, default directory). */
  records: RecordsSettings;
  /** Request-only earlier-output projection for reused task workers, with defaults applied. */
  taskContext: TaskContextSettings;
  /** Main-session context advisory in direct mode, with defaults applied. */
  contextWarning?: ContextWarningSettings;
  /** Single-workflow options (task ledger, orchestrator spawning), with defaults applied. */
  single: SingleSettings;
  /** `thinkingPolicy` of the selected file with defaults applied (fixed: the assignment's level throughout; docs/thinking-policy.md). */
  thinkingPolicy: ThinkingPolicySettings;
  /** Auto-select CPA Anthropic Messages for known Claude effort-capable worker models; default true. */
  claudeNative: boolean;
  /** `outputCap` of the selected file with defaults applied (auto: explicit max_output_tokens for Claude via CLIProxyAPI; src/pi/output-cap.ts). */
  outputCap?: OutputCapSettings;
  /** `writeRoots` of the selected file as written (absolute, `~/...` or relative to the task cwd; see {@link resolveWriteRoots}); default []. */
  writeRoots: string[];
  /** `bashReview` of the selected file with defaults applied (on, Jev `typesafe/jev-latest`, 15 s; src/extension/bash-review.ts). */
  bashReview: BashReviewSettings;
  /** `direct` of the selected file with defaults applied (lean tools, Pi's native read/edit; src/extension/direct.ts). */
  direct?: DirectSettings;
  /** `bashTimeout` of the selected file with defaults applied (on, 120 s for main-session bash calls without a timeout). */
  bashTimeout?: BashTimeoutSettings;
  /** `mdsd` of the selected file (the MDSD search policy's bounds, src/orchestrator/mdsd-config.ts); absent: DEFAULT_MDSD. */
  mdsd?: MdsdSettings;
  /** `workerCompaction` of the selected file (src/pi/compaction-policy.ts, docs/compaction.md); absent: DEFAULT_WORKER_COMPACTION (stable 50%, basic essentials, sub-workers off). */
  workerCompaction?: WorkerCompactionSettings;
  /** Settings of the selected file that were ignored (removed `single` keys); absent without a file. */
  warnings?: string[];
  source: ConfigSource;
  /** Config files that exist but were not used, with the reason. */
  ignored: string[];
}

/** `concurrentSessions` in orche.config.json: warn about other pi sessions active on the same repository. */
export interface ConcurrentSessionsConfig {
  /** Default true. */
  enabled?: boolean;
  /** A session counts as active when its file was written within this many minutes. Default 10. */
  windowMinutes?: number;
}
export interface ConcurrentSessionsSettings {
  enabled: boolean;
  windowMinutes: number;
}
export const DEFAULT_CONCURRENT_SESSIONS: Readonly<ConcurrentSessionsSettings> = { enabled: true, windowMinutes: DEFAULT_WINDOW_MS / 60_000 };
export const MAX_CONCURRENT_WINDOW_MINUTES = 24 * 60;

export function parseConcurrentSessionsConfig(value: unknown): ConcurrentSessionsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.concurrentSessions: expected object");
  const settings = value as Record<string, unknown>;
  if (Object.keys(settings).some(key => key !== "enabled" && key !== "windowMinutes")) throw new RouteConfigError("config.concurrentSessions: unknown field");
  if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") throw new RouteConfigError("config.concurrentSessions.enabled: expected boolean");
  const minutes = settings.windowMinutes;
  if (minutes !== undefined && (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_CONCURRENT_WINDOW_MINUTES))
    throw new RouteConfigError(`config.concurrentSessions.windowMinutes: expected a number greater than 0 and at most ${MAX_CONCURRENT_WINDOW_MINUTES}`);
  return {
    ...(settings.enabled !== undefined ? { enabled: settings.enabled } : {}),
    ...(minutes !== undefined ? { windowMinutes: minutes as number } : {}),
  };
}

export function resolveConcurrentSessions(config?: ConcurrentSessionsConfig): ConcurrentSessionsSettings {
  return {
    enabled: config?.enabled ?? DEFAULT_CONCURRENT_SESSIONS.enabled,
    windowMinutes: config?.windowMinutes ?? DEFAULT_CONCURRENT_SESSIONS.windowMinutes,
  };
}

/**
 * `records` in orche.config.json: keep the transcripts of orche's sub-sessions (coordinator, workers, verifiers, advisors, `orche_task`
 * workers) and a manifest per run under `<agent dir>/orche/records/`. Outside pi's own sessions directory and never inside the workspace.
 */
export interface RecordsConfig {
  /** Default true. */
  enabled?: boolean;
  /** Records root. Absolute, or starting with `~/`. Default `<agent dir>/orche/records`. A directory inside the run's workspace is refused. */
  dir?: string;
  /** Record directories untouched for longer than this many days are deleted when the first run of a process starts. Default 30. */
  retentionDays?: number;
  /** Optional size cap of the whole records root in bytes: after the age pass the oldest records are deleted until it fits. */
  maxBytes?: number;
}
export interface RecordsSettings {
  enabled: boolean;
  dir?: string;
  retentionDays: number;
  maxBytes?: number;
}
export const DEFAULT_RECORDS_RETENTION_DAYS = 30;
export const MAX_RECORDS_RETENTION_DAYS = 3650;
export const DEFAULT_RECORDS: Readonly<RecordsSettings> = { enabled: true, retentionDays: DEFAULT_RECORDS_RETENTION_DAYS };

export function parseRecordsConfig(value: unknown): RecordsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.records: expected object");
  const settings = value as Record<string, unknown>;
  if (Object.keys(settings).some(key => key !== "enabled" && key !== "dir" && key !== "retentionDays" && key !== "maxBytes")) throw new RouteConfigError("config.records: unknown field");
  if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") throw new RouteConfigError("config.records.enabled: expected boolean");
  const { dir, retentionDays, maxBytes } = settings;
  if (dir !== undefined && (typeof dir !== "string" || !dir.trim() || dir !== dir.trim() || dir.includes("\0") || !(isAbsolute(dir) || dir.startsWith("~/") && dir.length > 2)))
    throw new RouteConfigError("config.records.dir: expected a non-empty absolute path (or one starting with ~/)");
  if (retentionDays !== undefined && (typeof retentionDays !== "number" || !Number.isFinite(retentionDays) || retentionDays <= 0 || retentionDays > MAX_RECORDS_RETENTION_DAYS))
    throw new RouteConfigError(`config.records.retentionDays: expected a number greater than 0 and at most ${MAX_RECORDS_RETENTION_DAYS}`);
  if (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0))
    throw new RouteConfigError("config.records.maxBytes: expected a positive integer");
  return {
    ...(settings.enabled !== undefined ? { enabled: settings.enabled } : {}),
    ...(dir !== undefined ? { dir: dir as string } : {}),
    ...(retentionDays !== undefined ? { retentionDays: retentionDays as number } : {}),
    ...(maxBytes !== undefined ? { maxBytes: maxBytes as number } : {}),
  };
}

export function resolveRecordsSettings(config?: RecordsConfig): RecordsSettings {
  return {
    enabled: config?.enabled ?? DEFAULT_RECORDS.enabled,
    ...(config?.dir !== undefined ? { dir: config.dir } : {}),
    retentionDays: config?.retentionDays ?? DEFAULT_RECORDS.retentionDays,
    ...(config?.maxBytes !== undefined ? { maxBytes: config.maxBytes } : {}),
  };
}

/** Shared config validation; projection is task-only and settings are reread at each task call. */
export interface TaskContextSettings {
  /** false stops new clears, never revokes a worker's existing projection. */
  clearBetweenAssignments: boolean;
  minClearTokens: number;
}
export const DEFAULT_TASK_CONTEXT: Readonly<TaskContextSettings> = { clearBetweenAssignments: true, minClearTokens: 10000 };
export function parseTaskContextConfig(value: unknown): TaskContextSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.taskContext: expected object");
  const settings = value as Record<string, unknown>;
  if (Object.keys(settings).some(key => key !== "clearBetweenAssignments" && key !== "minClearTokens")) throw new RouteConfigError("config.taskContext: unknown field");
  if (settings.clearBetweenAssignments !== undefined && typeof settings.clearBetweenAssignments !== "boolean") throw new RouteConfigError("config.taskContext.clearBetweenAssignments: expected boolean");
  if (settings.minClearTokens !== undefined && (typeof settings.minClearTokens !== "number" || !Number.isSafeInteger(settings.minClearTokens) || settings.minClearTokens < 0)) throw new RouteConfigError("config.taskContext.minClearTokens: expected a nonnegative integer");
  return {
    clearBetweenAssignments: (settings.clearBetweenAssignments as boolean | undefined) ?? DEFAULT_TASK_CONTEXT.clearBetweenAssignments,
    minClearTokens: (settings.minClearTokens as number | undefined) ?? DEFAULT_TASK_CONTEXT.minClearTokens,
  };
}
export function parseContextWarningConfig(value: unknown): ContextWarningSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.contextWarning: expected object");
  const settings = value as Record<string, unknown>;
  if (Object.keys(settings).some(key => key !== "enabled" && key !== "thresholds")) throw new RouteConfigError("config.contextWarning: unknown field");
  if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") throw new RouteConfigError("config.contextWarning.enabled: expected boolean");
  const thresholds = settings.thresholds;
  if (thresholds !== undefined) {
    if (!Array.isArray(thresholds) || thresholds.length === 0 || thresholds.length > 5) throw new RouteConfigError("config.contextWarning.thresholds: expected 1-5 percentages");
    for (const [index, threshold] of thresholds.entries()) {
      if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0 || threshold >= 100) throw new RouteConfigError(`config.contextWarning.thresholds[${index}]: expected a percentage greater than 0 and below 100`);
      if (index > 0 && threshold <= (thresholds[index - 1] as number)) throw new RouteConfigError("config.contextWarning.thresholds: expected strictly ascending percentages");
    }
  }
  return {
    enabled: (settings.enabled as boolean | undefined) ?? DEFAULT_CONTEXT_WARNING.enabled,
    thresholds: [...((thresholds as number[] | undefined) ?? DEFAULT_CONTEXT_WARNING.thresholds)],
  };
}

/**
 * `single` in orche.config.json: options of the single workflow. `ledger` keeps a per-task ledger outside every LLM context (original
 * requests, requirement statuses, chosen readings, history): workers get it back when they compact, the main session after its own
 * compaction, and a task whose worker is gone (reload, /orche stop, replacement) continues with a new worker briefed from it. Off by
 * default (docs/specialist-orchestration.md, gate G-L).
 *
 * `spawn` (default true, docs/orchestrator.md): the implement/answer worker is an orchestrator that may start sub-workers with
 * `orche_spawn` (parallel parts with disjoint files, an isolated game-asset/video specialist, a fresh independent verifier) and
 * reports its split decision. `false` is the earlier single worker (no orche_spawn, no split decision).
 *
 * `advisor` (default false, docs/orchestrator.md 13): a standard single-workflow assignment (explore/answer/implement/verify)
 * also gets a fresh READ-ONLY advisor session once, at the worker's first Task DAG (or first edit): it reviews the plan against the request and the workspace and
 * its advice is steered into the running worker as advisory text. Its model and thinking come from `models.advisor` (unset: the
 * worker's own). Off: no advisor session, no extra request, nothing changes.
 *
 * `maxSubWorkers` (default 4 = MAX_SUB_WORKERS, an integer from SUB_WORKER_CAP_MIN 2 to SUB_WORKER_CAP_MAX 8): how many
 * sub-workers one `orche_spawn` call may start; they run at the same time, so this is the orchestrator's parallel sub-worker cap (the
 * single, ultra and mdsd modes; ultra's exploration and candidates need 2, hence the minimum). It is fixed when an orchestrator
 * worker session starts (its tool schema carries it); a reused worker keeps its value. Not the session's job queue or the pool of
 * idle workers (no cap: they live as long as the session).
 *
 * `strongReflection` (experiment, off when unset; docs/strong-reflection.md): in strong mode only, the implement/answer worker gets
 * one fixed reflection prompt right before its self-review (the first integration node it starts, else its first report_result,
 * which is held once). Single, ultra, mdsd and direct are unchanged whatever its value.
 *
 * `verifierOriginal` (experiment, default false; docs/handoff-evidence.md, experiments/verifier-original-ab): when true, a `verify`
 * sub-worker of an `orche_spawn` verification round (not ultra) whose request lacks the orchestrator assignment's Original request
 * verbatim gets that section appended as labelled evidence (verifierOriginalBlock). Off (absent or false): no automatic supplement;
 * whatever the orchestrator writes into a request, the user's words included, reaches the sub-worker unchanged.
 *
 * The keys of the removed v2 pipeline and workflow policies (`pipeline`, `frame`, `checker`, `nav`, `mainReview`, `investigation`,
 * `creation`) are ignored with a warning, whatever their value, so an old config still loads.
 */
export interface SingleSettings {
  ledger: boolean;
  spawn: boolean;
  advisor: boolean;
  maxSubWorkers: number;
  /** Experiment (src/single/reflection.ts): absent unless the config sets it; only `true` turns it on, and only in single mode (strong was merged into it). */
  strongReflection?: boolean;
  /** Append the assignment's Original request to a verification round's verify sub-worker that lacks it (default false). */
  verifierOriginal: boolean;
}
export const DEFAULT_SINGLE: Readonly<SingleSettings> = { ledger: false, spawn: true, advisor: false, maxSubWorkers: MAX_SUB_WORKERS, verifierOriginal: false };
const SINGLE_KEYS = new Set(["ledger", "spawn", "advisor", "maxSubWorkers", "strongReflection", "verifierOriginal"]);
/** Keys of the removed single pipeline v2, `mainReview` and workflow policies (docs/orchestrator.md 4): ignored with a warning. */
export const LEGACY_SINGLE_KEYS: ReadonlySet<string> = new Set(["pipeline", "frame", "checker", "nav", "mainReview", "investigation", "creation"]);
export function legacySingleWarning(keys: readonly string[]): string {
  return `config.single.${keys.length === 1 ? keys[0] : `{${keys.join(", ")}}`} ${keys.length === 1 ? "was" : "were"} removed with the single pipeline v2 and workflow policies and ${keys.length === 1 ? "is" : "are"} ignored (see docs/orchestrator.md); delete ${keys.length === 1 ? "it" : "them"} from the config.`;
}
/** Parse `single`; removed keys are ignored and reported in `warnings` (when given). */
export function parseSingleConfig(value: unknown, warnings?: string[]): SingleSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.single: expected object");
  const settings = value as Record<string, unknown>;
  const legacy = Object.keys(settings).filter(key => LEGACY_SINGLE_KEYS.has(key));
  if (Object.keys(settings).some(key => !SINGLE_KEYS.has(key) && !LEGACY_SINGLE_KEYS.has(key))) throw new RouteConfigError("config.single: unknown field");
  if (settings.ledger !== undefined && typeof settings.ledger !== "boolean") throw new RouteConfigError("config.single.ledger: expected boolean");
  if (settings.spawn !== undefined && typeof settings.spawn !== "boolean") throw new RouteConfigError("config.single.spawn: expected boolean");
  if (settings.advisor !== undefined && typeof settings.advisor !== "boolean") throw new RouteConfigError("config.single.advisor: expected boolean");
  if (settings.strongReflection !== undefined && typeof settings.strongReflection !== "boolean") throw new RouteConfigError("config.single.strongReflection: expected boolean");
  if (settings.verifierOriginal !== undefined && typeof settings.verifierOriginal !== "boolean") throw new RouteConfigError("config.single.verifierOriginal: expected boolean");
  const max = settings.maxSubWorkers;
  if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < SUB_WORKER_CAP_MIN || max > SUB_WORKER_CAP_MAX))
    throw new RouteConfigError(`config.single.maxSubWorkers: expected an integer from ${SUB_WORKER_CAP_MIN} to ${SUB_WORKER_CAP_MAX} (sub-workers per orche_spawn call; default ${MAX_SUB_WORKERS}); got ${JSON.stringify(max)}`);
  if (legacy.length) warnings?.push(legacySingleWarning(legacy));
  return {
    ledger: (settings.ledger as boolean | undefined) ?? DEFAULT_SINGLE.ledger,
    spawn: (settings.spawn as boolean | undefined) ?? DEFAULT_SINGLE.spawn,
    advisor: (settings.advisor as boolean | undefined) ?? DEFAULT_SINGLE.advisor,
    maxSubWorkers: (max as number | undefined) ?? DEFAULT_SINGLE.maxSubWorkers,
    ...(settings.strongReflection !== undefined ? { strongReflection: settings.strongReflection as boolean } : {}),
    verifierOriginal: (settings.verifierOriginal as boolean | undefined) ?? DEFAULT_SINGLE.verifierOriginal,
  };
}

/**
 * `thinkingPolicy` in orche.config.json (docs/thinking-policy.md): `"fixed"` (default) or `"phase"`, or an object with `mode` and
 * overrides of the mode's defaults: `checkpoints`, `escalation`, `subWorkers`, `gate` (booleans), `lengthRecovery`
 * (`"redecompose"` | `"step-down"`), `evidence` (`"off"` | `"warn"` | `"strict"`) and `effortAliases`
 * (`[{ "model": "provider/id-glob", "aliases": { "xhigh": "max" } }]`, src/pi/effort-mapping.ts).
 */
export function parseThinkingPolicyConfig(value: unknown): ThinkingPolicySettings {
  if (value === "fixed" || value === "phase") return resolveThinkingPolicy({ mode: value });
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError('config.thinkingPolicy: expected "fixed", "phase" or an object');
  const settings = value as Record<string, unknown>;
  const keys = new Set(["mode", "checkpoints", "escalation", "lengthRecovery", "subWorkers", "gate", "evidence", "effortAliases"]);
  const unknown = Object.keys(settings).filter(key => !keys.has(key));
  if (unknown.length) throw new RouteConfigError(`config.thinkingPolicy: unknown field ${unknown.join(", ")}`);
  if (settings.mode !== undefined && settings.mode !== "fixed" && settings.mode !== "phase") throw new RouteConfigError('config.thinkingPolicy.mode: expected "fixed" or "phase"');
  for (const key of ["checkpoints", "escalation", "subWorkers", "gate"]) if (settings[key] !== undefined && typeof settings[key] !== "boolean") throw new RouteConfigError(`config.thinkingPolicy.${key}: expected boolean`);
  if (settings.lengthRecovery !== undefined && settings.lengthRecovery !== "redecompose" && settings.lengthRecovery !== "step-down") throw new RouteConfigError('config.thinkingPolicy.lengthRecovery: expected "redecompose" or "step-down"');
  if (settings.evidence !== undefined && settings.evidence !== "off" && settings.evidence !== "warn" && settings.evidence !== "strict") throw new RouteConfigError('config.thinkingPolicy.evidence: expected "off", "warn" or "strict"');
  if (settings.effortAliases !== undefined) parseEffortAliases(settings.effortAliases);
  return resolveThinkingPolicy(settings as Partial<ThinkingPolicySettings>);
}

const LEVEL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
function parseEffortAliases(value: unknown): void {
  if (!Array.isArray(value)) throw new RouteConfigError('config.thinkingPolicy.effortAliases: expected an array of { "model": "provider/id-glob", "aliases": { "xhigh": "max" } }');
  value.forEach((entry, index) => {
    const at = `config.thinkingPolicy.effortAliases[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new RouteConfigError(`${at}: expected an object`);
    const rule = entry as Record<string, unknown>;
    if (Object.keys(rule).some(key => key !== "model" && key !== "aliases")) throw new RouteConfigError(`${at}: unknown field`);
    if (typeof rule.model !== "string" || !rule.model.includes("/")) throw new RouteConfigError(`${at}.model: expected "provider/model-id" (with * wildcards)`);
    if (!rule.aliases || typeof rule.aliases !== "object" || Array.isArray(rule.aliases)) throw new RouteConfigError(`${at}.aliases: expected an object mapping a sent effort to the effort the model runs at`);
    for (const [from, to] of Object.entries(rule.aliases)) if (!LEVEL_NAME.test(from) || typeof to !== "string" || !LEVEL_NAME.test(to)) throw new RouteConfigError(`${at}.aliases.${from}: expected an effort name`);
  });
}

/**
 * `outputCap` in orche.config.json (src/pi/output-cap.ts): `"auto"` (default) or `"off"`, or an object with `mode`, `tokens` (a fixed
 * budget) and `models` (`[{ "model": "provider/id-glob", "tokens": 64000 | "off" }]`, first match wins).
 */
export function parseOutputCapConfig(value: unknown): OutputCapSettings {
  if (value === "auto" || value === "off") return { mode: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError('config.outputCap: expected "auto", "off" or an object');
  const settings = value as Record<string, unknown>;
  const unknown = Object.keys(settings).filter(key => key !== "mode" && key !== "tokens" && key !== "models");
  if (unknown.length) throw new RouteConfigError(`config.outputCap: unknown field ${unknown.join(", ")}`);
  if (settings.mode !== undefined && settings.mode !== "auto" && settings.mode !== "off") throw new RouteConfigError('config.outputCap.mode: expected "auto" or "off"');
  const tokens = (key: string, value: unknown) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1024 || value > 10_000_000) throw new RouteConfigError(`${key}: expected an integer from 1024 to 10000000`);
    return value;
  };
  if (settings.tokens !== undefined) tokens("config.outputCap.tokens", settings.tokens);
  if (settings.models !== undefined) {
    if (!Array.isArray(settings.models)) throw new RouteConfigError('config.outputCap.models: expected an array of { "model": "provider/id-glob", "tokens": number | "off" }');
    settings.models.forEach((entry, index) => {
      const at = `config.outputCap.models[${index}]`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new RouteConfigError(`${at}: expected an object`);
      const rule = entry as Record<string, unknown>;
      if (Object.keys(rule).some(key => key !== "model" && key !== "tokens")) throw new RouteConfigError(`${at}: unknown field`);
      if (typeof rule.model !== "string" || !rule.model.includes("/")) throw new RouteConfigError(`${at}.model: expected "provider/model-id" (with * wildcards)`);
      if (rule.tokens !== "off") tokens(`${at}.tokens`, rule.tokens);
    });
  }
  return {
    mode: (settings.mode as OutputCapSettings["mode"] | undefined) ?? DEFAULT_OUTPUT_CAP.mode,
    ...(settings.tokens !== undefined ? { tokens: settings.tokens as number } : {}),
    ...(settings.models !== undefined ? { models: (settings.models as { model: string; tokens: number | "off" }[]).map(rule => ({ model: rule.model, tokens: rule.tokens })) } : {}),
  };
}

/**
 * `writeRoots` in orche.config.json: directories outside the task workspace that writing workers (implement/fix/game-asset/video)
 * may change too, e.g. a sibling repository the user works on together with this one. Entries are absolute, start with `~/`, or
 * are relative to the task cwd. The filesystem root and the home directory itself are refused (also after resolution).
 */
export function parseWriteRootsConfig(value: unknown): string[] {
  if (!Array.isArray(value)) throw new RouteConfigError("config.writeRoots: expected an array of directory paths");
  return value.map((entry, index) => {
    if (typeof entry !== "string") throw new RouteConfigError(`config.writeRoots[${index}]: expected a string`);
    if (!entry.trim() || entry !== entry.trim() || entry.includes("\0")) throw new RouteConfigError(`config.writeRoots[${index}]: expected a non-empty path without surrounding spaces`);
    if (entry.startsWith("~") && !entry.startsWith("~/")) throw new RouteConfigError(`config.writeRoots[${index}]: only ~/ is expanded; write the home-relative path as ~/<dir>`);
    if (isAbsolute(entry) || entry.startsWith("~/")) writeRootError(index, expandHome(entry));
    return entry;
  });
}

function expandHome(entry: string): string {
  return entry.startsWith("~/") ? join(homedir(), entry.slice(2)) : entry;
}
function writeRootError(index: number, path: string): void {
  const normalized = normalize(path).replace(/(.)\/+$/, "$1");
  if (normalized === "/") throw new RouteConfigError(`config.writeRoots[${index}]: the filesystem root / cannot be a write root; name the directory to change`);
  if (normalized === normalize(homedir()).replace(/(.)\/+$/, "$1")) throw new RouteConfigError(`config.writeRoots[${index}]: the home directory ${homedir()} itself cannot be a write root; name the directory to change`);
}

/** Absolute, normalized, de-duplicated write roots for a task in `cwd`; throws for an entry resolving to / or the home directory. */
export function resolveWriteRoots(cwd: string, roots: readonly string[]): string[] {
  const result: string[] = [];
  roots.forEach((entry, index) => {
    const path = resolve(cwd, expandHome(entry));
    writeRootError(index, path);
    if (!result.includes(path)) result.push(path);
  });
  return result;
}

/**
 * `bashReview` in orche.config.json: the pre-execution safety review of Bash invocations that may write (src/extension/bash-review.ts).
 * `enabled` (default true), `model` (`provider/id` of a classifier model, default `typesafe/jev-latest`), `timeoutMs` (default 15000).
 */
export function parseBashReviewConfig(value: unknown): BashReviewSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RouteConfigError("config.bashReview: expected object");
  const settings = value as Record<string, unknown>;
  const unknown = Object.keys(settings).filter(key => key !== "enabled" && key !== "model" && key !== "timeoutMs");
  if (unknown.length) throw new RouteConfigError(`config.bashReview: unknown field ${unknown.join(", ")}`);
  if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") throw new RouteConfigError("config.bashReview.enabled: expected boolean");
  const model = settings.model;
  if (model !== undefined && (typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model))) throw new RouteConfigError('config.bashReview.model: expected "provider/id" of a classifier model (e.g. "typesafe/jev-latest")');
  const timeoutMs = settings.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < BASH_REVIEW_TIMEOUT_RANGE.min || timeoutMs > BASH_REVIEW_TIMEOUT_RANGE.max))
    throw new RouteConfigError(`config.bashReview.timeoutMs: expected an integer from ${BASH_REVIEW_TIMEOUT_RANGE.min} to ${BASH_REVIEW_TIMEOUT_RANGE.max}`);
  return {
    enabled: (settings.enabled as boolean | undefined) ?? DEFAULT_BASH_REVIEW.enabled,
    model: (model as string | undefined) ?? DEFAULT_BASH_REVIEW.model,
    timeoutMs: (timeoutMs as number | undefined) ?? DEFAULT_BASH_REVIEW.timeoutMs,
  };
}

/**
 * Load one orche config file: the route settings (validated by `parseRouteConfig`) plus the extension-only
 * `concurrentSessions`, `records`, `taskContext`, `contextWarning`, `mainCompaction`, `mainCache`, `single`, `thinkingPolicy`, `writeRoots`, `bashReview`, `direct`, `bashTimeout`, `mdsd` and `workerCompaction` settings, validated here and removed before the route parser sees the file.
 * `warnings` lists settings that were ignored (removed `single` keys, keys of the removed coordinator); the file still loads.
 */
export async function loadOrcheConfigFile(path: string): Promise<{ routes: RouteConfig; concurrentSessions: ConcurrentSessionsSettings; records: RecordsSettings; taskContext: TaskContextSettings; contextWarning: ContextWarningSettings; mainCompaction: MainCompactionSettings; mainCache: MainCacheSettings; single: SingleSettings; thinkingPolicy: ThinkingPolicySettings; claudeNative: boolean; outputCap: OutputCapSettings; writeRoots: string[]; bashReview: BashReviewSettings; direct: DirectSettings; bashTimeout: BashTimeoutSettings; mdsd?: MdsdSettings; workerCompaction?: WorkerCompactionSettings; warnings: string[] }> {
  let value: unknown;
  try { value = JSON.parse(await readFile(path, "utf8")); }
  catch (error) { throw new RouteConfigError(`Cannot load route config ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  let routeValue = value;
  let concurrent: ConcurrentSessionsConfig | undefined;
  let records: RecordsConfig | undefined;
  let taskContext = { ...DEFAULT_TASK_CONTEXT };
  let contextWarning: ContextWarningSettings = { ...DEFAULT_CONTEXT_WARNING, thresholds: [...DEFAULT_CONTEXT_WARNING.thresholds] };
  let mainCompaction: MainCompactionSettings = { ...DEFAULT_MAIN_COMPACTION };
  let mainCache: MainCacheSettings = defaultMainCache();
  let single: SingleSettings = { ...DEFAULT_SINGLE };
  let thinkingPolicy: ThinkingPolicySettings = { ...DEFAULT_THINKING_POLICY };
  let claudeNative = true;
  let outputCap: OutputCapSettings = { ...DEFAULT_OUTPUT_CAP };
  let writeRoots: string[] = [];
  let bashReview: BashReviewSettings = { ...DEFAULT_BASH_REVIEW };
  let direct: DirectSettings = { ...DEFAULT_DIRECT };
  let bashTimeout: BashTimeoutSettings = { ...DEFAULT_BASH_TIMEOUT };
  let mdsd: MdsdSettings | undefined;
  let workerCompaction: WorkerCompactionSettings | undefined;
  const warnings: string[] = [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const { concurrentSessions, records: recordsValue, taskContext: taskContextValue, contextWarning: contextWarningValue, mainCompaction: mainCompactionValue, mainCache: mainCacheValue, single: singleValue, thinkingPolicy: thinkingPolicyValue, claudeNative: claudeNativeValue, outputCap: outputCapValue, writeRoots: writeRootsValue, bashReview: bashReviewValue, direct: directValue, bashTimeout: bashTimeoutValue, mdsd: mdsdValue, workerCompaction: workerCompactionValue, ...rest } = value as Record<string, unknown>;
    if (Object.hasOwn(value, "concurrentSessions")) concurrent = parseConcurrentSessionsConfig(concurrentSessions);
    if (Object.hasOwn(value, "records")) records = parseRecordsConfig(recordsValue);
    if (Object.hasOwn(value, "taskContext")) taskContext = parseTaskContextConfig(taskContextValue);
    if (Object.hasOwn(value, "contextWarning")) contextWarning = parseContextWarningConfig(contextWarningValue);
    if (Object.hasOwn(value, "mainCompaction")) {
      try { mainCompaction = parseMainCompactionConfig(mainCompactionValue); } catch (error) { throw new RouteConfigError(error instanceof Error ? error.message : String(error)); }
    }
    if (Object.hasOwn(value, "mainCache")) {
      try { mainCache = parseMainCacheConfig(mainCacheValue); } catch (error) { throw new RouteConfigError(error instanceof Error ? error.message : String(error)); }
    }
    if (Object.hasOwn(value, "single")) single = parseSingleConfig(singleValue, warnings);
    if (Object.hasOwn(value, "thinkingPolicy")) thinkingPolicy = parseThinkingPolicyConfig(thinkingPolicyValue);
    if (Object.hasOwn(value, "claudeNative")) {
      if (typeof claudeNativeValue !== "boolean") throw new RouteConfigError("config.claudeNative: expected a boolean");
      claudeNative = claudeNativeValue;
    }
    if (Object.hasOwn(value, "outputCap")) outputCap = parseOutputCapConfig(outputCapValue);
    if (Object.hasOwn(value, "writeRoots")) writeRoots = parseWriteRootsConfig(writeRootsValue);
    if (Object.hasOwn(value, "bashReview")) bashReview = parseBashReviewConfig(bashReviewValue);
    if (Object.hasOwn(value, "direct")) direct = parseDirectConfig(directValue);
    if (Object.hasOwn(value, "bashTimeout")) bashTimeout = parseBashTimeoutConfig(bashTimeoutValue);
    if (Object.hasOwn(value, "mdsd")) mdsd = parseMdsdConfig(mdsdValue);
    if (Object.hasOwn(value, "workerCompaction")) {
      try { workerCompaction = parseWorkerCompaction(workerCompactionValue); } catch (error) { throw new RouteConfigError(error instanceof Error ? error.message : String(error)); }
    }
    routeValue = rest;
  }
  const parsed = parseRouteConfig(routeValue, warnings);
  const routes = parsed.workerExtensions ? { ...parsed, workerExtensions: await resolveWorkerExtensions(dirname(path), parsed.workerExtensions) } : parsed;
  return { routes, concurrentSessions: resolveConcurrentSessions(concurrent), records: resolveRecordsSettings(records), taskContext, contextWarning, mainCompaction, mainCache, single, thinkingPolicy, claudeNative, outputCap, writeRoots, bashReview, direct, bashTimeout, ...(mdsd ? { mdsd } : {}), ...(workerCompaction ? { workerCompaction } : {}), warnings: warnings.map(warning => `${warning} (${path})`) };
}

/**
 * `workerExtensions` of a config file as absolute paths: `~/` is expanded and relative entries are resolved against `base`, the
 * directory of the file (so `extensions/x.ts` in `~/.pi/agent/orche.config.json` is `~/.pi/agent/extensions/x.ts` whatever the
 * task cwd). A missing path, or two entries naming the same path, is a config error: a worker silently started without an
 * extension the user relies on (e.g. a request-compatibility hook) would fail differently and much later.
 */
export async function resolveWorkerExtensions(base: string, entries: readonly string[]): Promise<string[]> {
  const result: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const path = resolve(base, expandHome(entry));
    if (!(await exists(path))) throw new RouteConfigError(`config.workerExtensions[${index}]: ${path} does not exist (relative entries are resolved against ${base}, the directory of the config file)`);
    if (result.includes(path)) throw new RouteConfigError(`config.workerExtensions[${index}]: ${path} is listed twice`);
    result.push(path);
  }
  return result;
}
export class NoRouteError extends Error {
  override readonly name = "NoRouteError";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Route discovery for an orche run started from a Pi session:
 * 1. `<cwd>/.pi/orche.config.json` (only when Pi trusts the project: it can select models and advisors),
 * 2. `<agentDir>/orche.config.json` (`~/.pi/agent` by default),
 * 3. otherwise every role uses the session's current model and thinking level.
 * A file that exists but is invalid is an error, never a silent fallback.
 */
export async function discoverOrcheConfig(options: {
  cwd: string;
  agentDir: string;
  projectTrusted: boolean;
  session: SessionModel;
}): Promise<DiscoveredConfig> {
  const ignored: string[] = [];
  const projectPath = join(options.cwd, ".pi", CONFIG_FILE);
  if (await exists(projectPath)) {
    if (options.projectTrusted) {
      return { ...(await loadOrcheConfigFile(projectPath)), source: { kind: "project", path: projectPath }, ignored };
    }
    ignored.push(`${projectPath} (project is not trusted by Pi)`);
  }
  const userPath = join(options.agentDir, CONFIG_FILE);
  if (await exists(userPath)) {
    return { ...(await loadOrcheConfigFile(userPath)), source: { kind: "user", path: userPath }, ignored };
  }
  const { model, thinking } = options.session;
  if (!model) {
    throw new NoRouteError(
      `No model is selected in this Pi session and no orche config exists. Select a model or create ${projectPath} (see docs/pi-package.md).`,
    );
  }
  return {
    routes: { routes: {}, default: { model, ...(thinking ? { thinking } : {}) } },
    concurrentSessions: resolveConcurrentSessions(),
    records: resolveRecordsSettings(),
    taskContext: { ...DEFAULT_TASK_CONTEXT },
    single: { ...DEFAULT_SINGLE },
    thinkingPolicy: { ...DEFAULT_THINKING_POLICY },
    claudeNative: true,
    outputCap: { ...DEFAULT_OUTPUT_CAP },
    writeRoots: [],
    bashReview: { ...DEFAULT_BASH_REVIEW },
    source: { kind: "session", model, ...(thinking ? { thinking } : {}) },
    ignored,
  };
}

export function describeSource(source: ConfigSource): string {
  return source.kind === "session"
    ? `session model ${source.model}${source.thinking ? `:${source.thinking}` : ""}`
    : `${source.kind} config ${source.path}`;
}
