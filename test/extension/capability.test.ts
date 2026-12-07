// Opt-in worker capabilities (orche_task `gui`): the provider's extension factories load into the worker's own session,
// their tools join the allowlist, session_start/session_shutdown reach them, and a capability change replaces the worker.
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { AgentManager } from "../../src/agent/agent-manager.js";
import { OrcheController } from "../../src/extension/controller.js";
import { codeGraphCapability, mergeCapabilities, skillCacheCapability, WorkerPool, webFetchCapability, type WorkerCapabilityAnswer, type WorkerCapabilityRequest } from "../../src/extension/workers.js";
import { createSubWorkerRunner } from "../../src/orchestrator/sub-worker.js";
import { planSpawn } from "../../src/orchestrator/spawn.js";
import { createHarness, tool, type Harness } from "./harness.js";

const open: { h: Harness; pool: WorkerPool }[] = [];
afterEach(async () => {
  for (const { h, pool } of open.splice(0)) { await pool.dispose(); await h.dispose(); }
  vi.restoreAllMocks();
});

/** A stand-in for pi-gui: one tool, and a record of the lifecycle events its extension saw. */
function guiProvider(key = "gui-1") {
  const events: string[] = [];
  const requests: WorkerCapabilityRequest[] = [];
  const factory: ExtensionFactory = pi => {
    pi.registerTool({
      name: "gui_probe", label: "GUI probe", description: "Probe the private desktop", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "desktop ok" }], details: undefined }),
    });
    pi.on("session_start", () => { events.push("start"); });
    pi.on("session_shutdown", () => { events.push("shutdown"); });
  };
  const capability = (request: WorkerCapabilityRequest): WorkerCapabilityAnswer => {
    requests.push(request);
    return request.capability === "gui"
      ? { key, tools: ["gui_probe"], extensionFactories: [factory], instructions: "GUI-INSTRUCTIONS: private desktop", toolTimeoutsMs: { gui_probe: 99_000 } }
      : undefined;
  };
  return { events, requests, capability };
}

async function fixture(steps: FauxResponseStep[], capability?: (request: WorkerCapabilityRequest) => WorkerCapabilityAnswer) {
  const h = await createHarness({ mainSteps: [], orcheSteps: steps });
  await writeFile(join(h.agentDir, "orche.config.json"), JSON.stringify({ routes: {}, default: { model: h.orche.route.model } }));
  const controller = new OrcheController({ agentDir: h.agentDir, createRuntime: async () => h.runtime });
  const pool = new WorkerPool({ controller, agentDir: h.agentDir, ...(capability ? { capability } : {}) });
  open.push({ h, pool });
  const execute = (options: { worker?: string; gui?: boolean; role?: "explore" | "answer" | "implement" } = {}) => pool.execute({ role: "explore", request: "Look at the app", cwd: h.cwd, projectTrusted: false, ...options });
  return { h, pool, execute };
}
const report = tool("report_result", { kind: "explore", summary: "Done", data: { status: "done" } });
const answerReport = tool("report_result", { kind: "answer", summary: "Done", data: {} });

