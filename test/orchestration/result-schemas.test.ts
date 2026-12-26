import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { recordToolCall, resetEvidence } from "../../src/pi/tool-evidence.js";
import { answerResultSchema, checklistLinks, checklistSchema, implementResultSchema, orchestrationResultSchemas, requirementIds, requiredChecklistError } from "../../src/orchestration/result-schemas.js";

describe.each(["game-asset", "video"])("%s result schema", kind => {
  const contract = orchestrationResultSchemas[kind]!;
  const output = { path: "assets/deliverable.svg", type: "image/svg+xml", spec: "32x32 SVG icon" };

  it("accepts complete and blocked reports", () => {
    expect(contract.optional).not.toBe(true);
    expect(Value.Check(contract.schema, { status: "done", outputs: [output], evidence: ["validated output"] })).toBe(true);
    expect(Value.Check(contract.schema, { status: "blocked", reason: "ffmpeg unavailable", outputs: [], evidence: ["command -v ffmpeg: not found"] })).toBe(true);
  });

  it.each([
    undefined,
    {},
    { status: "done" },
    { outputs: [] },
    { status: "unknown", outputs: [] },
    { status: "done", reason: 42, outputs: [] },
    { status: "done", outputs: "asset.png" },
    { status: "done", outputs: [{ path: "asset.png", type: "image/png" }] },
    { status: "done", outputs: [{ ...output, path: "" }] },
    { status: "done", outputs: [{ ...output, type: 42 }] },
    { status: "done", outputs: [{ ...output, spec: {} }] },
  ])("rejects malformed data %j", data => {
    expect(Value.Check(contract.schema, data)).toBe(false);
  });
});

