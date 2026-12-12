/**
 * `models.main` (docs/orchestrator.md 12): the Pi session's own model and thinking, applied when a fresh session starts.
 *
 * Pi's extension API sets them for the current session without changing the configured default (`pi.setModel`, which returns
 * false when the provider has no credentials, and `pi.setThinkingLevel`, clamped to the model; ExtensionAPI in Pi's
 * `core/extensions/types.d.ts`, used the same way by Pi's `examples/extensions/preset.ts`). The model comes from the session's own
 * registry (`ctx.modelRegistry.find`), so a provider that another Pi extension registers is found too.
 *
 * Applied only at `session_start` with reason `startup` (Pi started) or `new` (`/new`; Pi itself then starts from the default
 * model again), only on a session without messages or model/thinking changes of its own, and not when the command line chose
 * the model (`--model`, `--models`, `--provider`, `--thinking`). A resumed, forked or reloaded session keeps its model, and
 * nothing re-applies it later: a model or thinking level the user picks during the session (`/model`, the cycle keys) stays.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { cacheAgeLimitMs } from "../orchestration/cache-cost.js";
import { needsCacheEffortProtection, supportsCachePreservingEffort } from "../pi/cache-effort.js";
import { effortMappingFor } from "../pi/effort-mapping.js";
import { DEFAULT_PROFILE, findProfile, INHERIT_MAIN, inheritsMain, inheritsMainThinking, profileNames, profileTiers, tierThinking, type ModelProfile, type ModelTiers, type ProfileTiers, type RouteSettings, type TierSettings } from "../orchestration/routing.js";
import { withExtendedContext } from "../pi/extended-context.js";
import { THINKING_LEVELS } from "../pi/thinking-levels.js";

/**
 * The thinking a tier that sets none of its own inherits from main (docs/orchestrator.md 12): main's current level, but not below
 * `floor` (models.main's thinking, else main's level at the last session start). Lowering main's thinking during the session (for
 * example to make main hand off faster) then does not lower the workers that only inherit it; raising it still raises them. A tier
 * that names main's thinking (`thinking: "main"`, `{ "model": "main" }` without a level) is not floored: it follows main exactly.
 * The worker's model clamps the result like any level.
 */
export function inheritedThinking(current: ThinkingLevel | undefined, floor: ThinkingLevel | undefined): ThinkingLevel | undefined {
  const rank = (level: ThinkingLevel | undefined) => level === undefined ? -1 : (THINKING_LEVELS as readonly string[]).indexOf(level);
  return rank(floor) > rank(current) ? floor : current;
}

export const MAIN_MODEL_START_REASONS: readonly string[] = ["startup", "new"];
/** Pi's command-line flags that choose the session's model or thinking (Pi's `cli/args.js`). */
export const MODEL_CLI_FLAGS: readonly string[] = ["--model", "--models", "--provider", "--thinking"];

export interface MainModelResult {
  /** What was applied, when it was. */
  applied?: { model: string; thinking?: string; contextWindow?: number };
  /** Why nothing was applied although `models.main` is set. */
  skipped?: string;
  /** Warnings for the user (ctx.ui.notify). */
  warnings: string[];
}

/** Why a session start keeps the session's own model (resumed, reloaded, forked, or with history of its own); undefined when fresh. */
export function freshStartSkip(ctx: Pick<ExtensionContext, "sessionManager">, reason: string): string | undefined {
  if (!MAIN_MODEL_START_REASONS.includes(reason)) return `the session was ${reason === "reload" ? "reloaded" : reason === "resume" ? "resumed" : reason === "fork" ? "forked" : reason} and keeps its own model`;
  // A fresh session holds only Pi's initial model and thinking entries (one each); more, or any message, is the session's own.
  const branch = ctx.sessionManager.getBranch();
  const count = (type: string) => branch.filter(entry => entry.type === type).length;
  if (count("message") > 0 || count("model_change") > 1 || count("thinking_level_change") > 1) return "the session already has its own history or model choice";
  return undefined;
}
/** What the command line chose itself, each on its own: the model (`--model`, `--models`, `--provider`) and the thinking (`--thinking`). */
export function cliChoice(argv: readonly string[] = process.argv): { model: boolean; thinking: boolean } {
  return { model: argv.some(arg => arg === "--model" || arg === "--models" || arg === "--provider" || /^--(?:model|models|provider)=/.test(arg)), thinking: argv.some(arg => arg === "--thinking" || arg.startsWith("--thinking=")) };
}