describe("orche_task gui capability", () => {
  it("loads the provider's extensions into the worker session only, with its tools, instructions and timeouts", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = guiProvider();
    const { pool, execute } = await fixture([tool("gui_probe", {}), report], provider.capability);
    const result = await execute({ gui: true });
    expect(result.details.gui).toBe(true);
    expect(provider.requests).toEqual([
      { capability: "gui", cwd: expect.any(String), workerId: "W1", role: "explore", readOnly: true },
      { capability: "web-fetch", cwd: expect.any(String), workerId: "W1", role: "explore", readOnly: true },
      { capability: "codegraph", cwd: expect.any(String), workerId: "W1", role: "explore", readOnly: true },
      { capability: "skillcache", cwd: expect.any(String), workerId: "W1", role: "explore", readOnly: true },
      { capability: "session-bus", cwd: expect.any(String), workerId: "W1", role: "explore", readOnly: true },
    ]);
    const options = spawned.mock.calls[0]![0];
    expect(options.tools).toContain("gui_probe");
    expect(options.toolTimeoutsMs).toEqual({ gui_probe: 99_000 });
    expect(options.extensionFactories).toHaveLength(1);
    const session = pool.session("W1");
    expect(session.getActiveToolNames()).toContain("gui_probe");
    expect(JSON.stringify(session.messages)).toContain("desktop ok");
    expect(session.systemPrompt).toContain("GUI-INSTRUCTIONS");
    expect(provider.events).toEqual(["start"]);
    await pool.dispose();
    expect(provider.events).toEqual(["start", "shutdown"]);
  });

  it("keeps workers without gui free of the capability", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = guiProvider();
    const { pool, execute } = await fixture([report], provider.capability);
    const result = await execute();
    expect(result.details.gui).toBeUndefined();
    // Always-asked optional capabilities (nobody provides them here), never the GUI.
    expect(provider.requests.map(request => request.capability)).toEqual(["web-fetch", "codegraph", "skillcache", "session-bus"]);
    expect(spawned.mock.calls[0]![0].extensionFactories).toBeUndefined();
    expect(pool.session("W1").getActiveToolNames()).not.toContain("gui_probe");
  });

  it("fails before spawning when nobody provides the capability, or the provider refuses", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const missing = await fixture([report]);
    await expect(missing.execute({ gui: true })).rejects.toThrow(/needs the pi-gui package/);
    const refused = await fixture([report], () => ({ error: "GUI unavailable: missing kwin_wayland (apt: kwin-wayland)" }));
    await expect(refused.execute({ gui: true })).rejects.toThrow(/gui: GUI unavailable: missing kwin_wayland/);
    expect(spawned).not.toHaveBeenCalled();
  });

  it("reuses a GUI worker when gui is omitted, and replaces it when the capability changes", async () => {
    const provider = guiProvider();
    const { pool, execute } = await fixture([report, report, report], provider.capability);
    await execute({ gui: true });
    const kept = await execute({ worker: "W1" });
    expect(kept.details.worker).toBe("W1");
    expect(kept.details.gui).toBe(true);
    expect(provider.events).toEqual(["start"]);
    const replaced = await execute({ worker: "W1", gui: false });
    expect(replaced.details.worker).toBe("W2");
    expect(replaced.details.retired).toEqual(["W1"]);
    expect(replaced.details.gui).toBeUndefined();
    expect(provider.events).toEqual(["start", "shutdown"]);
    expect(pool.session("W2").getActiveToolNames()).not.toContain("gui_probe");
    // main named W1 (possibly with a concise follow-up): W2 is briefed from W1's transcript, not started blank.
    expect(replaced.details.continuedFrom).toBe("W1");
    expect(replaced.text).toContain("W1 retired: GUI desktop no longer requested; a fresh worker continues, briefed from W1's transcript.");
    expect(replaced.text).toContain("Note: W2 continues the work of W1, briefed from W1's transcript. Name W2 from now on.");
    const briefing = JSON.stringify(pool.session("W2").messages);
    expect(briefing).toContain("## Handover: you (W2) continue the work of worker W1");
    expect(briefing).toContain("W1 is gone (replaced: GUI desktop setting changed");
    expect(briefing).toContain("Main may have written the assignment below as a concise follow-up for W1");
    expect(briefing).toContain("Permissions (git grants, write roots, files) come only from the assignment below, never from earlier assignments.");
  });
});

/** A stand-in for pi-browser's `web-fetch`: one tool per worker session, its key switchable, or an error. */
function fetchProvider(options: { gui?: boolean } = {}) {
  const events: string[] = [];
  const requests: WorkerCapabilityRequest[] = [];
  const state: { key: string; error?: string } = { key: "fetch-1" };
  const factory: ExtensionFactory = pi => {
    pi.registerTool({
      name: "web_probe", label: "Web probe", description: "Read a public page", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "page ok" }], details: undefined }),
    });
    pi.on("session_start", () => { events.push("start"); });
    pi.on("session_shutdown", () => { events.push("shutdown"); });
  };
  const gui = guiProvider();
  const capability = (request: WorkerCapabilityRequest): WorkerCapabilityAnswer => {
    requests.push(request);
    if (request.capability === "gui" && options.gui) return gui.capability(request);
    if (request.capability !== "web-fetch") return undefined;
    return state.error ? { error: state.error } : { key: state.key, tools: ["web_probe"], extensionFactories: [factory], instructions: "FETCH-INSTRUCTIONS: public pages only", toolTimeoutsMs: { web_probe: 135_000 } };
  };
  return { events, requests, state, capability, gui };
}

