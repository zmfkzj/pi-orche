import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { MARK_ENV, KEY_ENV, freehandArgs, freehandConfig, freehandEnv, freehandWireProblems, journalLeaks, journalStats, killMarked, resultEvent } from "../../experiments/stage-eval/freehand.js";
import { armHasAdvisor, isOrcheKind, terminalOf, type WireEntry } from "../../experiments/stage-eval/protocol.js";

// Arm kind `freehand` of the stage evaluation (experiments/stage-eval/freehand.ts): the real FreeHand CLI on the same model,
// effort, prompt, proxy and grader as the Pi arms.
describe("stage-eval freehand arm", () => {
  it("configures only the connection: Anthropic Messages via the run's proxy, evaluation model, effort high", () => {
    expect(freehandConfig("http://127.0.0.1:4000")).toEqual({ provider: "anthropic", model: "claude-opus-5-5", reasoning_effort: "high", api_base: "http://127.0.0.1:4000", api_key_env: KEY_ENV });
    expect(freehandArgs("TASK")).toEqual(["--model", "claude-opus-5-5", "--effort", "high", "-p", "TASK", "--json"]);
  });

  it("is not an orche arm and never runs the advisor", () => {
    expect(isOrcheKind("freehand")).toBe(false);
    expect(isOrcheKind("pure")).toBe(false);
    expect(isOrcheKind("single")).toBe(true);
    expect(armHasAdvisor({ kind: "freehand" })).toBe(false);
  });

  it("counts a run as done only when FreeHand's own result status is done", () => {
    const base = { kind: "freehand" as const, guardFired: false, code: 0, taskStatuses: [] };
    expect(terminalOf({ ...base, nativeStatus: "done" })).toBe("done");
    expect(terminalOf({ ...base, nativeStatus: "stopped_max_turns" })).toBe("failed");
    expect(terminalOf(base)).toBe("failed");
    expect(terminalOf({ ...base, code: 1, nativeStatus: "error" })).toBe("exit-error");
    expect(terminalOf({ ...base, guardFired: true })).toBe("harness-timeout");
    expect(terminalOf({ kind: "pure", guardFired: false, code: 0, taskStatuses: [] })).toBe("done");
  });

  it("strips inherited agent/harness variables and sets home, temp, key, marker and the task PATH prefix", () => {
    const env = freehandEnv({ PATH: "/a/node_modules/.bin:/usr/bin", PI_X: "1", ORCHE_Y: "1", ANTHROPIC_API_KEY: "k", FREEHAND_HOME: "/old", HOME: "/h" }, { home: "/fh", temp: "/t", apiKey: "secret", mark: "u1", pathPrefix: "/py" });
    expect(env.PI_X).toBeUndefined();
    expect(env.ORCHE_Y).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env).toMatchObject({ FREEHAND_HOME: "/fh", TMPDIR: "/t", [KEY_ENV]: "secret", [MARK_ENV]: "u1", PATH: "/py:/usr/bin", HOME: "/h" });
  });

  it("flags every request that is not the evaluation model at high effort with exactly bash, completed with usage", () => {
    const good: WireEntry = { id: 1, at: "", method: "POST", path: "/v1/messages?beta=true", model: "claude-opus-5-5", effort: "high", tools: ["bash"], status: 200, final: "message_stop", usage: { input: 10, cached: 0, cacheWrite: 5, output: 3 } };
    expect(freehandWireProblems([good, { id: 2, at: "", method: "GET", path: "/v1/models" }])).toEqual([]);
    const bad = freehandWireProblems([
      { ...good, id: 3, effort: undefined },
      { ...good, id: 4, model: "claude-opus-5" },
      { ...good, id: 5, tools: ["bash", "read"] },
      { ...good, id: 6, status: 500, final: undefined, usage: undefined },
      { ...good, id: 7, final: "message_incomplete" },
    ]);
    expect(bad).toEqual(["#3: effort undefined", "#4: model claude-opus-5", "#5: tools bash,read", "#6: status 500, usage missing", "#7: final message_incomplete"]);
  });

  it("summarizes the session journal and audits its tool calls for leaks", () => {
    const journal = [
      { kind: "model_call", turn: 1 }, { kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "cat /x/fixtures/suite/hidden/t.js" }) },
      { kind: "tool_result", exit_code: 1, killed: false }, { kind: "model_call", turn: 2 }, { kind: "tool_call", tool: "bash", args: "{\"command\":\"ls\"}" },
      { kind: "tool_result", exit_code: null, killed: true }, { kind: "transcript_edit" }, { kind: "finish", status: "done" },
    ];
    expect(journalStats(journal)).toMatchObject({ modelCalls: 2, toolCalls: 2, bashNonZero: 1, bashKilled: 1, transcriptEdits: 1, compactions: 0, turns: 2, finishStatus: "done" });
    expect(journalLeaks(journal).length).toBe(1);
    expect(resultEvent([{ type: "session" }, { type: "result", status: "done" }])?.status).toBe("done");
    expect(resultEvent([{ type: "text" }])).toBeUndefined();
  });

  it("kills leftover processes that carry the run's marker, and only those", async () => {
    const mark = `test-${process.pid}-${Date.now()}`;
    const marked = spawn("sleep", ["30"], { env: { ...process.env, [MARK_ENV]: mark }, detached: true, stdio: "ignore" });
    const other = spawn("sleep", ["30"], { env: { ...process.env, [MARK_ENV]: `${mark}-other` }, detached: true, stdio: "ignore" });
    await new Promise(resolve => setTimeout(resolve, 200));
    const exited = new Promise(resolve => marked.once("exit", (_code, signal) => resolve(signal)));
    expect(killMarked(mark)).toBe(1);
    expect(await exited).toBe("SIGKILL");
    expect(other.exitCode).toBeNull();
    other.kill("SIGKILL");
  });
});
