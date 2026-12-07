import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fauxAssistantMessage as reply, type FauxResponseStep } from "@earendil-works/pi-ai";
import { delegationRules, discoverMainMode, guardToolCall } from "../../src/extension/mode.js";
import { parseRouteConfig } from "../../src/orchestration/routing.js";
import { answerScript, createHarness, decision, tool, type Harness } from "./harness.js";
import { deferred } from "../helpers/faux.js";

const open: Harness[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const harness of open.splice(0)) await harness.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function harness(...args: Parameters<typeof createHarness>): Promise<Harness> {
  const created = await createHarness(...args);
  open.push(created);
  return created;
}
const MUTATORS = ["edit", "write", "ast_rewrite"];
/** What lean direct mode (the default) keeps on: plain Pi's four tools plus grep (mode.ts LEAN_DIRECT_OFF). */
const DIRECT_EDITORS = ["edit", "write"];
const LEAN_OFF = ["find", "ls", "ast_search", "ast_rewrite", "diagnostics"];
const INSPECTION = ["read", "grep", "find", "ls", "ast_search", "diagnostics", "bash"];
const toolResults = (h: Harness) => h.session.messages.filter(message => message.role === "toolResult");
const lastResult = (h: Harness) => JSON.stringify(toolResults(h).at(-1));
const notes = (h: Harness) => h.notifications.map(note => note.message);
const systemOf = (context: { messages: { role: string }[] }) => JSON.stringify(context.messages.find(message => message.role === "system"));
const EXTERNAL_PERMISSION = "You may edit user-requested paths outside the cwd";

describe("mainMode: tool sets", () => {
  it("defaults to single: delegation and inspection are on, mutators are off", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode: "unset" });
    const active = h.session.getActiveToolNames();
    for (const name of MUTATORS) expect(active).not.toContain(name);
    expect(active).toContain("orche_task");
    expect(active).not.toContain("orche_run");
    expect(active).toEqual(expect.arrayContaining(["read", "grep", "find", "ls", "ast_search", "diagnostics", "bash"]));
    await h.session.prompt("/orche mode");
    expect(notes(h).at(-1)).toBe("orche mode: single · profile default (default)");
    expect(h.session.getToolDefinition("read")?.description).toContain("LINE#TAG");
  });

  it.each(["single", "direct"] as const)("%s applies the complete tool matrix", async mainMode => {
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode });
    const active = h.session.getActiveToolNames();
    for (const name of DIRECT_EDITORS) expect(active.includes(name)).toBe(mainMode === "direct");
    expect(active.includes("ast_rewrite")).toBe(false);
    expect(active.includes("orche_run")).toBe(false);
    expect(h.session.getToolDefinition("orche_run")).toBeUndefined();
    expect(active.includes("orche_task")).toBe(mainMode === "single");
    if (mainMode === "single") expect(active).toEqual(expect.arrayContaining(INSPECTION));
    else {
      expect([...active].sort()).toEqual(["bash", "context_prune", "edit", "grep", "orche_spawn", "read", "write"]);
      for (const name of LEAN_OFF) expect(active).not.toContain(name);
    }
  });

  it("direct with direct.tools full keeps find/ls/ast/diagnostics active as before", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode: "direct", direct: { tools: "full" } });
    const active = h.session.getActiveToolNames();
    expect(active).toEqual(expect.arrayContaining([...MUTATORS, ...INSPECTION]));
    expect(active).not.toContain("orche_task");
  });

  it("lean direct -> one-shot single -> direct -> saved single -> reload restores exactly the tools it removed", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: answerScript("MUST_NOT_RUN"), mainMode: "direct" });
    const lean = h.session.getActiveToolNames();
    for (const name of LEAN_OFF) expect(lean).not.toContain(name);
    const during: string[][] = [];
    h.main.faux.setResponses([() => { during.push(h.session.getActiveToolNames()); return reply("ok"); }]);
    await h.session.prompt("/orche single look at greeting.txt");
    expect(during[0]).toEqual(expect.arrayContaining([...INSPECTION, "orche_task"]));
    for (const name of MUTATORS) expect(during[0]).not.toContain(name);
    expect(h.session.getToolDefinition("read")?.description).not.toContain("LINE#TAG");
    expect([...h.session.getActiveToolNames()].sort()).toEqual([...lean].sort());
    await h.session.prompt("/orche mode single");
    expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining([...INSPECTION, "orche_task"]));
    expect(h.session.getToolDefinition("read")?.description).toContain("LINE#TAG");
    await h.session.reload();
    expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining([...INSPECTION, "orche_task"]));
    await h.session.prompt("/orche mode direct");
    await h.session.reload();
    expect([...h.session.getActiveToolNames()].sort()).toEqual(["bash", "context_prune", "edit", "grep", "orche_spawn", "read", "write"]);
    expect(h.session.getToolDefinition("read")?.description).not.toContain("LINE#TAG");
    expect(h.orche.faux.state.callCount).toBe(0);
  });

  it("injects mode-dependent delegation rules into the system prompt", async () => {
    const seen: string[] = [];
    const capture = (): FauxResponseStep => context => { seen.push(systemOf(context)); return reply("ok"); };
    const single = await harness({ mainSteps: [capture()], orcheSteps: [], mainMode: "single" });
    await single.session.prompt("hello");
    const direct = await harness({ mainSteps: [capture()], orcheSteps: [], mainMode: "direct" });
    await direct.session.prompt("hello");
    expect(seen[0]).toContain("You cannot edit files in this session");
    expect(seen[0]).toContain("Never stop to ask the user to switch modes in order to proceed");
    expect(seen[0]).toContain("refine the requirements with the user: goal, constraints and acceptance criteria");
    expect(seen[0]).toContain("ONE orche_task in ONE end-to-end assignment");
    expect(seen[0]).toContain("do not re-read the changed code or re-run the project checks, do not re-judge the readings, designs or policy interpretations it chose");
    expect(seen[0]).toContain("explore | answer | implement | verify | game-asset | video");
    for (const removed of ["orche_run", "Judgment before Production", "start with explore", "dispatch a verify worker", "prefer multi", "never split", "/orche mode auto"]) expect(seen[0]).not.toContain(removed);
    expect(seen[1]).toContain(EXTERNAL_PERMISSION);
    expect(seen[1]).not.toContain("orche_run");
    expect(single.session.getToolDefinition("orche_task")?.description).toContain("game-asset");
    expect(single.session.getToolDefinition("orche_task")?.description).toContain("video");
  });
});