describe("web-fetch capability (every worker)", () => {
  it("gives every worker its own instance of the provider's tool, without being asked by the task", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = fetchProvider();
    const { pool, execute } = await fixture([tool("web_probe", {}), answerReport], provider.capability);
    const result = await execute({ role: "answer" });
    expect(result.details.webFetch).toBe(true);
    expect(provider.requests).toEqual([
      { capability: "web-fetch", cwd: expect.any(String), workerId: "W1", role: "answer", readOnly: true },
      { capability: "codegraph", cwd: expect.any(String), workerId: "W1", role: "answer", readOnly: true },
      { capability: "skillcache", cwd: expect.any(String), workerId: "W1", role: "answer", readOnly: true },
      { capability: "session-bus", cwd: expect.any(String), workerId: "W1", role: "answer", readOnly: true },
    ]);
    const options = spawned.mock.calls[0]![0];
    expect(options.tools).toContain("web_probe");
    // Main-only delegation tools are never inherited through a capability.
    expect(options.tools).not.toContain("orche_task");
    expect(options.toolTimeoutsMs).toEqual({ web_probe: 135_000 });
    const session = pool.session("W1");
    expect(session.getActiveToolNames()).toContain("web_probe");
    expect(session.getActiveToolNames()).not.toContain("orche_task");
    expect(JSON.stringify(session.messages)).toContain("page ok");
    expect(session.systemPrompt).toContain("FETCH-INSTRUCTIONS");
    expect(provider.events).toEqual(["start"]);
    await pool.dispose();
    expect(provider.events).toEqual(["start", "shutdown"]);
  });

  it("runs the task without the tool when the provider refuses, and tells the worker and main why", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = fetchProvider();
    provider.state.error = "browser_fetch unavailable: obscura is not installed";
    const { pool, execute } = await fixture([report], provider.capability);
    const result = await execute();
    expect(result.details.webFetch).toBeUndefined();
    expect(result.details.webFetchUnavailable).toBe("browser_fetch unavailable: obscura is not installed");
    expect(spawned.mock.calls[0]![0].tools).not.toContain("web_probe");
    expect(spawned.mock.calls[0]![0].extensionFactories).toBeUndefined();
    expect(pool.session("W1").systemPrompt).toContain("browser_fetch unavailable: obscura is not installed");
  });

  it("merges it with the GUI capability and passes the writing role as not read-only", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = fetchProvider({ gui: true });
    const implementReport = tool("report_result", { kind: "implement", summary: "Done", data: { status: "done", reason: "ok", evidence: [] } });
    const { pool, execute } = await fixture([implementReport, implementReport], provider.capability);
    await execute({ role: "implement", gui: true }).catch(() => undefined);
    expect(provider.requests.map(request => [request.capability, request.role, request.readOnly])).toEqual([["gui", "implement", false], ["web-fetch", "implement", false], ["codegraph", "implement", false], ["skillcache", "implement", false], ["session-bus", "implement", false]]);
    const options = spawned.mock.calls[0]![0];
    expect(options.tools).toEqual(expect.arrayContaining(["gui_probe", "web_probe"]));
    expect(options.extensionFactories).toHaveLength(2);
    expect(options.toolTimeoutsMs).toEqual({ gui_probe: 99_000, web_probe: 135_000 });
    const prompt = pool.session("W1").systemPrompt;
    expect(prompt).toContain("GUI-INSTRUCTIONS");
    expect(prompt).toContain("FETCH-INSTRUCTIONS");
  });

  it("keeps a reused worker while the capability is unchanged, and replaces it when it changes or disappears", async () => {
    const provider = fetchProvider();
    const { pool, execute } = await fixture([report, report, report, report], provider.capability);
    await execute();
    expect((await execute({ worker: "W1" })).details.worker).toBe("W1");
    provider.state.key = "fetch-2";
    const changed = await execute({ worker: "W1" });
    expect(changed.details.worker).toBe("W2");
    expect(changed.details.retired).toEqual(["W1"]);
    expect(provider.events).toEqual(["start", "shutdown", "start"]);
    provider.state.error = "browser_fetch unavailable: obscura is not installed";
    const gone = await execute({ worker: "W2" });
    expect(gone.details.worker).toBe("W3");
    expect(gone.details.webFetchUnavailable).toMatch(/obscura is not installed/);
    expect(pool.session("W3").getActiveToolNames()).not.toContain("web_probe");
    expect(provider.events).toEqual(["start", "shutdown", "start", "shutdown"]);
  });
});