export async function applyMainModel(
  pi: Pick<ExtensionAPI, "setModel" | "setThinkingLevel" | "getThinkingLevel">,
  ctx: Pick<ExtensionContext, "modelRegistry" | "sessionManager">,
  reason: string,
  tier: RouteSettings | undefined,
  argv: readonly string[] = process.argv,
): Promise<MainModelResult> {
  if (!tier) return { warnings: [] };
  const skip = freshStartSkip(ctx, reason);
  if (skip && !MAIN_MODEL_START_REASONS.includes(reason)) return { skipped: skip, warnings: [] };
  const flag = argv.find(arg => MODEL_CLI_FLAGS.includes(arg));
  if (flag) return { skipped: `the command line chose the model (${flag})`, warnings: [] };
  if (skip) return { skipped: skip, warnings: [] };
  const slash = tier.model.indexOf("/");
  const found = ctx.modelRegistry.find(tier.model.slice(0, slash), tier.model.slice(slash + 1));
  if (!found) return { skipped: `${tier.model} is not in Pi's model list`, warnings: [`orche: models.main ${tier.model} is not in Pi's model list (see /model); keeping the session's model.`] };
  // extendedContext: the same larger window orche gives its workers (src/pi/extended-context.ts); off: the model's own window.
  const model = withExtendedContext(found, tier.extendedContext).model;
  if (!await pi.setModel(model)) return { skipped: `${tier.model} has no credentials`, warnings: [`orche: models.main ${tier.model} has no configured credentials; keeping the session's model.`] };
  if (tier.thinking) pi.setThinkingLevel(tier.thinking);
  return { applied: { model: tier.model, thinking: pi.getThinkingLevel(), contextWindow: model.contextWindow }, warnings: [] };
}

/** A one-shot profile restores the idle model without sending it a request. Inspect the last actual reply on this branch,
 * not the intervening model_change entries. Only a recent cache read on the same transport is evidence of a warm prefix. */
function warmProfileEffort(branch: readonly SessionEntry[], model: NonNullable<ExtensionContext["model"]>, requested: ThinkingLevel): ThinkingLevel | undefined {
  if (!needsCacheEffortProtection(model) || supportsCachePreservingEffort(model)) return undefined;
  const last = branch.findLast(entry => entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "context_edit" ||
    (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "system")));
  if (last?.type !== "message" || last.message.role !== "assistant") return undefined;
  const m = last.message, level = m.thinkingLevel, age = Date.now() - m.timestamp;
  if (m.provider !== model.provider || m.api !== model.api || m.model !== model.id || (m.responseModel && m.responseModel !== model.id) ||
      m.stopReason === "error" || m.stopReason === "aborted" || !(m.usage?.cacheRead > 0) || !(age >= 0 && age <= cacheAgeLimitMs(model)) ||
      !level || clampThinkingLevel(model, level) !== level) return undefined;
  const names = effortMappingFor(model).names;
  return names[level] === names[clampThinkingLevel(model, requested)] ? undefined : level;
}

/**
 * Direct mode's model and effort (docs/direct-mode.md "Profiles"): in direct, main is the orchestrator (`orchestrator = main`), so
 * main runs on the profile's orchestrator tier of orche.config.json, resolved as orche_task resolves it (routing.ts profileTiers:
 * `profiles.<name>.orchestrator`, then `models.orchestrator`; `null` drops the profile's own; `{ "model": "main" }` keeps main's
 * model). The first candidate Pi can use wins (in Pi's model list, with credentials; `extendedContext` as for workers); the rest
 * are warnings. Thinking: `effort` (`--effort`) over the tier's own level (`thinking: "main"` or none keeps main's). `keepModel` /
 * `keepThinking`: the command line chose them (`--model`, `--thinking`) and they stay, each on its own. `refuseEffort`: an
 * effort-only change the provider cannot make without losing its cached prefix (cache-effort.ts). `reentry` checks whether
 * switching away from the idle model actually returns to a warm one-shot profile.
 */