describe("mainMode: external paths", () => {
  it("authorizes only the main direct session, without granting OS privileges or changing worker scope", () => {
    const rules = delegationRules("direct");
    for (const text of [EXTERNAL_PERMISSION, "including absolute and ../ paths", "workers' workspace confinement does not apply to you", "OS permissions and other policies still apply"])
      expect(rules).toContain(text);
    for (const mode of ["single"] as const) {
      expect(delegationRules(mode)).not.toContain(EXTERNAL_PERMISSION);
      expect(delegationRules(mode)).toContain("You cannot edit files in this session");
    }
  });

  it.each([join(tmpdir(), "orche-external.txt"), "../orche-external.txt"])("keeps the tool guard matrix unchanged for external path %s", path => {
    for (const name of MUTATORS) {
      expect(guardToolCall("direct", name, { path })).toBeUndefined();
      for (const mode of ["single"] as const)
        expect(guardToolCall(mode, name, { path })).toContain(`Blocked by orche mode "${mode}"`);
    }
    for (const name of ["orche_task"])
      expect(guardToolCall("direct", name, {})).toContain("is disabled");
  });

  it.each([
    ["one-turn", "absolute"], ["one-turn", "parent-relative"],
    ["persistent", "absolute"], ["persistent", "parent-relative"],
  ] as const)("%s direct writes and edits an external %s path with the explicit permission", async (activation, pathKind) => {
    const root = await mkdtemp(join(tmpdir(), "orche-direct-external-"));
    roots.push(root);
    const file = join(root, "external.txt");
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode: "single" });
    const path = pathKind === "absolute" ? file : relative(h.cwd, file);
    if (pathKind === "parent-relative") expect(path).toMatch(/^\.\.\//);
    let system = "";
    h.main.faux.setResponses([
      context => { system = systemOf(context); return tool("write", { path, content: "written\n" }); },
      tool("read", { path }),
      context => {
        // Lean direct uses Pi's own read/edit (direct.readEdit native): an exact-text edit, no anchors.
        const result = context.messages.findLast(message => message.role === "toolResult");
        if (!JSON.stringify(result).includes("written")) throw new Error("external read did not return the file");
        return tool("edit", { path, edits: [{ oldText: "written", newText: "edited" }] });
      },
      reply("edited externally"),
    ]);
    if (activation === "persistent") await h.session.prompt("/orche mode direct");
    await h.session.prompt(`${activation === "one-turn" ? "/orche direct " : ""}Please write and edit ${path}`);
    expect(system).toContain(EXTERNAL_PERMISSION);
    expect(toolResults(h).map(result => result.isError)).toEqual([false, false, false]);
    expect(await readFile(file, "utf8")).toBe("edited\n");
    expect(h.orche.faux.state.callCount).toBe(0);

    if (activation === "persistent") {
      // A second ordinary turn still has direct permission and can write externally.
      system = "";
      h.main.faux.setResponses([
        context => { system = systemOf(context); return tool("write", { path, content: "persistent\n" }); },
        reply("done"),
      ]);
      await h.session.prompt(`Please update ${path} again`);
      expect(system).toContain(EXTERNAL_PERMISSION);
      expect(await readFile(file, "utf8")).toBe("persistent\n");
      await h.session.prompt("/orche mode single");
    }
    // One-turn restoration / leaving persistent direct must restore the restriction.
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "write"]);
    const before = await readFile(file, "utf8");
    h.main.faux.setResponses([tool("write", { path, content: "forbidden" }), reply("blocked")]);
    await h.session.prompt(`Please update ${path} without direct mode`);
    expect(lastResult(h)).toContain("Tool write not found"); // removed again before the request
    expect(h.session.systemPrompt).not.toContain(EXTERNAL_PERMISSION);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it.each(["single"] as const)("%s blocks external writes even if write is reactivated", async mainMode => {
    const root = await mkdtemp(join(tmpdir(), "orche-blocked-external-"));
    roots.push(root);
    const file = join(root, "external.txt");
    await writeFile(file, "unchanged\n");
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode });
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "write"]);
    h.main.faux.setResponses([
      tool("write", { path: file, content: "forbidden absolute" }),
      tool("write", { path: relative(h.cwd, file), content: "forbidden relative" }),
      reply("blocked"),
    ]);
    await h.session.prompt(`Please update external file ${file}`);
    expect(toolResults(h)).toHaveLength(2);
    for (const result of toolResults(h)) {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("Tool write not found");
    }
    expect(h.session.systemPrompt).not.toContain(EXTERNAL_PERMISSION);
    expect(await readFile(file, "utf8")).toBe("unchanged\n");
  });
});

