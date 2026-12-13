import { afterEach, describe, expect, it, vi } from "vitest";
import { readdir } from "node:fs/promises";
import { fauxAssistantMessage as reply, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { applyDefaultBashTimeout, DEFAULT_BASH_TIMEOUT, DEFAULT_DIRECT, defaultTimeoutNote, isBashTimeout, parseBashTimeoutConfig, parseDirectConfig } from "../../src/extension/direct.js";
import { blockedTools, LEAN_DIRECT_OFF } from "../../src/extension/mode.js";
import { OMITTED_TOOL_IMAGE } from "../../src/pi/image-context.js";
import { createHarness, tool, type Harness } from "./harness.js";

const open: Harness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.dispose();
});
async function harness(...args: Parameters<typeof createHarness>): Promise<Harness> {
  const created = await createHarness(...args);
  open.push(created);
  return created;
}
const toolResults = (h: Harness) => h.session.messages.filter(message => message.role === "toolResult");
const textOf = (message: unknown) => JSON.stringify(message);

describe("direct settings (orche.config.json direct, bashTimeout)", () => {
  it("defaults to lean tools, Pi's native read/edit and a 120 s main bash timeout", () => {
    expect(DEFAULT_DIRECT).toEqual({ tools: "lean", readEdit: "native" });
    expect(DEFAULT_BASH_TIMEOUT).toEqual({ enabled: true, seconds: 120 });
    expect(parseDirectConfig({})).toEqual(DEFAULT_DIRECT);
    expect(parseDirectConfig({ tools: "full", readEdit: "anchored" })).toEqual({ tools: "full", readEdit: "anchored" });
    expect(parseBashTimeoutConfig({})).toEqual(DEFAULT_BASH_TIMEOUT);
    expect(parseBashTimeoutConfig({ enabled: false, seconds: 30 })).toEqual({ enabled: false, seconds: 30 });
  });

  it("rejects unknown fields and invalid values", () => {
    expect(() => parseDirectConfig([])).toThrow("config.direct: expected object");
    expect(() => parseDirectConfig({ tool: "lean" })).toThrow("unknown field tool");
    expect(() => parseDirectConfig({ tools: "slim" })).toThrow('config.direct.tools: expected "lean" or "full"');
    expect(() => parseDirectConfig({ readEdit: "hashline" })).toThrow('config.direct.readEdit: expected "native" or "anchored"');
    expect(() => parseBashTimeoutConfig(120)).toThrow("config.bashTimeout: expected object");
    expect(() => parseBashTimeoutConfig({ timeoutMs: 1 })).toThrow("unknown field timeoutMs");
    for (const seconds of [0, -1, 1.5, "120", 86_401]) expect(() => parseBashTimeoutConfig({ seconds })).toThrow("config.bashTimeout.seconds");
    expect(() => parseBashTimeoutConfig({ enabled: "yes" })).toThrow("config.bashTimeout.enabled: expected boolean");
  });

  it("lean direct switches off exactly the five unused schemas; full keeps them; delegating modes never carry orche_spawn/context_prune", () => {
    expect(LEAN_DIRECT_OFF).toEqual(["find", "ls", "ast_search", "ast_rewrite", "diagnostics"]);
    expect(blockedTools("direct")).toEqual(["orche_task", "orche_task_status", "orche_task_message", "orche_task_attach", ...LEAN_DIRECT_OFF]);
    expect(blockedTools("direct", "full")).toEqual(["orche_task", "orche_task_status", "orche_task_message", "orche_task_attach"]);
    for (const mode of ["single", "ultra", "mdsd"] as const) for (const tools of ["lean", "full"] as const) expect(blockedTools(mode, tools)).toEqual(["edit", "write", "ast_rewrite", "orche_spawn", "context_prune"]);
    // single.spawn off and mainCompaction.direct "api": direct carries neither orche_spawn nor context_prune.
    expect(blockedTools("direct", { spawn: false, modelContext: false })).toEqual(["orche_task", "orche_task_status", "orche_task_message", "orche_task_attach", ...LEAN_DIRECT_OFF, "orche_spawn", "context_prune"]);
  });

  it("fills only a missing bash timeout and keeps the model's own", () => {
    const input: Record<string, unknown> = { command: "npm test" };
    expect(applyDefaultBashTimeout("bash", input, DEFAULT_BASH_TIMEOUT)).toBe(120);
    expect(input).toEqual({ command: "npm test", timeout: 120 });
    for (const timeout of [600, 5, 0, -3]) {
      const given: Record<string, unknown> = { command: "x", timeout };
      expect(applyDefaultBashTimeout("bash", given, DEFAULT_BASH_TIMEOUT)).toBeUndefined();
      expect(given.timeout).toBe(timeout);
    }
    const other: Record<string, unknown> = { command: "x" };
    expect(applyDefaultBashTimeout("powershell", other, DEFAULT_BASH_TIMEOUT)).toBeUndefined();
    expect(applyDefaultBashTimeout("bash", other, { enabled: false, seconds: 5 })).toBeUndefined();
    expect(other).toEqual({ command: "x" });
  });

  it("recognises Pi bash's timeout error only", () => {
    expect(isBashTimeout([{ type: "text", text: "partial\n\nCommand timed out after 120 seconds" }], true)).toBe(true);
    expect(isBashTimeout([{ type: "text", text: "Command timed out after 120 seconds" }], false)).toBe(false);
    expect(isBashTimeout([{ type: "text", text: "Command exited with code 1" }], true)).toBe(false);
    expect(defaultTimeoutNote(120)).toContain("default of 120 s");
  });
});

