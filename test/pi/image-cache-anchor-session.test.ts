import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createOrcheExtension } from "../../src/extension/index.js";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createSession } from "../../src/pi/session-factory.js";
import { IMAGE_CONTEXT_LIMITS, OMITTED_TOOL_IMAGE } from "../../src/pi/image-context.js";

const roots: string[] = [], servers: Server[] = [], sessions: AgentSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) { await session.abort(); session.dispose(); }
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=";
const sse = (frames: Record<string, unknown>[]) => frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
const reply = (n: number, done: boolean) => sse([
  { type: "message_start", message: { id: `m${n}`, type: "message", role: "assistant", model: "test-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: done ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${n}`, name: "observe", input: {} } },
  { type: "content_block_delta", index: 0, delta: done ? { type: "text_delta", text: "done" } : { type: "input_json_delta", partial_json: "{}" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: done ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]);
const LIMIT_ERROR = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "A maximum of 4 blocks with cache_control may be provided. Found 5." } });

type Block = { type: string; tool_use_id?: string; cache_control?: unknown; content?: unknown };
type Body = { system?: Block[]; tools?: Block[]; messages: { role: string; content: Block[] | string }[] };
/** Wire blocks in prompt order without markers (markers move; the cached content must not). */
const blocks = (body: Body) => body.messages.flatMap(m => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).map(b => JSON.stringify({ role: m.role, ...b, cache_control: undefined })));
const markers = (body: Body) => [...(body.system ?? []), ...(body.tools ?? []), ...body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])].filter(b => b.cache_control).length;
/** Position of the anchor: a marked block before the last message (Pi marks only the last message's last block). */
const anchorAt = (body: Body) => {
  let position = 0;
  for (const [index, message] of body.messages.entries()) for (const block of Array.isArray(message.content) ? message.content : [{} as Block]) {
    if (block.cache_control && index < body.messages.length - 1) return position;
    position++;
  }
  return undefined;
};

async function setup(script: { status?: number; body: string }[], target: "main" | "worker", imageEvery = 1) {
  const root = await mkdtemp(join(tmpdir(), "orche-cache-anchor-")); roots.push(root);
  const bodies: Body[] = [];
  let calls = 0;
  const server = createServer(async (request, response) => {
    let text = ""; for await (const chunk of request) text += chunk;
    bodies.push(JSON.parse(text));
    const next = script[bodies.length - 1] ?? { status: 400, body: '{"type":"error","error":{"type":"invalid_request_error","message":"unexpected request"}}' };
    response.writeHead(next.status ?? 200, { "Content-Type": next.status ? "application/json" : "text/event-stream" });
    response.end(next.body);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const modelsPath = join(root, "models.json");
  await writeFile(modelsPath, JSON.stringify({ providers: { anthropic: {
    baseUrl: `http://127.0.0.1:${address.port}`, api: "anthropic-messages", apiKey: "test-only",
    models: [{ id: "test-model", input: ["text", "image"], contextWindow: 200_000, maxTokens: 256 }],
  } } }));
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath, refreshOnCreate: false });
  const retry = { enabled: false, maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 1, provider: { maxRetries: 0, maxRetryDelayMs: 1 } };
  const customTools: ToolDefinition[] = [{ name: "observe", label: "observe", description: "Screenshot", parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "screen" }, ...(calls++ % imageEvery === 0 ? [{ type: "image" as const, data: png, mimeType: "image/png" }] : [])], details: undefined }) }];
  let session: AgentSession;
  if (target === "worker") {
    session = await createSession({
      cwd: root, modelRuntime: runtime, route: { role: "test", model: "anthropic/test-model" }, instructions: "Observe until done.", tools: ["observe"], retry, customTools,
    });
  } else {
    await writeFile(join(root, "orche.config.json"), JSON.stringify({ mainMode: "direct", routes: {}, default: { model: "anthropic/test-model" } }));
    const settingsManager = SettingsManager.inMemory({ retry, compaction: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [createOrcheExtension({ agentDir: root, inheritProviders: false })] });
    await resourceLoader.reload();
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model: runtime.getModel("anthropic", "test-model")!,
      settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(root), customTools }));
    await session.bindExtensions({});
  }
  sessions.push(session);
  return { session, bodies };
}