describe("implement/answer checklist contract", () => {
  const checklist = [{ id: "R1", status: "met", evidence: "test: passed" }];
  it.each([implementResultSchema, answerResultSchema])("accepts optional and valid checklists", schema => {
    expect(Value.Check(schema, {})).toBe(true);
    expect(Value.Check(schema, { checklist })).toBe(true);
  });
  it.each([
    [{ id: "R1", status: "unknown", evidence: "x" }],
    [{ id: "R0", status: "met", evidence: "x" }],
    [{ id: "R2", status: "met", evidence: "" }],
    [{ id: "R2", status: "unmet" }],
    "R1",
  ].map(value => [value]))("rejects malformed checklist %j", value => expect(Value.Check(checklistSchema, value)).toBe(false));
  it("requires verifiedBy for met implement items only when verification is requested", () => {
    expect(requiredChecklistError(["R1"], { checklist })).toBeUndefined();
    expect(requiredChecklistError(["R1"], { checklist }, true)).toContain("reported met without verifiedBy: R1");
    expect(requiredChecklistError(["R1"], { checklist: [{ ...checklist[0], verifiedBy: "node --test test/a.test.mjs" }] }, true)).toBeUndefined();
    expect(requiredChecklistError(["R1"], { checklist: [{ id: "R1", status: "partial", evidence: "no test yet" }] }, true)).toBeUndefined();
  });
  it("links exact commands and displayed check refs, not substrings, writes, failed retries or an earlier assignment", () => {
    const session = {};
    const ledger = resetEvidence(session, true);
    const cite = (verifiedBy: string) => [{ id: "R1", status: "met" as const, evidence: "checked", verifiedBy }];
    const link = (text: string) => checklistLinks(cite(text), ledger)[0];
    const gate = (text: string) => requiredChecklistError(["R1"], { checklist: cite(text) }, true, ledger);
    const run = (toolName: string, command = "", isError = false) => recordToolCall(session, {
      toolCallId: `id${ledger.calls.length}`, toolName, input: { command }, isError,
    }, { request: 1, atBaseline: true });
    run("bash", "npm test -- --run");
    expect(link("npm test -- --run")).toEqual({ id: "R1", status: "linked", ref: "T1" });
    expect(gate("[orche ref T1]")).toBeUndefined();
    expect(gate("bash: npm test")).toContain("invalid_citation");
    expect(gate("T99")).toContain("invalid_citation");
    expect(requiredChecklistError([], { checklist }, false, ledger)).toBeUndefined();
    expect(requiredChecklistError([], { checklist: cite("T99") }, false, ledger)).toContain("invalid_citation");
    expect(link("npm test")).toEqual({ id: "R1", status: "unlinked" });
    run("write");
    expect(gate("T2")).toContain("invalid_citation");
    run("bash", "npm test -- --run", true);
    expect(gate("T3")).toContain("failed_call");
    expect(gate("npm test -- --run")).toContain("failed_call");
    run("bash", "npm test -- --run");
    expect(link("bash: npm test -- --run")).toMatchObject({ status: "linked", ref: "T4" });
    run("bash", "x".repeat(401));
    expect(gate(`bash: ${"x".repeat(400)}`)).toContain("invalid_citation");
    resetEvidence(session, false);
    expect(gate("bash: npm test -- --run")).toContain("invalid_citation");
    run("read");
    expect(gate("T1")).toContain("invalid_citation");
  });
  it("validates reported ambiguities", () => {
    const verified = [{ ...checklist[0], verifiedBy: "node --test" }];
    expect(requiredChecklistError(["R1"], { checklist: verified, ambiguities: [{ id: "R1", readings: ["count every claim", "count failures"], chosen: "count every claim" }] }, true)).toBeUndefined();
    expect(requiredChecklistError(["R1"], { checklist: verified, ambiguities: [{ id: "R1", readings: ["only one"], chosen: "only one" }] }, true)).toContain("Invalid ambiguities");
    expect(Value.Check(implementResultSchema, { checklist: verified, ambiguities: [{ readings: ["a", "b"], chosen: "a" }] })).toBe(true);
  });
  it("requires complete unique coverage only when requested, with actionable errors", () => {
    expect(requiredChecklistError(["R1"], undefined)).toContain("required");
    expect(requiredChecklistError(["R1", "R2"], { checklist })).toContain("missing R2");
    expect(requiredChecklistError(["R1"], { checklist: [...checklist, ...checklist] })).toContain("Duplicate");
    expect(requiredChecklistError(["R1"], { checklist })).toBeUndefined();
    expect(requiredChecklistError(["R1"], { checklist: [null] })).toContain("Invalid checklist");
    expect(requirementIds("R1: accepted\nR2: accepted\nOriginal request\nThe user's R99 reference")).toEqual(["R1", "R2"]);
    expect(requirementIds("R4: remaining\n## **Original request**: the earlier R1, R2, R3")).toEqual(["R4"]);
    expect(requirementIds("Legacy request without requirement ids")).toEqual([]);
    expect(orchestrationResultSchemas.answer).toEqual({ schema: answerResultSchema, optional: true });
  });
});

describe("requirement declaration detection (verifier ids repro)", () => {
  it.each([
    ["R2D2 prose", "Fix the R2D2 robot sprite", []],
    ["R1 prose", "Please follow the R1 spec doc and fix", []],
    ["R1 path", "Update docs/R1.md", []],
    ["R-dash", "R-1 requirement", []],
    ["R10 single line", "R10: x R2: y", ["R10"]],
    ["inline original prose", "R1: a\nthe Original request: R9 is dropped", ["R1"]],
    ["plain original header", "R1: a\nOriginal request\nR7: original", ["R1"]],
    ["parenthetical header", "R1: a\nOriginal request (verbatim):\nR7: original", ["R1"]],
    ["bold header", "R1: a\n**Original request:**\nR7: original", ["R1"]],
    ["Markdown header", "R1: a\n## Original request\nR7: original", ["R1"]],
    ["user header", "R1: a\n## Original user request\nR7: original", ["R1"]],
    ["mixed case header", "R1: a\n### oRiGiNaL UsEr ReQuEsT (verbatim):\nR7: original", ["R1"]],
    ["no requirements", "Intent\nOriginal request\nR7: original", []],
    ["accepted delimiters", "R1: colon\nR2. dot\nR3) paren\nR4 - dash\n R5: indented", ["R1", "R2", "R3", "R4", "R5"]],
    ["prose without delimiter", "R1 is prose\nR2D2\ndocs/R3.md", []],
  ])("%s", (_name, request, expected) => expect(requirementIds(request)).toEqual(expected));
});