// Guard specimens are pure string data; none of these commands are executed.
describe("mainMode: shell guard diagnostics", () => {
  it("rejects PowerShell in every delegation mode, without using Bash grammar", () => {
    const error = guardToolCall("single", "powershell", { command: "ls" });
    expect(error).toContain("PowerShell is unsupported");
    expect(error).toContain("dedicated PowerShell parser");
    expect(error).not.toContain("explicitly requests mutation");
    for (const mode of ["single"] as const) {
      expect(guardToolCall(mode, "powershell", { command: "Set-Content file value" })).toContain(`Blocked by orche mode "${mode}"`);
      expect(guardToolCall(mode, "bash", { command: "touch file" })).toContain("explicitly requests mutation");
    }
    expect(guardToolCall("direct", "powershell", { command: "Set-Content file value" })).toBeUndefined();
    expect(guardToolCall("direct", "bash", { command: "touch file" })).toBeUndefined();
  });
  it.each([undefined, null, 42, {}, [], "", " \t\n"])("rejects malformed command %j", command => {
    expect(guardToolCall("single", "bash", { command })).toContain("command must be a non-blank string");
  });
  it("rejects missing command", () => {
    expect(guardToolCall("single", "bash", {})).toContain("invalid command");
  });
  it("distinguishes mutation from unverified syntax and offers safe alternatives", () => {
    const mutation = guardToolCall("single", "bash", { command: "touch file" });
    const unsupported = guardToolCall("single", "bash", { command: "curl http://x" }); // `ls *.ts` is read-only and now allowed
    expect(mutation).toContain("explicitly requests mutation");
    expect(mutation).toContain("Do not retry it directly: delegate");
    expect(unsupported).toContain("could not be verified");
    expect(unsupported).not.toContain("explicitly requests mutation");
    for (const error of [mutation, unsupported]) {
      expect(error).toContain("read with offset/limit, grep, simple static Bash");
      expect(error).toContain("delegate with orche_task");
      expect(error).toContain("may create generated files");
    }
    expect(guardToolCall("single", "bash", { command: "npm test" })).toBeUndefined();
  });
  // Exact wording for mode "single"; the suggestion is only ever appended after it.
  const SINGLE_ADVICE = "Use read with offset/limit, grep, simple static Bash inspection commands, or delegate with orche_task. Supported tests and linters are trusted project checks that may create generated files and execute project configuration, not guaranteed read-only.";
  const SINGLE_DELEGATE = "Do not retry it directly: delegate the change with the orche_task tool (a self-contained request for a new worker: goal, decisions so far, relevant files and findings, constraints, acceptance criteria; for a live worker that already holds the task, only what is new).";
  it("leaves a block without a hint exactly as before", () => {
    expect(guardToolCall("single", "bash", { command: "curl http://x" })).toBe(
      `Blocked by orche mode "single": this shell command could not be verified (command curl); unsupported does not mean mutating. ${SINGLE_ADVICE}`,
    );
    expect(guardToolCall("single", "bash", { command: "touch file" })).toBe(
      `Blocked by orche mode "single": this shell command explicitly requests mutation (command touch). ${SINGLE_DELEGATE} ${SINGLE_ADVICE}`,
    );
    for (const command of ["node -e 1", "echo hi > out.txt", "npm --prefix x run fix", "npm --prefix x install"]) {
      expect(guardToolCall("single", "bash", { command }), command).not.toContain("Suggestion:");
    }
  });
  it("suggests quoting or the find/grep/ls tools for a blocked expansion", () => {
    const suggestion = "Suggestion: quote literal patterns or use the find/grep/ls tools (e.g. find with pattern '**/*.ts').";
    expect(guardToolCall("single", "bash", { command: "rm *" })).toBe(
      `Blocked by orche mode "single": this shell command could not be verified (active brace/glob/tilde expansion (quote literal patterns)); unsupported does not mean mutating. ${SINGLE_ADVICE} ${suggestion}`,
    );
    for (const mode of ["single"] as const) {
      for (const command of ["git log *", "cat $(echo x)", "ls ~user", "echo `id`", "test -n \"$(id)\""]) {
        const error = guardToolCall(mode, "bash", { command });
        expect(error, `${mode}: ${command}`).toContain(`Blocked by orche mode "${mode}":`);
        expect(error, `${mode}: ${command}`).toContain(suggestion);
        expect(error, `${mode}: ${command}`).not.toContain("explicitly requests mutation");
      }
    }
  });
  it("suggests `cd <dir> && <tool> run <script>` for an unknown leading option", () => {
    expect(guardToolCall("single", "bash", { command: "npm --foo test" })).toContain("Suggestion: use `cd <dir> && npm run <script>` instead of the leading --foo option.");
    expect(guardToolCall("single", "bash", { command: "pnpm --foo test" })).toContain("Suggestion: use `cd <dir> && pnpm run <script>` instead of the leading --foo option.");
    expect(guardToolCall("single", "bash", { command: "yarn --foo test" })).toContain("use `cd <dir> && yarn run <script>`");
    expect(guardToolCall("single", "bash", { command: "git -c a=b diff" })).toContain("Suggestion: use `cd <dir> && git <subcommand>` instead of the leading -c option.");
    const error = guardToolCall("single", "bash", { command: "npm --foo test" })!;
    expect(error).toContain("could not be verified");
    expect(error).toContain("Blocked by orche mode \"single\":");
    expect(error.endsWith(".")).toBe(true);
  });
  it("lists the allowed read-only git subcommands when a git command is blocked, keeping the mutation/unverified wording", () => {
    const allowedGit = "Suggestion: allowed read-only git: status, diff, log, show, ….";
    const mutation = guardToolCall("single", "bash", { command: "git commit -m x" })!;
    expect(mutation).toContain("explicitly requests mutation (git commit)");
    expect(mutation).toContain(SINGLE_DELEGATE);
    expect(mutation.endsWith(allowedGit)).toBe(true);
    for (const command of ["git branch newname", "git submodule update", "git frobnicate"]) {
      const unverified = guardToolCall("single", "bash", { command })!;
      expect(unverified, command).toContain("could not be verified");
      expect(unverified, command).not.toContain("explicitly requests mutation");
      expect(unverified.endsWith(allowedGit), command).toBe(true);
    }
    expect(guardToolCall("single", "bash", { command: "git commit -h" })).toBeUndefined();
    expect(guardToolCall("single", "bash", { command: "git status" })).toBeUndefined();
  });
  it("does not touch other tools' messages or the direct mode", () => {
    expect(guardToolCall("direct", "bash", { command: "rm *" })).toBeUndefined();
    expect(guardToolCall("single", "edit", {})).not.toContain("Suggestion:");
    expect(guardToolCall("single", "powershell", { command: "ls" })).not.toContain("Suggestion:");
    expect(guardToolCall("single", "bash", { command: "" })).not.toContain("Suggestion:");
  });
});