describe.each(["main", "worker"] as const)("image cache anchor on %s requests through Pi's Anthropic transport (loopback)", target => {
  it("anchors before the oldest kept screenshot, so every prune leaves the cached prefix up to the previous anchor unchanged", async () => {
    const turns = IMAGE_CONTEXT_LIMITS.maxImages * 2 + 2;
    const { session, bodies } = await setup(Array.from({ length: turns + 1 }, (_, n) => ({ body: reply(n, n === turns) })), target);
    await session.prompt("Observe the screen repeatedly");
    expect(bodies).toHaveLength(turns + 1);
    let prunes = 0;
    bodies.forEach((body, n) => {
      expect(markers(body)).toBeLessThanOrEqual(4);
      // Request n carries n screenshots. Before the first prune the oldest kept one is the first result (nothing before it
      // to anchor); from the first prune on there is always a result before the oldest kept one.
      expect(anchorAt(body) !== undefined).toBe(n > IMAGE_CONTEXT_LIMITS.maxImages);
      if (n === 0) return;
      const before = blocks(bodies[n - 1]!), after = blocks(body);
      let common = 0;
      while (common < before.length && before[common] === after[common]) common++;
      if (common < before.length) {
        prunes++;
        expect(JSON.stringify(body)).toContain(OMITTED_TOOL_IMAGE);
        const previousAnchor = anchorAt(bodies[n - 1]!);
        if (previousAnchor !== undefined) expect(common).toBeGreaterThan(previousAnchor);
      }
    });
    expect(prunes).toBe(2);
  });

  it("stops anchoring in the session after the provider rejects the marker budget", async () => {
    const failing = IMAGE_CONTEXT_LIMITS.maxImages + 2;
    const script = [...Array.from({ length: failing }, (_, n) => ({ body: reply(n, false) })), { status: 400, body: LIMIT_ERROR }, { body: reply(failing + 1, false) }, { body: reply(failing + 2, true) }];
    const { session, bodies } = await setup(script, target);
    await session.prompt("Observe").catch(() => undefined);
    expect(bodies).toHaveLength(failing + 1);
    expect(anchorAt(bodies[failing]!)).toBeDefined();
    expect(anchorAt(bodies[failing - 1]!)).toBeDefined();
    await session.prompt("Continue");
    expect(bodies).toHaveLength(failing + 3);
    for (const body of bodies.slice(failing + 1)) { expect(anchorAt(body)).toBeUndefined(); expect(markers(body)).toBeGreaterThan(0); }
  });

  it("marks A_k on the prune request and A_{k+1} after it when the anchor moves more than 20 wire messages", async () => {
    // A screenshot every 4th call: the anchor moves by 4 × (max − keep) turns per prune; prunes at the 21st and 37th image.
    const { maxImages, keepImages } = IMAGE_CONTEXT_LIMITS;
    const turns = 4 * (maxImages + (maxImages - keepImages) + 1) + 2;
    const { session, bodies } = await setup(Array.from({ length: turns + 1 }, (_, n) => ({ body: reply(n, n === turns) })), target, 4);
    await session.prompt("Observe the screen repeatedly");
    expect(bodies).toHaveLength(turns + 1);
    /** Anchor markers (blocks marked before the last message) with their wire position. */
    const marks = (body: Body) => body.messages.flatMap((message, m) => m === body.messages.length - 1 || !Array.isArray(message.content) ? [] :
      message.content.flatMap((block, b) => block.cache_control ? [{ m, b, id: block.tool_use_id, last: b === (message.content as Block[]).length - 1, next: body.messages[m + 1]?.role }] : []));
    const prefix = (body: Body, end: number) => blocks({ messages: body.messages.slice(0, end + 1) }).join("\n");
    let handoffs = 0;
    bodies.forEach((body, n) => {
      expect(markers(body)).toBeLessThanOrEqual(4);
      expect(marks(body).length).toBeLessThanOrEqual(1);
      for (const mark of marks(body)) expect(mark).toMatchObject({ last: true, next: "assistant" });
      const [before] = n ? marks(bodies[n - 1]!) : [], [now] = marks(body);
      if (!before || !now || JSON.stringify(body).split(OMITTED_TOOL_IMAGE).length === JSON.stringify(bodies[n - 1]).split(OMITTED_TOOL_IMAGE).length) return;
      // A prune request after an anchored one: same A_k block, unchanged wire prefix through it; the next request marks A_{k+1}.
      expect(now).toEqual(before);
      expect(prefix(body, now.m)).toBe(prefix(bodies[n - 1]!, before.m));
      const [next] = marks(bodies[n + 1]!);
      expect(next!.m - now.m).toBeGreaterThan(20);
      expect(next!.id).not.toBe(now.id);
      for (const later of bodies.slice(n + 1, n + 4)) expect(marks(later)[0]).toEqual(next);
      handoffs++;
    });
    expect(handoffs).toBe(1);
  });
});
