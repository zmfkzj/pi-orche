import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { delegationRules } from "../../src/extension/mode.js";
import { assignmentPrompt } from "../../src/extension/workers.js";

// Stage evaluation 2026-11-12 (docs/stage-eval.md): only #2 (image batching) and #6 (test output reduction) were kept.
// #5 (regression_check against the starting state) and #7 (early ambiguity / acceptance-criteria rule) were removed;
// the targeted pre-edit contract check doesn't add a mandatory acceptance-first phase.
describe("removed stage-eval changes #5 and #7", () => {
  it("ships no regression_check tool or rule", () => {
    expect(existsSync(new URL("../../src/tools/regression-check.ts", import.meta.url))).toBe(false);
    for (const mode of ["single", "ultra", "mdsd"] as const) {
      const prompt = assignmentPrompt({ role: "implement", request: "R1: x", mainMode: mode, orchestrate: true }, []);
      expect(prompt).not.toContain("regression_check");
      expect(prompt).not.toContain("Regression check:");
    }
  });

  it("keeps the plan-first workflow and worker-owned acceptance with targeted pre-edit clarification", () => {
    for (const mode of ["single"] as const) {
      const prompt = assignmentPrompt({ role: "implement", request: "R1: x", mainMode: mode, orchestrate: true }, []);
      expect(prompt).not.toContain("Acceptance first");
      expect(prompt).not.toContain("material ambiguity");
      expect(prompt).toContain("Before dependent edits (including delegated edits), if plausible readings differ materially");
      expect(prompt).toContain("settle it from the Original request text");
      expect(prompt).toContain("report it in data.ambiguities");
      expect(prompt).toContain("only the user can decide also goes in data.unresolved");
      expect(prompt).toContain("you own acceptance");
      expect(prompt.indexOf("covering every requirement id.")).toBeLessThan(prompt.indexOf("Then execute nodes sequentially"));
    }
  });

  it("keeps requirement refinement without asking about every open implementation decision", () => {
    for (const profile of ["default", "fast"] as const) {
      const rules = delegationRules("single", { profile });
      expect(rules).not.toContain("material ambiguit");
      expect(rules).toContain("Don't delay routine work or ask about free design choices");
      expect(rules).toContain("Single workflow: refine the requirements with the user: goal, constraints and acceptance criteria.");
      expect(rules).toContain("Assumptions (explicit when there is no UI);");
    }
  });
});
