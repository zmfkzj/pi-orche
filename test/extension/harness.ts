import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionFactory, type ExtensionUIContext, type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage as reply, fauxToolCall as call, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import { createOrcheExtension, type OrcheExtensionOptions } from "../../src/extension/index.js";
import { fauxRuntime } from "../helpers/faux.js";
import { createFakeClassifier, installFakeClassifier, type FakeClassifier } from "../helpers/classifier.js";

export const tool = (name: string, args: ToolCall["arguments"]) => reply([call(name, args)], { stopReason: "toolUse" });
export const decision = (value: ToolCall["arguments"]) => tool("coordinator_decision", { decision: value });
/** Orchestration script for a read-only `answer` request that ends with `answer`. */
export const answerScript = (answer: string): FauxResponseStep[] => [
  decision({ type: "classify", taskClass: "answer", workerCount: 1, language: "en", reason: "explanation" }),
  tool("report_result", { kind: "answer", summary: answer, data: { evidence: ["greeting.txt"] } }),
  decision({ type: "answer_from_worker", sourceAgentId: "A1", summary: "done" }),
];

export interface Harness {
  session: AgentSession;
  runtime: ModelRuntime;
  cwd: string;
  agentDir: string;
  main: Awaited<ReturnType<typeof fauxRuntime>>;
  orche: Awaited<ReturnType<typeof fauxRuntime>>;
  /** The Bash safety review's classifier (Jev, `typesafe/jev-latest`) on both runtimes: a test-only fake, default answer yes. */
  classifier: FakeClassifier;
  /** `ctx.ui.notify` calls made by the extension. */
  notifications: { message: string; type?: string }[];
  /** `ctx.ui.setStatus` / `ctx.ui.setWidget` calls made by the extension (newest last; `undefined` clears). */
  statuses: { key: string; text?: string }[];
  widgets: { key: string; lines?: readonly string[] }[];
  dispose(): Promise<void>;
}
/**
 * A real interactive-style AgentSession (faux main model) with the pi-orche extension loaded through
 * DefaultResourceLoader, exactly as `pi` loads it. Orchestration runs use a second faux provider that
 * `<agentDir>/orche.config.json` routes to.
 */