describe("web-fetch capability (orche_spawn sub-workers)", () => {
  it("loads a sub-worker's own instance with its own id and role, and ends it with the sub-worker", async () => {
    const provider = fetchProvider();
    const h = await createHarness({ mainSteps: [], orcheSteps: [tool("web_probe", {}), tool("report_result", { kind: "answer", summary: "Read it", data: {} })] });
    open.push({ h, pool: new WorkerPool({ controller: new OrcheController({ agentDir: h.agentDir, createRuntime: async () => h.runtime }), agentDir: h.agentDir }) });
    const run = createSubWorkerRunner({
      orchestrator: "W1", cwd: h.cwd, runtime: h.runtime, route: h.orche.route, routeSource: "orchestrator", thinkingSource: "orchestrator",
      specialistRoute: () => h.orche.route, prompt: worker => worker.request, timeoutMs: 30_000, maxTurns: 5,
      webFetch: planned => webFetchCapability(provider.capability, { cwd: h.cwd, workerId: planned.id, role: planned.role, readOnly: true }),
    });
    const { workers } = planSpawn({ reason: "isolation", workers: [{ name: "web", role: "answer", request: "Read the page" }] }, { nextId: () => "W1.1" });
    const outcome = await run(workers[0]!, workers, new AbortController().signal, () => undefined);
    expect(outcome.status).toBe("done");
    expect(provider.requests).toEqual([{ capability: "web-fetch", cwd: h.cwd, workerId: "W1.1", role: "answer", readOnly: true }]);
    expect(provider.events).toEqual(["start", "shutdown"]);
  });
});

