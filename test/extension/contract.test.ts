import { describe, expect, it } from "vitest";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { delegationRules } from "../../src/extension/mode.js";
import { assignmentPrompt } from "../../src/extension/workers.js";
import { createHarness, tool } from "./harness.js";

const trigger = "plausible readings differ materially in external behavior or a required interface lacks exact names";
const example = "a distinguishing input → expected output or example call";

describe("targeted contract clarification", () => {
  it.each([false, true])("direct (spawn %s) checks the contract itself without the single workflow", async spawn => {
    let rules = "";
    const h = await createHarness({
      mainMode: "direct", single: { spawn }, orcheSteps: [],
      mainSteps: [context => {
        rules = JSON.stringify(context.messages.find(message => message.role === "system"));
        return reply("For an empty list, should first([]) return null or throw?");
      }],
    });
    try { await h.session.prompt("Implement first(list) for the public API."); }
    finally { await h.dispose(); }
    expect(rules).toContain(`Before dependent edits, if ${trigger}, check the request, authoritative docs and consumers`);
    expect(rules).toContain(example);
    expect(rules).toContain("Ask one focused question with options only for user decisions, not routine work or free design choices");
    expect(rules).toContain("Unattended or told not to ask, state a safe assumption or blocker. Never assume permission");
    expect(rules).toContain("Turn the agreed example into a regression test");
    expect(rules).not.toMatch(/orche_task|report_result|data\.unresolved|checklist|SAME worker|task_plan/);
    expect(rules.includes("orche_spawn")).toBe(spawn);
  });

  it.each(["single", "ultra", "mdsd"] as const)("%s: main captures observable intent, the implement worker investigates before edits", mainMode => {
    const main = delegationRules(mainMode);
    const worker = assignmentPrompt({ role: "implement", request: "R1: Match the client API.", mainMode, orchestrate: true }, []);
    for (const prompt of [main, worker]) {
      expect(prompt).toContain(trigger);
      expect(prompt).toContain(example);
      expect(prompt).toContain("free design choices");
      expect(prompt).toContain("Never assume permission");
      expect(prompt).toContain("regression test");
    }
    expect(main).toContain("Leave deeper investigation to the worker before dependent edits");
    expect(main).toContain("Ask one focused question with options only if the user must decide");
    expect(main).toContain("pass the no-questions constraint to the worker");
    expect(worker).toContain("Before dependent edits (including delegated edits)");
    expect(worker).toContain("If the assignment is unattended or forbids questions, proceed on a safe, stated assumption where possible");
    expect(worker).toContain("Turn the agreed example into a regression test");
  });

  it("does not add the implement workflow to other roles or standalone implement assignments", () => {
    for (const role of ["answer", "explore", "verify", "video", "game-asset"] as const) {
      expect(assignmentPrompt({ role, request: "x", mainMode: "single" }, [])).not.toContain(trigger);
    }
    expect(assignmentPrompt({ role: "implement", request: "x" }, [])).not.toContain(trigger);
  });

  // Script the model decisions; exercise prompt delivery, the actual blocked report and a live follow-up, not model quality.
  it("single passes a concrete blocker to main, then the same worker tests the user's chosen call", async () => {
    const request = "Expose our greeting under the export name required by the external client.";
    const question = "Which call must return 'hello world': greet() or getGreeting()?";
    const answer = "Use getGreeting().";
    const check = "node --test greeting.test.cjs";
    const files: [string, string] = ["greeting.cjs", "greeting.test.cjs"];
    const h = await createHarness({
      mainMode: "single", mode: "tui", single: { ledger: true },
      mainSteps: [
        context => {
          expect(JSON.stringify(context.messages.find(message => message.role === "system"))).toContain("relay the worker's question, example and options");
          return tool("orche_task", { role: "implement", request: `R1: ${request}\nOriginal request\n${request}`, files, wait: true });
        },
        reply(question),
        tool("orche_task", { worker: "W1", task: "T1", role: "implement", request: `R1: getGreeting() → hello world\nOriginal request\n${answer}`, files, wait: true }),
        reply("Implemented and tested."),
      ],
      orcheSteps: [
        context => {
          expect(JSON.stringify(context.messages)).toContain("leave dependent work untouched");
          return tool("read", { path: "greeting.txt" });
        },
        tool("report_result", { kind: "implement", summary: "Missing client's export name.", data: {
          status: "blocked", reason: question, unresolved: ["R1: required export name"],
          checklist: [{ id: "R1", status: "unmet", evidence: "greeting.txt:1 only specifies the text" }],
        } }),
        context => {
          expect(JSON.stringify(context.messages.findLast(message => message.role === "user"))).toContain("R1: getGreeting() → hello world");
          return tool("write", { path: files[0], content: 'exports.getGreeting = () => "hello world";' });
        },
        tool("write", { path: files[1], content: `require('node:test')('client call', () => require('node:assert/strict').equal(require('./greeting.cjs').getGreeting(), 'hello world'));` }),
        tool("bash", { command: check }),
        context => {
          expect(JSON.stringify(context.messages.findLast(message => message.role === "toolResult"))).toContain("pass 1");
          return tool("report_result", { kind: "implement", summary: "Tested client call.", data: {
            status: "done", checklist: [{ id: "R1", status: "met", evidence: "greeting.test.cjs:1 passed", verifiedBy: check }],
          } });
        },
      ],
    });
    const results = () => h.session.messages.filter(message => message.role === "toolResult" && message.toolName === "orche_task");
    try {
      await h.session.prompt(request);
      expect(results()).toHaveLength(1);
      expect(results()[0]).toMatchObject({ isError: false, details: { worker: "W1", task: "T1", status: "blocked", changes: [], checklist: [{ id: "R1", status: "unmet" }] } });
      expect(JSON.stringify(results()[0])).toContain(question);
      expect(JSON.stringify(results()[0])).toContain("R1: required export name");
      await h.session.prompt(answer);
      expect(results()).toHaveLength(2);
      expect(results()[1]).toMatchObject({ isError: false, details: { worker: "W1", task: "T1", status: "done", checklist: [{ id: "R1", status: "met" }], verification: [{ id: "R1", status: "linked", ref: "T3" }] } });
    } finally { await h.dispose(); }
  }, 30_000);
});