export async function applyDirectTier(
  pi: Pick<ExtensionAPI, "setModel" | "setThinkingLevel" | "getThinkingLevel">,
  ctx: Pick<ExtensionContext, "modelRegistry" | "model">,
  candidates: ProfileTiers["orchestrators"],
  options: {
    effort?: ThinkingLevel; keepModel?: boolean; keepThinking?: boolean;
    refuseEffort?: (model: ExtensionContext["model"], level: ThinkingLevel) => boolean;
    reentry?: { branch: readonly SessionEntry[]; keepEffort: boolean };
  } = {},
): Promise<{ model?: string; thinking?: string; source?: string; warnings: string[] }> {
  const warnings: string[] = [];
  const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  let chosen: { key: string; tier: TierSettings } | undefined;
  let switchedTo: ExtensionContext["model"];
  for (const [index, candidate] of candidates.entries()) {
    const next = candidates[index + 1];
    const fallback = next ? `trying ${next.key} ${next.tier.model}` : "keeping main's model";
    if (inheritsMain(candidate.tier) || options.keepModel) { chosen = candidate; break; }
    const slash = candidate.tier.model.indexOf("/");
    const found = ctx.modelRegistry.find(candidate.tier.model.slice(0, slash), candidate.tier.model.slice(slash + 1));
    if (!found) { warnings.push(`orche direct: ${candidate.key} ${candidate.tier.model} is not in Pi's model list (see /model); ${fallback}.`); continue; }
    const model = withExtendedContext(found, candidate.tier.extendedContext).model;
    const same = !!ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id && ctx.model.contextWindow === model.contextWindow;
    if (!same && !await pi.setModel(model)) { warnings.push(`orche direct: ${candidate.key} ${candidate.tier.model} has no configured credentials; ${fallback}.`); continue; }
    if (!same) switchedTo = model;
    chosen = candidate;
    break;
  }
  let level = options.effort ?? tierThinking(chosen?.tier);
  if (level && !options.keepThinking && switchedTo && options.reentry) {
    const warm = warmProfileEffort(options.reentry.branch, switchedTo, level);
    if (warm) {
      const why = `orche direct: ${switchedTo.provider}/${switchedTo.id} effort ${warm} → ${level} can invalidate the previous request's prompt cache.`;
      if (options.reentry.keepEffort) {
        warnings.push(`${why} mainCache.keepProfileEffort kept ${warm} instead of ${level}.`);
        level = warm;
      } else warnings.push(`${why} Applying the requested effort; set mainCache.keepProfileEffort to true to retain ${warm} instead.`);
    }
  }
  if (level && !options.keepThinking && level !== pi.getThinkingLevel()) {
    if (!switchedTo && options.refuseEffort?.(ctx.model, level)) warnings.push(`orche direct: thinking ${level} was NOT applied: this provider has no cache-preserving effort switch, so main keeps ${pi.getThinkingLevel()} on the same model (a new session or another model can start at ${level}).`);
    else pi.setThinkingLevel(level);
  }
  const model = chosen && !inheritsMain(chosen.tier) && !options.keepModel ? chosen.tier.model : current;
  return { ...(model ? { model } : {}), thinking: pi.getThinkingLevel(), ...(chosen ? { source: chosen.key } : {}), warnings };
}

/**
 * A configured orchestrator or worker tier: its own model, or main's model when it says `"main"` (INHERIT_MAIN); its own thinking
 * level, main's current thinking (`thinking: "main"`, shown with the level main has now), or the inherited one when it sets none.
 */
const describe = (route: TierSettings, inherited: string, main: { model?: string; current: string; thinking: string }) => inheritsMain(route)
  ? tierThinking(route) ? `main's model (${main.model ?? "no model selected"}) with thinking ${route.thinking}` : `main's model and thinking (${main.current})`
  : `${route.model} ${route.thinking === INHERIT_MAIN ? `with main's thinking (${main.thinking})` : route.thinking ?? `(thinking: ${inherited})`}${route.extendedContext ? ", extended context" : ""}`;