describe("mainMode: single guard", () => {
  it("removes reactivated edit, write and ast_rewrite before requesting; the files stay untouched", async () => {
    const h = await harness({
      mainSteps: [
        tool("edit", { path: "greeting.txt", edits: [{ op: "replace", at: "1#0123456789abcdef", text: "changed" }] }),
        tool("write", { path: "new.txt", content: "x" }),
        tool("ast_rewrite", { pattern: "foo($A)", replacement: "bar($A)", dryRun: true }),
        reply("ok"),
      ],
      orcheSteps: [],
      mainMode: "single",
    });
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), ...MUTATORS]);
    await h.session.prompt("change the greeting");
    const results = toolResults(h);
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain(`Tool ${result.toolName} not found`);
    }
    expect(await readFile(join(h.cwd, "greeting.txt"), "utf8")).toBe("hello world\n");
    expect(await readdir(h.cwd)).toEqual(["greeting.txt"]);
  });

  it("lets read-only shell run and blocks mutating shell with a delegation reason", async () => {
    const h = await harness({
      mainSteps: [
        tool("bash", { command: "ls" }),
        tool("bash", { command: "echo hacked > out.txt" }),
        tool("bash", { command: "GIT_EXTERNAL_DIFF=./evil.sh git diff" }),
        tool("bash", { command: "sed -i s/hello/bye/ greeting.txt" }),
        reply("done"),
      ],
      orcheSteps: [],
      mainMode: "single",
    });
    await h.session.prompt("inspect");
    const [ls, redirect, env, sed] = toolResults(h);
    expect(ls).toMatchObject({ isError: false });
    expect(JSON.stringify(ls)).toContain("greeting.txt");
    for (const [result, why] of [[redirect, "output redirection"], [env, "environment assignment GIT_EXTERNAL_DIFF"], [sed, "command sed"]] as const) {
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain(why);
      expect(JSON.stringify(result)).toContain("orche_task");
    }
    expect(await readdir(h.cwd)).toEqual(["greeting.txt"]);
    expect(await readFile(join(h.cwd, "greeting.txt"), "utf8")).toBe("hello world\n");
  });

  it("direct mode blocks orche_task if something re-activates it", async () => {
    const h = await harness({ mainSteps: [tool("orche_task", { role: "explore", request: "do it" }), reply("ok")], orcheSteps: answerScript("MUST_NOT_RUN"), mainMode: "direct" });
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "orche_task"]);
    await h.session.prompt("go");
    expect(lastResult(h)).toContain("Tool orche_task not found");
    expect(h.orche.faux.state.callCount).toBe(0);
  });
});