describe("gui capability (direct mode's orche_spawn sub-workers)", () => {
  const runner = (h: Harness, gui?: (worker: { id: string; role: string }) => WorkerCapabilityAnswer) => createSubWorkerRunner({
    orchestrator: "main", cwd: h.cwd, runtime: h.runtime, route: h.orche.route, routeSource: "orchestrator", thinkingSource: "orchestrator",
    specialistRoute: () => h.orche.route, prompt: worker => worker.request, timeoutMs: 30_000, maxTurns: 5,
    ...(gui ? { gui: (planned: { id: string; role: string }) => gui(planned) ?? { error: "gui: true needs the pi-gui package" } } : {}),
  });
  it("loads the provider into a sub-worker that asked for gui: true, asked with its own id and writing role", async () => {
    const provider = guiProvider();
    const h = await createHarness({ mainSteps: [], orcheSteps: [tool("gui_probe", {}), tool("report_result", { kind: "implement", summary: "Clicked it", data: { status: "done" } })] });
    open.push({ h, pool: new WorkerPool({ controller: new OrcheController({ agentDir: h.agentDir, createRuntime: async () => h.runtime }), agentDir: h.agentDir }) });
    const run = runner(h, planned => provider.capability({ capability: "gui", cwd: h.cwd, workerId: planned.id, role: planned.role, readOnly: false }));
    const { workers } = planSpawn({ reason: "isolation", workers: [{ name: "browser", role: "implement", request: "Open the dashboard", files: [], gui: true }] }, { gui: true, nextId: () => "main.1" });
    expect(workers[0]!.gui).toBe(true);
    const outcome = await run(workers[0]!, workers, new AbortController().signal, () => undefined);
    expect(outcome.status).toBe("done");
    expect(provider.requests).toEqual([{ capability: "gui", cwd: h.cwd, workerId: "main.1", role: "implement", readOnly: false }]);
    expect(provider.events).toEqual(["start", "shutdown"]);
  });
  it("asks nothing for sub-workers without gui, fails a gui sub-worker before it starts when nobody provides it, and refuses gui outside direct", async () => {
    const provider = guiProvider();
    const h = await createHarness({ mainSteps: [], orcheSteps: [tool("report_result", { kind: "answer", summary: "Read it", data: {} })] });
    open.push({ h, pool: new WorkerPool({ controller: new OrcheController({ agentDir: h.agentDir, createRuntime: async () => h.runtime }), agentDir: h.agentDir }) });
    const plain = planSpawn({ reason: "isolation", workers: [{ name: "read", role: "answer", request: "Read" }] }, { gui: true, nextId: () => "main.1" }).workers;
    expect(plain[0]!.gui).toBeUndefined();
    expect((await runner(h, planned => provider.capability({ capability: "gui", cwd: h.cwd, workerId: planned.id, role: planned.role }))(plain[0]!, plain, new AbortController().signal, () => undefined)).status).toBe("done");
    expect(provider.requests).toEqual([]);
    const gui = planSpawn({ reason: "isolation", workers: [{ name: "ui", role: "answer", request: "Look", gui: true }] }, { gui: true, nextId: () => "main.2" }).workers;
    const missing = await runner(h)(gui[0]!, gui, new AbortController().signal, () => undefined);
    expect(missing).toMatchObject({ status: "failed", notStarted: true });
    expect(missing.error).toMatch(/^gui: true needs the pi-gui package/);
    const refused = await runner(h, () => ({ error: "desktop unavailable" }))(gui[0]!, gui, new AbortController().signal, () => undefined);
    expect(refused).toMatchObject({ status: "failed", error: "gui: desktop unavailable" });
    expect(() => planSpawn({ reason: "isolation", workers: [{ name: "ui", role: "answer", request: "Look", gui: true }] }, { nextId: () => "W1.1" })).toThrow(/direct mode's own orche_spawn/);
  });
});

/** A stand-in for pi-codegraph: a shared factory object (like Pi's MCP extension for workers) plus its own registration. */
function codeGraphProvider(options: { gui?: boolean } = {}) {
  const events: string[] = [];
  const requests: WorkerCapabilityRequest[] = [];
  const state: { key: string; error?: string } = { key: "cg-1" };
  const shared: ExtensionFactory = pi => {
    pi.on("session_start", () => { events.push("shared:start"); });
    pi.on("session_shutdown", () => { events.push("shared:shutdown"); });
  };
  const own: ExtensionFactory = pi => {
    pi.registerTool({
      name: "mcp__codegraph__codegraph_explore", label: "CodeGraph explore", description: "Explore the code graph", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "graph ok" }], details: undefined }),
    });
  };
  const guiFactory: ExtensionFactory = pi => { pi.registerTool({ name: "gui_probe", label: "GUI", description: "GUI", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "desktop ok" }], details: undefined }) }); };
  const capability = (request: WorkerCapabilityRequest): WorkerCapabilityAnswer => {
    requests.push(request);
    if (request.capability === "gui" && options.gui) return { key: "gui", tools: ["gui_probe"], extensionFactories: [shared, guiFactory] };
    if (request.capability !== "codegraph") return undefined;
    return state.error ? { error: state.error } : { key: state.key, tools: ["mcp__codegraph__codegraph_explore", "mcp__codegraph__codegraph_search"], extensionFactories: [shared, own], instructions: "CODEGRAPH-INSTRUCTIONS", toolTimeoutsMs: { mcp__codegraph__codegraph_explore: 120_000 } };
  };
  return { events, requests, state, capability };
}