/** Where a tier is configured (`models.worker`, `profiles.fast.worker`), and whether it names main's model or thinking. */
const tierSource = (key: string, route: TierSettings) => `config ${key}${inheritsMain(route) ? ' "main"' : route.thinking === INHERIT_MAIN ? ' (thinking "main")' : ""}`;
/**
 * The tiers main's current thinking reaches at the next hand-off: the orchestrator unless it sets a level of its own; the worker
 * directly when it names main's thinking, else through the orchestrator when it sets no level and the orchestrator takes main's.
 * The advisor likewise, when `single.advisor` is on (`advisor`).
 */
export function mainThinkingReach(tiers: ModelTiers | undefined, advisor = false): string[] {
  const orchestrator = !tierThinking(tiers?.orchestrator);
  const reach = (tier: "worker" | "advisor", route: TierSettings | undefined) =>
    inheritsMainThinking(route) ? [tier] : !tierThinking(route) && orchestrator ? [`${tier} (through the orchestrator)`] : [];
  return [
    ...(orchestrator ? ["orchestrator"] : []),
    ...reach("worker", tiers?.worker),
    ...(advisor ? reach("advisor", tiers?.advisor) : []),
  ];
}

/** What `/orche models` shows: the main session now, the config tiers, and what happened to `models.main` at session start. */
export interface ModelTiersView {
  /** The main session's model now (`provider/id`) and thinking. */
  main?: string;
  thinking?: string;
  /** The floor of implicit thinking inheritance ({@link inheritedThinking}) and where it comes from. */
  thinkingFloor?: { level: string; source: "models.main" | "session start" };
  mode: string;
  /** The profile in force (`--profile`; default `default`) and the config's profiles (routing.ts profileTiers). */
  profile?: string;
  profiles?: Readonly<Record<string, ModelProfile>>;
  path?: string;
  error?: string;
  tiers?: ModelTiers;
  /** `single.advisor` of the config file (default off). */
  advisor?: boolean;
  atStart: { configured?: RouteSettings; applied?: MainModelResult["applied"]; skipped?: string };
}