describe("/orche mode", () => {
  it("prints the mode and its source, switches it, applies the tool set and survives a reload of the session", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode: "single" });
    await h.session.prompt("/orche mode");
    expect(notes(h).at(-1)).toMatch(/^orche mode: single · profile default \(config .*orche\.config\.json\)$/);

    await h.session.prompt("/orche mode direct");
    expect(notes(h).at(-1)).toMatch(/^orche mode: direct · profile default \(saved in this session\); main: /);
    expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(DIRECT_EDITORS));
    expect(h.session.getActiveToolNames()).not.toContain("orche_task");
    await h.session.prompt("/orche mode");
    expect(notes(h).at(-1)).toBe("orche mode: direct · profile default (set with /orche mode in this session)");
    expect(h.session.sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === "orche-mode")).toBe(true);

    for (const removed of ["auto", "multi"]) {
      await h.session.prompt(`/orche mode ${removed}`);
      expect(notes(h).at(-1)).toContain("/orche mode [single|ultra|mdsd [--profile NAME] | direct [--profile NAME] [--effort LEVEL]]");
    }
    await h.session.prompt("/orche mode single");
    expect(notes(h).at(-1)).toBe("orche mode: single · profile default (saved in this session)");
    await h.session.reload();
    await h.session.prompt("/orche mode");
    expect(notes(h).at(-1)).toBe("orche mode: single · profile default (set with /orche mode in this session)");
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
    expect(h.session.getActiveToolNames()).toContain("orche_task");
    expect(h.session.getActiveToolNames()).not.toContain("orche_run");
  });

  it("rejects unknown modes with the usage text and changes nothing", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: [], mainMode: "single" });
    await h.session.prompt("/orche mode turbo");
    expect(notes(h)).toEqual([expect.stringContaining("/orche mode [single|ultra|mdsd [--profile NAME] | direct [--profile NAME] [--effort LEVEL]]")]);
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
  });
});

