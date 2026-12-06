/**
 * Arm kind `freehand` of the stage evaluation: the real microsoft/FreeHand CLI (https://github.com/microsoft/FreeHand) on the
 * same task, prompt, workspace, Python wrappers, logging proxy, guard and independent grader as the Pi arms. FreeHand runs with
 * its native defaults: its own system prompt (src/freehand/prompt.md), one `bash` tool, automatic compaction off, no skills, MCP
 * servers, hooks or AGENTS.md (a fresh FREEHAND_HOME holds only config.json; headless runs never trust the folder, so project
 * instruction files are not read). Only the connection is set: Anthropic Messages through this run's proxy to CLIProxyAPI with
 * the evaluation model and effort.
 *
 * FreeHand starts every bash command in its own session (process group), and the model may start detached jobs, so the guard's
 * process-group kill of the CLI does not reach them: every process carrying this run's marker variable is killed after the CLI
 * ends (killMarked).
 */
import { readFileSync, readdirSync } from "node:fs";
import { MODEL, THINKING, leakHits, type WireEntry } from "./protocol.js";

/** The freehand executable under test (absolute path from the plan's freehandBin). */
export const FREEHAND = process.env.STAGE_EVAL_FREEHAND || "freehand";
/** The variable FreeHand reads the CLIProxyAPI key from. Its native shell policy passes it to commands, as Pi's bash sees CLIPROXYAPI_API_KEY; the run's evidence is redacted. */
export const KEY_ENV = "FREEHAND_STAGE_EVAL_KEY";
/** Present in the environment of the CLI and everything it starts; used to find leftover processes. */
export const MARK_ENV = "FREEHAND_STAGE_EVAL_RUN";

/** ~/.freehand/config.json of one run: only the connection (provider, model, effort, proxy address, key variable). */
export function freehandConfig(proxyUrl: string): Record<string, unknown> {
  return { provider: "anthropic", model: MODEL.id, reasoning_effort: THINKING, api_base: proxyUrl, api_key_env: KEY_ENV };
}

/** argv of a headless run: the task as one message, one JSON event per line on stdout; model and effort stated again. */
export const freehandArgs = (prompt: string): string[] => ["--model", MODEL.id, "--effort", THINKING, "-p", prompt, "--json"];

/** Environment of the CLI: no inherited agent/harness variables, a private FREEHAND_HOME and TMPDIR, the task's PATH prefix. */
export function freehandEnv(base: NodeJS.ProcessEnv, options: { home: string; temp: string; apiKey: string; mark: string; pathPrefix?: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(env)) if (/^(PI_|CLIPROXYAPI_|ORCHE_|STAGE_EVAL_|ULTRA_AB_|ADVISOR_BENCH_|FREEHAND_|ANTHROPIC_|OPENAI_|npm_)/.test(name)) delete env[name];
  const path = (base.PATH ?? "").split(":").filter(dir => dir && !dir.includes("/node_modules/.bin")).join(":");
  return { ...env, FREEHAND_HOME: options.home, TMPDIR: options.temp, [KEY_ENV]: options.apiKey, [MARK_ENV]: options.mark, PATH: options.pathPrefix ? `${options.pathPrefix}:${path}` : path };
}

/** Kill every process of this user whose environment carries MARK_ENV=mark (leftovers of the run); returns how many. */
export function killMarked(mark: string, proc = "/proc"): number {
  const needle = `${MARK_ENV}=${mark}\0`;
  let killed = 0;
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let environ: string;
    try { environ = readFileSync(`${proc}/${name}/environ`, "latin1"); } catch { continue; }
    if (!`${environ}\0`.includes(needle)) continue;
    try { process.kill(Number(name), "SIGKILL"); killed++; } catch { /* gone */ }
  }
  return killed;
}

/**
 * Strict wire check of a FreeHand run (the generic summary only checks effort for known roles; every FreeHand request is `other`
 * because Claude requests carry no session key): every model request must ask for the evaluation model with effort `high`, offer
 * exactly the one `bash` tool, and complete with HTTP 200, `message_stop` and usage.
 */
export function freehandWireProblems(entries: readonly WireEntry[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.method !== "POST" || !entry.model) continue;
    const problems: string[] = [];
    if (entry.model !== MODEL.id) problems.push(`model ${entry.model}`);
    if (entry.effort !== THINKING) problems.push(`effort ${entry.effort}`);
    if ((entry.tools ?? []).join(",") !== "bash") problems.push(`tools ${(entry.tools ?? []).join(",") || "none"}`);
    if (entry.status !== 200) problems.push(`status ${entry.status}`);
    else if (entry.final !== "message_stop") problems.push(`final ${entry.final}`);
    if (!entry.usage || typeof entry.usage.output !== "number") problems.push("usage missing");
    if (problems.length) out.push(`#${entry.id}: ${problems.join(", ")}`);
  }
  return out;
}

export interface FreehandStats {
  modelCalls: number; toolCalls: number; bashKilled: number; bashNonZero: number; toolErrors: number; transcriptEdits: number;
  compactions: number; refusals: number; retries: number; finishStatus?: string; turns: number;
}

/** Counts from a session's log/journal.jsonl (one JSON object per line, `kind` field). */
export function journalStats(lines: readonly any[]): FreehandStats {
  const stats: FreehandStats = { modelCalls: 0, toolCalls: 0, bashKilled: 0, bashNonZero: 0, toolErrors: 0, transcriptEdits: 0, compactions: 0, refusals: 0, retries: 0, turns: 0 };
  for (const line of lines) {
    const kind = line?.kind;
    if (kind === "model_call") { stats.modelCalls++; stats.turns = Math.max(stats.turns, Number(line.turn) || 0); }
    else if (kind === "tool_call") stats.toolCalls++;
    else if (kind === "tool_result") { if (line.killed) stats.bashKilled++; else if (line.exit_code !== 0) stats.bashNonZero++; }
    else if (kind === "tool_error") stats.toolErrors++;
    else if (kind === "transcript_edit") stats.transcriptEdits++;
    else if (typeof kind === "string" && kind.startsWith("compaction")) stats.compactions++;
    else if (kind === "refusal") stats.refusals++;
    else if (kind === "retry") stats.retries++;
    else if (kind === "finish") stats.finishStatus = String(line.status);
  }
  return stats;
}

/** Leak audit of the journal's tool calls (the same patterns as the Pi transcripts). */
export function journalLeaks(lines: readonly any[]): string[] {
  const calls = lines.filter(line => line?.kind === "tool_call").map(line => {
    let args: unknown = line.args;
    try { args = JSON.parse(String(line.args)); } catch { /* raw */ }
    return { name: String(line.tool), arguments: args };
  });
  return leakHits(calls);
}

/** The `result` event of the --json stream (status, usage), when FreeHand reached it. */
export function resultEvent(lines: readonly any[]): { status?: string; summary?: string; usage?: Record<string, unknown> } | undefined {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]?.type === "result") return lines[i];
  return undefined;
}