describe("codegraph capability (every worker)", () => {
  it("gives every worker, read-only roles included, its own code graph tool with instructions and timeouts", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = codeGraphProvider();
    const { pool, execute } = await fixture([tool("mcp__codegraph__codegraph_explore", {}), answerReport], provider.capability);
    const result = await execute({ role: "answer" });
    expect(result.details.codeGraph).toBe(true);
    expect(provider.requests.filter(request => request.capability === "codegraph")).toEqual([{ capability: "codegraph", cwd: expect.any(String), workerId: "W1", role: "answer", readOnly: true }]);
    const options = spawned.mock.calls[0]![0];
    expect(options.tools).toEqual(expect.arrayContaining(["mcp__codegraph__codegraph_explore", "mcp__codegraph__codegraph_search"]));
    expect(options.toolTimeoutsMs).toEqual({ mcp__codegraph__codegraph_explore: 120_000 });
    const session = pool.session("W1");
    // A listed name the server does not offer (search) is simply absent; the offered one is active and was called.
    expect(session.getActiveToolNames()).toContain("mcp__codegraph__codegraph_explore");
    expect(session.getActiveToolNames()).not.toContain("mcp__codegraph__codegraph_search");
    expect(JSON.stringify(session.messages)).toContain("graph ok");
    expect(session.systemPrompt).toContain("CODEGRAPH-INSTRUCTIONS");
    await pool.dispose();
    expect(provider.events).toEqual(["shared:start", "shared:shutdown"]);
  });

  it("tells the worker and main why it is unavailable, and replaces a reused worker when it becomes available", async () => {
    const provider = codeGraphProvider();
    provider.state.error = "CodeGraph unavailable: no index";
    const { pool, execute } = await fixture([report, report], provider.capability);
    const first = await execute();
    expect(first.details.codeGraph).toBeUndefined();
    expect(first.details.codeGraphUnavailable).toBe("CodeGraph unavailable: no index");
    expect(pool.session("W1").systemPrompt).toContain("CodeGraph unavailable: no index");
    delete provider.state.error;
    const second = await execute({ worker: "W1" });
    expect(second.details.worker).toBe("W2");
    expect(second.details.retired).toEqual(["W1"]);
    expect(second.details.codeGraph).toBe(true);
    expect(pool.session("W2").getActiveToolNames()).toContain("mcp__codegraph__codegraph_explore");
  });

  it("loads a factory that the GUI and code graph providers share once per worker session", async () => {
    const spawned = vi.spyOn(AgentManager.prototype, "spawn");
    const provider = codeGraphProvider({ gui: true });
    const implementReport = tool("report_result", { kind: "implement", summary: "Done", data: { status: "done", reason: "ok", evidence: [] } });
    const { pool, execute } = await fixture([implementReport, implementReport], provider.capability);
    await execute({ role: "implement", gui: true }).catch(() => undefined);
    expect(spawned.mock.calls[0]![0].extensionFactories).toHaveLength(3);
    expect(pool.session("W1").getActiveToolNames()).toEqual(expect.arrayContaining(["gui_probe", "mcp__codegraph__codegraph_explore"]));
    expect(provider.events).toEqual(["shared:start"]);
    await pool.dispose();
    expect(provider.events).toEqual(["shared:start", "shared:shutdown"]);
  });

  it("merges capabilities with factories and tools deduplicated by identity", () => {
    const shared: ExtensionFactory = () => undefined;
    const a: ExtensionFactory = () => undefined;
    const merged = mergeCapabilities([
      { key: "1", tools: ["x", "y"], extensionFactories: [shared, a] }, undefined,
      { key: "2", tools: ["y", "z"], extensionFactories: [shared] },
    ]);
    expect(merged.extensionFactories).toEqual([shared, a]);
    expect(merged.tools).toEqual(["x", "y", "z"]);
  });

  it("gives an orche_spawn sub-worker its own instance with its own id and role", async () => {
    const provider = codeGraphProvider();
    const h = await createHarness({ mainSteps: [], orcheSteps: [tool("mcp__codegraph__codegraph_explore", {}), tool("report_result", { kind: "answer", summary: "Explored", data: {} })] });
    open.push({ h, pool: new WorkerPool({ controller: new OrcheController({ agentDir: h.agentDir, createRuntime: async () => h.runtime }), agentDir: h.agentDir }) });
    const run = createSubWorkerRunner({
      orchestrator: "W1", cwd: h.cwd, runtime: h.runtime, route: h.orche.route, routeSource: "orchestrator", thinkingSource: "orchestrator",
      specialistRoute: () => h.orche.route, prompt: worker => worker.request, timeoutMs: 30_000, maxTurns: 5,
      codeGraph: planned => codeGraphCapability(provider.capability, { cwd: h.cwd, workerId: planned.id, role: planned.role, readOnly: true }),
    });
    const { workers } = planSpawn({ reason: "isolation", workers: [{ name: "graph", role: "answer", request: "Explore the graph" }] }, { nextId: () => "W1.1" });
    const outcome = await run(workers[0]!, workers, new AbortController().signal, () => undefined);
    expect(outcome.status).toBe("done");
    expect(provider.requests).toEqual([{ capability: "codegraph", cwd: h.cwd, workerId: "W1.1", role: "answer", readOnly: true }]);
    expect(provider.events).toEqual(["shared:start", "shared:shutdown"]);
  });
});