describe("/orche direct is a one-turn override", () => {
  it("in single: edits are allowed and orche_task is off for that turn, then the single tool set returns", async () => {
    let duringTurn: string[] = [];
    const h = await harness({
      mainSteps: [
        context => {
          duringTurn = h.session.getActiveToolNames();
          return tool("write", { path: "direct.txt", content: "direct edit" });
        },
        reply("edited"),
      ],
      orcheSteps: answerScript("MUST_NOT_RUN"),
      mainMode: "single",
    });
    await h.session.prompt("/orche direct create direct.txt");
    expect(duringTurn).toEqual(expect.arrayContaining(DIRECT_EDITORS));
    expect(duringTurn).not.toContain("orche_task");
    expect(await readFile(join(h.cwd, "direct.txt"), "utf8")).toBe("direct edit");
    expect(h.orche.faux.state.callCount).toBe(0);
    // restored after settle: later prompts are single again
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
    expect(h.session.getActiveToolNames()).toContain("orche_task");
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "write"]);
    h.main.faux.setResponses([tool("write", { path: "second.txt", content: "x" }), reply("blocked")]);
    await h.session.prompt("now try again without the override");
    expect(lastResult(h)).toContain("Tool write not found");
    expect(await readdir(h.cwd)).not.toContain("second.txt");
  });

  it("is restored when the turn is aborted", async () => {
    const entered = deferred();
    const h = await harness({
      mainSteps: [async (_context, options) => {
        entered.resolve();
        await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve()));
        return reply("aborted");
      }],
      orcheSteps: [],
      mainMode: "single",
    });
    const turn = h.session.prompt("/orche direct long job");
    await entered.promise;
    expect(h.session.getActiveToolNames()).toContain("write");
    await h.session.abort();
    await turn;
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
    expect(h.session.getActiveToolNames()).toContain("orche_task");
  });

  it("is restored when the turn ends in a model error", async () => {
    const h = await harness({
      mainSteps: [reply("", { stopReason: "error", errorMessage: "400 invalid request" })],
      orcheSteps: [],
      mainMode: "single",
    });
    await h.session.prompt("/orche direct anything");
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
    expect(h.session.getActiveToolNames()).toContain("orche_task");
  });

  it("is refused while the agent is busy in single (no queued turn that could not edit); the busy turn is unaffected", async () => {
    const gate = deferred();
    const entered = deferred();
    const h = await harness({
      mainSteps: [async () => { entered.resolve(); await gate.promise; return reply("first done"); }],
      orcheSteps: [],
      mainMode: "single",
    });
    const first = h.session.prompt("first request");
    await entered.promise;
    await h.session.prompt("/orche direct second request");
    expect(notes(h).join("\n")).toContain("refused");
    expect(notes(h).join("\n")).toContain("/orche mode direct");
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
    gate.resolve();
    await first;
    expect(h.main.faux.state.callCount).toBe(1);
  });
});