describe("main's default bash timeout in a real Pi session", () => {
  it("cache_warming_decision: Pi's stop becomes warm while main's own bash runs (no orche job in direct mode), and stands again afterwards or with warming off", async () => {
    for (const warming of [true, false]) {
      const h = await harness({ mainSteps: [tool("bash", { command: "sleep 3; echo done", timeout: 30 }), reply("ok")], orcheSteps: [], mainMode: "direct", mainCache: { warming, keepalive: false } });
      const decide = () => h.session.extensionRunner.emitCacheWarmingDecision({ type: "cache_warming_decision", warmCost: 0, missCost: 0, continuationProbability: 1, action: "stop" });
      expect(await decide()).toBe("stop");
      let running = false;
      h.session.subscribe(event => { if (event.type === "tool_execution_start") running = true; });
      const run = h.session.prompt("run it");
      await vi.waitFor(() => expect(running).toBe(true), { timeout: 10_000 });
      expect(await decide()).toBe(warming ? "warm" : "stop");
      await run;
      expect(textOf(toolResults(h)[0])).toContain("done");
      expect(await decide()).toBe("stop");
    }
  }, 30_000);

  it("keepalive: while main's own tool call runs, the keeper replays main's last request with one output token (configured interval) and records its usage", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const holdExtension: ExtensionFactory = pi => {
      pi.registerTool({ name: "hold", label: "hold", description: "Wait", parameters: Type.Object({}), execute: async () => { await held; return { content: [{ type: "text", text: "held" }], details: {} }; } });
    };
    const warms: { maxTokens?: number; messages: number }[] = [];
    const warm: FauxResponseStep = (context, options) => { warms.push({ maxTokens: options?.maxTokens, messages: context.messages.filter(message => message.role !== "system").length }); return reply("w"); };
    const h = await harness({ mainSteps: [tool("hold", {}), warm, reply("done")], orcheSteps: [], mainMode: "direct", extraExtensions: [holdExtension], mainCache: { keepalive: 0.01 } });
    const run = h.session.prompt("wait");
    await vi.waitFor(() => expect(warms).toHaveLength(1), { timeout: 10_000 });
    release();
    await run;
    expect(h.session.getLastAssistantText()).toBe("done");
    // The replay is the request that called hold (the user prompt only), capped at one token.
    expect(warms[0]).toEqual({ maxTokens: 1, messages: 1 });
    const usage = h.session.sessionManager.getEntries().filter(entry => entry.type === "usage");
    expect(usage).toMatchObject([{ kind: "cache_warm", note: "orche keepalive" }]);
  }, 30_000);

  it("a bash call without timeout is stopped at the configured default and says how to lift it", async () => {
    const h = await harness({ mainSteps: [tool("bash", { command: "sleep 20; echo unreached" }), reply("ok")], orcheSteps: [], mainMode: "direct", bashTimeout: { seconds: 1 } });
    const started = Date.now();
    await h.session.prompt("run it");
    expect(Date.now() - started).toBeLessThan(15_000);
    const [result] = toolResults(h);
    expect(result!.isError).toBe(true);
    expect(textOf(result)).toContain("Command timed out after 1 seconds");
    expect(textOf(result)).toContain("default of 1 s applied (bashTimeout in orche.config.json)");
    expect(textOf(result)).not.toContain("unreached");
  }, 30_000);

  it("an explicit timeout from the model is honoured over the default", async () => {
    const h = await harness({ mainSteps: [tool("bash", { command: "sleep 2; echo finished", timeout: 30 }), reply("ok")], orcheSteps: [], mainMode: "direct", bashTimeout: { seconds: 1 } });
    await h.session.prompt("run it");
    const [result] = toolResults(h);
    expect(result!.isError).toBe(false);
    expect(textOf(result)).toContain("finished");
  }, 30_000);

  it("applies in the delegating modes too, and enabled: false restores Pi's unbounded bash", async () => {
    // single main may only inspect: `tail -f` passes its shell allowlist and never ends on its own.
    const single = await harness({ mainSteps: [tool("bash", { command: "tail -f greeting.txt" }), reply("ok")], orcheSteps: [], mainMode: "single", bashTimeout: { seconds: 1 } });
    await single.session.prompt("run it");
    expect(textOf(toolResults(single)[0])).toContain("Command timed out after 1 seconds");
    const off = await harness({ mainSteps: [tool("bash", { command: "sleep 2; echo finished" }), reply("ok")], orcheSteps: [], mainMode: "direct", bashTimeout: { enabled: false, seconds: 1 } });
    await off.session.prompt("run it");
    expect(textOf(toolResults(off)[0])).toContain("finished");
  }, 30_000);

  it("Jev's review still decides first: a refused command never runs and gets no timeout", async () => {
    const h = await harness({ mainSteps: [tool("bash", { command: "touch made.txt && sleep 20" }), reply("ok")], orcheSteps: [], mainMode: "direct", bashTimeout: { seconds: 1 } });
    h.classifier.answer = () => "no";
    await h.session.prompt("run it");
    expect(h.classifier.calls.length).toBeGreaterThan(0);
    expect(textOf(h.classifier.calls[0]!.context)).not.toContain("timeout");
    const [result] = toolResults(h);
    expect(result!.isError).toBe(true);
    expect(textOf(result)).not.toContain("timed out");
    expect(await readdir(h.cwd)).not.toContain("made.txt");
  }, 30_000);

  it("a reviewed and approved command runs with the default, and Esc still aborts it at once", async () => {
    let release!: () => void;
    const h = await harness({ mainSteps: [tool("bash", { command: "touch made.txt && sleep 30" }), reply("ok")], orcheSteps: [], mainMode: "direct", bashTimeout: { seconds: 60 } });
    h.session.subscribe(event => { if (event.type === "tool_execution_start") setTimeout(() => release(), 300); });
    const aborted = new Promise<void>(resolve => { release = resolve; }).then(() => h.session.abort());
    const started = Date.now();
    await h.session.prompt("run it");
    await aborted;
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await readdir(h.cwd)).toContain("made.txt");
    expect(h.classifier.calls.length).toBeGreaterThan(0);
  }, 30_000);

  it("output-filter: long output of a defaulted bash call is still spilled to an artifact", async () => {
    let toolText = "";
    const h = await harness({
      mainSteps: [tool("bash", { command: "seq 1 6000" }), context => { toolText = textOf(context.messages.findLast(message => message.role === "toolResult")); return reply("ok"); }],
      orcheSteps: [], mainMode: "direct",
    });
    await h.session.prompt("count");
    expect(toolText).toContain(".orche/artifacts/");
    expect(toolText).not.toContain("default of");
  }, 30_000);
});