describe("skillcache capability (workers and worker reconfiguration)", () => {
  it("loads an opt-in factory without new tools and retires a worker if the capability disappears", async () => {
    const events: string[] = [];
    const state = { enabled: true };
    const factory: ExtensionFactory = pi => {
      pi.on("session_start", () => { events.push("start"); });
      pi.on("session_shutdown", () => { events.push("shutdown"); });
    };
    const capability = (request: WorkerCapabilityRequest): WorkerCapabilityAnswer =>
      request.capability === "skillcache" && state.enabled
        ? { key: "skillcache-v1", tools: [], extensionFactories: [factory], instructions: "READONLY-CACHE" }
        : undefined;
    const { pool, execute } = await fixture([report, report, report], capability);
    await execute();
    expect(pool.session("W1").systemPrompt).toContain("READONLY-CACHE");
    expect(events).toEqual(["start"]);
    await execute({ worker: "W1" });
    expect(events).toEqual(["start"]);
    state.enabled = false;
    const switched = await execute({ worker: "W1" });
    expect(switched.details.worker).toBe("W2");
    expect(switched.details.retired).toEqual(["W1"]);
    expect(events).toEqual(["start", "shutdown"]);
  });
  it("provides an isolated sub-worker factory with no extra tools", async () => {
    const events: string[] = [];
    const provider = (request: WorkerCapabilityRequest): WorkerCapabilityAnswer => request.capability === "skillcache"
      ? { key: "skillcache-v1", tools: [], extensionFactories: [pi => { pi.on("session_start", () => { events.push("start"); }); }] }
      : undefined;
    const h = await createHarness({ mainSteps: [], orcheSteps: [tool("report_result", { kind: "answer", summary: "Done", data: {} })] });
    open.push({ h, pool: new WorkerPool({ controller: new OrcheController({ agentDir: h.agentDir, createRuntime: async () => h.runtime }), agentDir: h.agentDir }) });
    const run = createSubWorkerRunner({
      orchestrator: "W1", cwd: h.cwd, runtime: h.runtime, route: h.orche.route, routeSource: "orchestrator", thinkingSource: "orchestrator",
      specialistRoute: () => h.orche.route, prompt: worker => worker.request, timeoutMs: 30_000, maxTurns: 5,
      skillCache: planned => skillCacheCapability(provider, { cwd: h.cwd, workerId: planned.id, role: planned.role, readOnly: true }),
    });
    const { workers } = planSpawn({ reason: "isolation", workers: [{ name: "cache", role: "answer", request: "Read cached data" }] }, { nextId: () => "W1.1" });
    const outcome = await run(workers[0]!, workers, new AbortController().signal, () => undefined);
    expect(outcome.status).toBe("done");
    expect(events).toEqual(["start"]);
  });
});