describe("mainMode config discovery", () => {
  async function layout(files: { project?: unknown; user?: unknown }) {
    const root = await mkdtemp(join(tmpdir(), "orche-mode-"));
    roots.push(root);
    const cwd = join(root, "work");
    const agentDir = join(root, "agent");
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    if (files.project !== undefined) await writeFile(join(cwd, ".pi", "orche.config.json"), JSON.stringify(files.project));
    if (files.user !== undefined) await writeFile(join(agentDir, "orche.config.json"), JSON.stringify(files.user));
    return { cwd, agentDir };
  }
  const cfg = (extra: object) => ({ routes: {}, ...extra });

  it("reads mainMode from the same selected file as the routes: trusted project, then user, else none", async () => {
    const both = await layout({ project: cfg({ mainMode: "single" }), user: cfg({ mainMode: "direct" }) });
    expect(await discoverMainMode({ ...both, projectTrusted: true })).toMatchObject({ mode: "single" });
    expect(await discoverMainMode({ ...both, projectTrusted: false })).toMatchObject({ mode: "direct" });
    const projectWithoutKey = await layout({ project: cfg({}), user: cfg({ mainMode: "direct" }) });
    expect(await discoverMainMode({ ...projectWithoutKey, projectTrusted: true })).toEqual({ path: expect.stringContaining(".pi"), });
    const none = await layout({});
    expect(await discoverMainMode({ ...none, projectTrusted: true })).toEqual({});
  });

  it("reports an invalid value instead of guessing, and the config parser names the field", async () => {
    const bad = await layout({ user: cfg({ mainMode: "turbo" }) });
    const found = await discoverMainMode({ ...bad, projectTrusted: true });
    expect(found.mode).toBeUndefined();
    expect(found.error).toContain("config.mainMode: expected single, ultra, mdsd, direct");
    expect(() => parseRouteConfig({ routes: {}, mainMode: 3 })).toThrow("config.mainMode");
    for (const mainMode of ["single", "direct"] as const) expect(parseRouteConfig({ routes: {}, mainMode }).mainMode).toBe(mainMode);
    // The removed modes are still read, as single, and flagged so the extension can warn.
    for (const legacy of ["auto", "multi"] as const) expect(parseRouteConfig({ routes: {}, mainMode: legacy })).toMatchObject({ mainMode: "single", legacyMainMode: legacy });
    // Pi's "max" thinking level is a valid route setting (the user config uses it); unknown levels are still rejected.
    expect(parseRouteConfig({ routes: { analyst: { model: "p/m", thinking: "max" } } }).routes.analyst?.thinking).toBe("max");
    expect(() => parseRouteConfig({ routes: { analyst: { model: "p/m", thinking: "ultra" } } })).toThrow("thinking");
  });

  it("an invalid config file leaves the default (single) and tells the user", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: [], writeUserConfig: false });
    const { agentDir } = h;
    await writeFile(join(agentDir, "orche.config.json"), JSON.stringify({ routes: {}, mainMode: "turbo" }));
    await h.session.reload();
    expect(notes(h).join("\n")).toContain("using the default mode single");
    expect(h.session.getActiveToolNames()).toContain("orche_task");
    expect(h.session.getActiveToolNames()).not.toContain("orche_run");
  });

  it("a removed mainMode (auto/multi) in the config runs as single and warns once at session start", async () => {
    const h = await harness({ mainSteps: [], orcheSteps: [], writeUserConfig: false });
    await writeFile(join(h.agentDir, "orche.config.json"), JSON.stringify({ routes: {}, mainMode: "multi" }));
    await h.session.reload();
    expect(notes(h).filter(note => note.includes("was removed"))).toEqual([expect.stringContaining('mainMode "multi"')]);
    expect(h.session.getActiveToolNames()).toContain("orche_task");
    for (const name of MUTATORS) expect(h.session.getActiveToolNames()).not.toContain(name);
  });
});