/** The text of `/orche models`: each tier's model and where it comes from (config, inherited, Pi). */
export function formatModelTiers(view: ModelTiersView): string {
  const current = view.main ? `${view.main} ${view.thinking ?? "off"}` : "no model selected";
  const configuredMain = view.tiers?.main;
  const applied = view.atStart.applied;
  const mainSource = applied
    ? applied.model === view.main ? "config models.main (applied at session start)" : `Pi: chosen during the session (models.main ${applied.model} was applied at start)`
    : configuredMain
      ? `Pi (models.main ${configuredMain.model} not applied: ${view.atStart.configured ? view.atStart.skipped ?? "not applied" : "set after this session started; applies from the next new session"})`
      : "Pi (no models.main)";
  const main = { ...(view.main ? { model: view.main } : {}), current, thinking: view.thinking ?? "off" };
  // The tiers of the profile in force, by the resolver orche_task uses (routing.ts profileTiers): its own tier, then the
  // top-level models tier, then inheritance. A profile the config does not define is shown as such; orche_task refuses it.
  const profile = view.profile ?? DEFAULT_PROFILE;
  let tiers: ProfileTiers;
  let unknownProfile: string | undefined;
  try { tiers = profileTiers(view.tiers, view.profiles, profile); }
  catch (error) { unknownProfile = error instanceof Error ? error.message : String(error); tiers = profileTiers(view.tiers, view.profiles); }
  const orchestrator = tiers.orchestrators[0];
  const worker = tiers.worker;
  const advisor = tiers.advisors[0];
  const reach = mainThinkingReach({ ...view.tiers, orchestrator: orchestrator?.tier, worker: worker?.tier, advisor: advisor?.tier } as ModelTiers, !!view.advisor);
  const modelOf = (tier: TierSettings | undefined) => tier && !inheritsMain(tier) ? tier.model : view.main ?? "main's model";
  const orchestratorModel = modelOf(orchestrator?.tier);
  const fallback = (candidates: ProfileTiers["orchestrators"]) => candidates.length > 1 ? `; unresolvable: ${candidates[1]!.key}` : "";
  const names = profileNames(view.profiles);
  const describeProfile = (name: string) => {
    if (name === DEFAULT_PROFILE) return `${name} (the top-level models)`;
    const own = findProfile(view.profiles, name);
    const keys = [...(["orchestrator", "worker", "advisor"] as const).filter(key => own && Object.hasOwn(own, key)).map(key => own![key] === null ? `${key}: unset` : `${key}: ${own![key]!.model}`), ...(own?.routes && Object.keys(own.routes).length ? [`routes: ${Object.keys(own.routes).join(", ")}`] : [])];
    return `${name} (${keys.join(", ") || "no overrides"}${own?.legacy ? "; from the former models.strong-* tiers" : ""})`;
  };
  return [
    `orche models (${view.path ?? "no orche config file"}${view.error ? `; config error: ${view.error}` : ""}; mode ${view.mode}; profile ${profile}):`,
    `- main: ${current} — ${mainSource}`,
    `- orchestrator (orche_task explore/answer/implement/verify): ${orchestrator ? `${describe(orchestrator.tier, "main's", main)} — ${tierSource(orchestrator.key, orchestrator.tier)}${fallback(tiers.orchestrators)}` : `inherited from main (${current})`}`,
    `- worker (orche_spawn sub-workers, the fresh verifier included): ${worker ? `${describe(worker.tier, "the orchestrator's", main)} — ${tierSource(worker.key, worker.tier)}` : `inherited from the orchestrator (${orchestratorModel})`}`,
    `- advisor (single.advisor ${view.advisor ? "on" : "off"}: one read-only plan review per orche_task explore/answer/implement/verify assignment): ${advisor ? `${describe(advisor.tier, "the orchestrator's", main)} — ${tierSource(advisor.key, advisor.tier)}${fallback(tiers.advisors)}` : `inherited from the orchestrator (${orchestratorModel})`}${view.advisor ? "" : "; turn it on with \"single\": { \"advisor\": true }"}`,
    ...(view.mode === "direct" ? [] : [`- main's thinking (${view.thinking ?? "off"}) reaches at each hand-off: ${reach.length ? reach.join(", ") : "no tier (each sets its own level)"}${reach.length ? "; a model that lacks the level runs the nearest one it supports (Pi's clamp; the task result and run.json record the level used)" : ""}`]),
    ...(view.mode === "direct" || !view.thinkingFloor ? [] : [`- thinking floor ${view.thinkingFloor.level} (${view.thinkingFloor.source === "models.main" ? "models.main's thinking" : "main's level at session start"}): a tier that sets no thinking of its own takes main's current thinking but not below it, so lowering main's thinking does not lower it; thinking "main" (or { "model": "main" } without a level) follows main exactly; give a tier its own level (e.g. "thinking": "high") to keep it independent of main`]),
    `- game-asset, video: their own routes${profile !== DEFAULT_PROFILE && findProfile(view.profiles, profile)?.routes ? ` (profiles.${profile}.routes over the top-level routes)` : " (models does not apply)"}`,
    `- profiles (select with --profile <name>; omitted: ${DEFAULT_PROFILE}): ${names.map(describeProfile).join("; ")}`,
    ...(unknownProfile ? [`Profile ${profile} is not defined: orche_task refuses it until it is defined or another profile is selected (/orche mode <mode> --profile <name>). ${unknownProfile}`] : []),
    ...(tiers.orchestrators.length || worker || tiers.advisors.length ? ["A configured model that orche's runtime cannot resolve is replaced by the inherited one, with a warning in the task result."] : []),
    ...(view.mode === "direct" ? ["Direct mode: main is the orchestrator: it runs on the profile's orchestrator tier (at a fresh start and with /orche mode direct [--profile NAME] [--effort LEVEL]; models.main only when no orchestrator tier is set), and its orche_spawn sub-workers on the worker tier."] : []),
  ].join("\n");
}