export async function createHarness(options: {
  mainSteps: FauxResponseStep[];
  orcheSteps: FauxResponseStep[];
  extension?: OrcheExtensionOptions;
  /** CLI flag values of extensions (`pi --name value`), applied the way Pi applies them after loading (`runtime.flagValues`). */
  flags?: Record<string, string | boolean>;
  writeUserConfig?: boolean;
  /** `mainMode` in the user config (default single delegates; unset omits the key). */
  /** Resolve the main provider in the worker runtime; default tests keep separate scripts/routes. */
  inheritMainModel?: boolean;
  /** `strong` is the merged mode (a legacy value: single with the profile strong). */
  mainMode?: "single" | "strong" | "ultra" | "mdsd" | "direct" | "unset";
  /**
   * `records` in the user config. The default is OFF here (`{ enabled: false }`), unlike the extension's own default (on): suites that do not
   * look at records keep their exact result texts and write nothing. Pass `true` for the defaults, or a `records` object (`dir`, `retentionDays`,
   * `maxBytes`) to switch records on; they then live under `<agentDir>/orche/records` of the harness, which `dispose` removes.
   */
  records?: boolean | { enabled?: boolean; dir?: string; retentionDays?: number; maxBytes?: number };
  taskContext?: { clearBetweenAssignments?: boolean; minClearTokens?: number };
  /** `single` in the user config (single-workflow options such as the task ledger or spawn; removed keys load with a warning); omitted when unset. */
  single?: { ledger?: boolean; spawn?: boolean } & Record<string, unknown>;
  /** `models` in the user config (docs/orchestrator.md 12); omitted when unset. */
  models?: Record<string, unknown>;
  /** `profiles` in the user config (named model profiles, `--profile`); omitted when unset. */
  profiles?: Record<string, unknown>;
  /** `bashReview` in the user config (the Bash safety review; default: omitted, i.e. on with Jev, which the fake classifier answers). */
  bashReview?: Record<string, unknown>;
  /** `mainCache` in the user config (main's prompt cache while a task runs: warming override, keepalive); omitted when unset. */
  mainCache?: unknown;
  /** `mainCompaction` in the user config; omitted when unset. */
  mainCompaction?: unknown;
  /** `direct` in the user config (lean tools, native read/edit in direct mode); omitted when unset. */
  direct?: Record<string, unknown>;
  /** `bashTimeout` in the user config (main's default bash timeout); omitted when unset. */
  bashTimeout?: Record<string, unknown>;
  /** Extra providers registered in the main session's model runtime before the session starts (e.g. a `models.main` target). */
  providers?: { provider: Parameters<ModelRuntime["registerNativeProvider"]>[0] }[];
  /** `ctx.mode` the extension sees (default: the SDK default, i.e. not "tui"). */
  mode?: "tui" | "rpc" | "print" | "json";
  /** Further extensions loaded after pi-orche (e.g. a stand-in for another extension that talks to it over `pi.events`). */
  extraExtensions?: ExtensionFactory[];
  /** Discover skills as `pi` does (global `<agentDir>/skills`, project `.pi/skills`, packages from `settings.packages`); default off (`noSkills`). */
  discoverSkills?: boolean;
  /** Pi settings of the session next to the harness default (compaction off), e.g. `{ retry: { baseDelayMs: 1 } }`. */
  settings?: Record<string, unknown>;
  /** The `pi` API pi-orche gets (default: Pi's own), e.g. to stand in for an older Pi host's events. */
  wrapOrche?: (pi: ExtensionAPI) => ExtensionAPI;
  /** Further `ctx.ui` methods (e.g. `select` for orche_task's approval dialog); notify, setStatus and setWidget stay recorded. */
  ui?: Partial<ExtensionUIContext>;
  /** Bind no UI context (Pi's no-op UI, `ctx.hasUI` false) while keeping `mode`; nothing is recorded then. */
  noUi?: boolean;
}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "orche-ext-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(cwd, "greeting.txt"), "hello world\n");
  const main = await fauxRuntime(options.mainSteps);
  const orche = await fauxRuntime(options.orcheSteps);
  main.runtime.registerNativeProvider(orche.faux.provider);
  for (const extra of options.providers ?? []) main.runtime.registerNativeProvider(extra.provider);
  // No network in tests: Jev is a fake that answers yes unless a test scripts it (test/helpers/classifier.ts).
  const classifier = createFakeClassifier();
  installFakeClassifier(main.runtime, classifier);
  installFakeClassifier(orche.runtime, classifier);
  if (options.writeUserConfig !== false) {
    const records = options.records === true ? {} : options.records === undefined || options.records === false ? { enabled: false } : options.records;
    await writeFile(join(agentDir, "orche.config.json"), JSON.stringify({ routes: {}, default: { model: orche.route.model }, records, ...(options.taskContext ? { taskContext: options.taskContext } : {}), ...(options.single ? { single: options.single } : {}), ...(options.models ? { models: options.models } : {}), ...(options.profiles ? { profiles: options.profiles } : {}), ...(options.bashReview ? { bashReview: options.bashReview } : {}), ...(options.direct ? { direct: options.direct } : {}), ...(options.mainCompaction !== undefined ? { mainCompaction: options.mainCompaction } : {}), ...(options.bashTimeout ? { bashTimeout: options.bashTimeout } : {}), ...(options.mainCache !== undefined ? { mainCache: options.mainCache } : {}), ...(options.mainMode === "unset" ? {} : { mainMode: options.mainMode ?? "single" }) }));
  }
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, ...options.settings });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: !options.discoverSkills, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    // Most fixtures deliberately keep main/worker scripts isolated; inheritance regressions opt in.
    extensionFactories: [orcheFactory(options, agentDir, main.runtime, orche.runtime), ...(options.extraExtensions ?? [])],
  });
  await resourceLoader.reload();
  for (const [name, value] of Object.entries(options.flags ?? {})) resourceLoader.getExtensions().runtime.flagValues.set(name, value);
  const model = main.runtime.getModel(main.faux.provider.id, main.faux.getModel().id)!;
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime: main.runtime, model, thinkingLevel: "off",
    resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
  });
  const notifications: Harness["notifications"] = [];
  const statuses: Harness["statuses"] = [];
  const widgets: Harness["widgets"] = [];
  // Only the UI methods the extension uses; notify, setStatus and setWidget are recorded.
  const uiContext = {
    ...options.ui,
    notify: (message: string, type?: string) => { notifications.push({ message, type }); },
    setStatus: (key: string, text?: string) => { statuses.push({ key, ...(text === undefined ? {} : { text }) }); },
    setWidget: (key: string, lines?: readonly string[]) => { widgets.push({ key, ...(lines === undefined ? {} : { lines }) }); },
  } as unknown as ExtensionUIContext;
  await session.bindExtensions({ ...(options.noUi ? {} : { uiContext }), ...(options.mode ? { mode: options.mode } : {}) });
  return {
    session, runtime: main.runtime, cwd, agentDir, main, orche, classifier, notifications, statuses, widgets,
    async dispose() {
      session.dispose();
      // Late writes of a worker that is still winding down (records, transcripts) can race the removal: retry it.
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

function orcheFactory(options: Parameters<typeof createHarness>[0], agentDir: string, mainRuntime: ModelRuntime, orcheRuntime: ModelRuntime): ExtensionFactory {
  const factory = createOrcheExtension({ agentDir, inheritProviders: false, createRuntime: async () => options.inheritMainModel || options.writeUserConfig === false ? mainRuntime : orcheRuntime, ...options.extension });
  const wrap = options.wrapOrche;
  return wrap ? pi => factory(wrap(pi)) : factory;
}