describe("single-worker mode and one-turn override", () => {
  it("/orche single selects one delegated worker for one turn, then restores direct", async () => {
    let during: string[] = [];
    let system = "";
    const h = await harness({
      mainMode: "direct",
      mainSteps: [context => {
        during = h.session.getActiveToolNames();
        system = systemOf(context);
        return tool("orche_task", { role: "answer", request: "Inspect greeting.txt without changing files" });
      }, reply("supervised")],
      orcheSteps: [tool("report_result", { kind: "answer", summary: "Greeting inspected", data: { evidence: ["greeting.txt:1"] } })],
    });
    await h.session.prompt("/orche single inspect the greeting");
    expect(during).toContain("orche_task");
    expect(during).not.toContain("orche_run");
    for (const name of MUTATORS) expect(during).not.toContain(name);
    expect(system).toContain("orche mode: single");
    expect(lastResult(h)).toContain("Greeting inspected");
    expect(h.session.getActiveToolNames()).toContain("edit");
    expect(h.session.getActiveToolNames()).not.toContain("orche_task");
  });

  // A one-shot request starts only from an idle session: while busy it is refused in every mode (a queued turn would lose its mode).
  it.each(["single", "direct"] as const)("/orche single busy rules in %s", async mainMode => {
    const entered = deferred();
    const gate = deferred();
    const h = await harness({ mainMode, orcheSteps: [], mainSteps: [async () => {
      entered.resolve(); await gate.promise; return reply("first done");
    }, reply("follow-up done")] });
    const first = h.session.prompt("first");
    await entered.promise;
    await h.session.prompt("/orche single follow-up");
    expect(notes(h).at(-1)).toContain("orche single: refused. The agent is busy");
    expect(notes(h).at(-1)).toContain(mainMode === "single" ? 'send the prompt without "/orche single"' : "/orche mode single");
    gate.resolve();
    await first;
    await h.session.agent.waitForIdle();
    expect(h.main.faux.state.callCount).toBe(1);
  });

  it.each(["single", "direct"] as const)("/orche direct busy rules in %s", async mainMode => {
    const entered = deferred();
    const gate = deferred();
    const h = await harness({ mainMode, orcheSteps: [], mainSteps: [async () => {
      entered.resolve(); await gate.promise; return reply("first done");
    }, reply("follow-up done")] });
    const first = h.session.prompt("first");
    await entered.promise;
    await h.session.prompt("/orche direct follow-up");
    expect(notes(h).at(-1)).toContain("orche direct: refused. The agent is busy");
    gate.resolve();
    await first;
    await h.session.agent.waitForIdle();
    expect(h.main.faux.state.callCount).toBe(1);
  });

  it.each([
    ["direct", "orche_task", "make the change directly"],
  ] as const)("%s guards unavailable %s", (mode, name, advice) => {
    expect(guardToolCall(mode, name, {})).toContain(`Blocked by orche mode "${mode}"`);
    expect(guardToolCall(mode, name, {})).toContain(advice);
  });

  it.each(["single", "direct"] as const)("%s policy is byte-stable", mode => {
    expect(delegationRules(mode)).toBe(delegationRules(mode));
  });

  it("single policy keeps reuse and supervision explicit", () => {
    const rules = delegationRules("single");
    for (const criterion of ["Never claim a reuse that did not happen", "a worker that is gone (/orche stop, a reload or session switch, a capability or mode change) is continued by a NEW worker", "never poll orche_task_status", "call orche_task_attach to wait for the result again", "Results: the worker owns acceptance.", "its unresolved, unverified and blocked items as such", "Intent/Purpose; numbered requirements checklist R1..Rn", "Original request section containing the user's ORIGINAL request text verbatim"])
      expect(rules).toContain(criterion);
  });
});
