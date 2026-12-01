/**
 * Main's prompt prefix across a run boundary after an orche_task (the shape of the 2026-12-01 kimchi session, docs/main-cache.md
 * "Cross-run boundary"): run 1 delegates with an attached orche_task, gets the job's result and answers; the user's next prompt
 * starts run 2. The first request of run 2 must repeat every message of run 1's last request unchanged, at the Pi context level
 * and as serialized for an OpenAI Chat Completions gateway without mid-conversation system messages (CLIProxyAPI, which folds any
 * later system message into the leading one): then a provider cache miss at that boundary is not caused by pi-orche's hooks
 * (`before_agent_start` section, `context_with_system`, `context`). Models are faux providers; the Pi session is real.
 */
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage as reply, type Context } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { createHarness, tool, type Harness } from "./harness.js";

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.dispose();
});

type Messages = Context["messages"];
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** Wire messages as pi-ai's Chat Completions client sends them to a gateway like CLIProxyAPI (no mid-conversation system messages). */
const wire = (h: Harness, messages: Messages) => {
  const model = h.main.faux.getModel();
  const gateway = { ...model, api: "openai-completions", provider: "cliproxyapi", reasoning: true } as unknown as Parameters<typeof convertMessages>[0];
  return plain(convertMessages(gateway, { messages } as unknown as Parameters<typeof convertMessages>[1], { supportsMidConvoSystemMessages: false } as Parameters<typeof convertMessages>[2]));
};

describe("main's prompt prefix across a run boundary after orche_task", () => {
  it("the first request of the next user prompt repeats run 1's last request unchanged, in Pi's context and on the wire", async () => {
    const contexts: Messages[] = [];
    const h = await createHarness({
      mode: "tui", mainMode: "single", single: { spawn: false },
      mainSteps: [
        context => { contexts.push(plain(context.messages)); return tool("orche_task", { role: "explore", request: "Inspect greeting.txt" }); },
        context => { contexts.push(plain(context.messages)); return reply("Worker inspected greeting.txt: hello world"); },
        context => { contexts.push(plain(context.messages)); return reply("Follow-up applied"); },
      ],
      orcheSteps: [tool("report_result", { kind: "explore", summary: "Inspected greeting.txt: hello world" })],
    });
    open.push(h);
    await h.session.prompt("Inspect greeting.txt through a worker");
    await h.session.agent.waitForIdle();
    await h.session.prompt("1-A, 2-B, 3-A");
    await h.session.agent.waitForIdle();

    expect(contexts).toHaveLength(3);
    const [, lastOfRun1, firstOfRun2] = contexts as [Messages, Messages, Messages];
    // Run 1's last request carried the orche_task result; run 2 adds only run 1's answer and the new prompt.
    expect(lastOfRun1.at(-1)).toMatchObject({ role: "toolResult", toolName: "orche_task" });
    expect(firstOfRun2.slice(0, lastOfRun1.length)).toEqual(lastOfRun1);
    expect(firstOfRun2.slice(lastOfRun1.length).map(message => message.role)).toEqual(["assistant", "user"]);
    // No request-local system message (a changed orche-delegation section) is added at the boundary: it would be folded into the
    // leading system message on CLIProxyAPI and change the whole prefix.
    expect(firstOfRun2.filter(message => message.role === "system")).toEqual(lastOfRun1.filter(message => message.role === "system"));

    const before = wire(h, lastOfRun1);
    const after = wire(h, firstOfRun2);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map(message => (message as { role: string }).role)).toEqual(["assistant", "user"]);
  });
});