/** A stand-in for a screenshot tool: each call returns one small PNG. */
const snapExtension: ExtensionFactory = pi => {
  pi.registerTool({
    name: "snap", label: "snap", description: "Take a screenshot", parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "screenshot" }, { type: "image", data: "iVBORw0KGgo=".padEnd(400, "A"), mimeType: "image/png" }], details: {} }),
  });
};

describe("main's image context in direct mode", () => {
  it("drops older tool images from the request in batches; the newest images and the transcript stay", async () => {
    const seen: string[][] = [];
    const capture = (next: () => ReturnType<typeof reply>): FauxResponseStep => context => {
      seen.push(context.messages.filter(message => message.role === "toolResult").map(message => textOf(message)));
      return next();
    };
    const h = await harness({
      mainSteps: [...Array.from({ length: 21 }, () => capture(() => tool("snap", {}))), capture(() => reply("done"))],
      orcheSteps: [], mainMode: "direct", extraExtensions: [snapExtension],
    });
    await h.session.prompt("take screenshots");
    const last = seen.at(-1)!;
    expect(last).toHaveLength(21);
    // The faux API is not Anthropic Messages (no cache anchor), so the ceiling is 20 (UNANCHORED_IMAGE_CONTEXT_LIMITS):
    // 21 images exceed it, the request keeps the newest four, the older 17 carry the note.
    expect(last.filter(text => text.includes(OMITTED_TOOL_IMAGE))).toHaveLength(17);
    expect(last.slice(17).every(text => text.includes("image/png"))).toBe(true);
    // Below the ceiling nothing was touched (20 images in the request before the 21st).
    expect(seen.at(-2)!.every(text => text.includes("image/png"))).toBe(true);
    // The transcript keeps every image.
    expect(toolResults(h).every(message => textOf(message).includes("image/png"))).toBe(true);
  }, 30_000);
});
