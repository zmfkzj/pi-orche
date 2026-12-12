/** Main sessions only. Read-only, no prompts, tool arguments, paths or session IDs in the report. See docs/main-cache.md. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { OMITTED_TOOL_IMAGE, planImageContext } from "../../src/pi/image-context.js";

const prompt = (m: AssistantMessage) => m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
const usable = (m: AssistantMessage) => m.stopReason !== "error" && m.stopReason !== "aborted" && Number.isFinite(m.timestamp) && m.usage && prompt(m) > 0;

/** Follow the branch, not file order. Two model_change entries between profile calls need not mean two different models answered. */
export function* cachePairs(entries: SessionEntry[], start: number, end: number, seen = new Set<string>()) {
  const byId = new Map(entries.map(e => [e.id, e]));
  // Rebuild the actual projection only at an image boundary. A new screenshot alone does not imply a prune.
  const omitted = (leaf: string | null) => {
    const messages = buildSessionProjection(entries, leaf, byId).entries.flatMap(e => e.messages);
    return planImageContext(messages).messages.reduce((n, m) => n + (m.role === "toolResult"
      ? m.content.filter(b => b.type === "text" && b.text === OMITTED_TOOL_IMAGE).length : 0), 0);
  };
  for (const e of entries) {
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    const m = e.message, key = `${e.id}:${m.timestamp}`;
    if (!usable(m) || m.timestamp < start || m.timestamp >= end || seen.has(key)) continue;
    seen.add(key);
    let system = false, edit = false, image = false, user = false, selected = false;
    let id = e.parentId, remaining = entries.length;
    while (id && remaining-- > 0) {
      const a = byId.get(id);
      if (!a || a.type === "compaction" || a.type === "branch_summary") break;
      id = a.parentId;
      edit ||= a.type === "context_edit";
      selected ||= a.type === "model_change";
      if (a.type !== "message") continue;
      const p = a.message;
      system ||= p.role === "system";
      image ||= p.role === "toolResult" && p.content.some(b => b.type === "image");
      user ||= p.role === "user";
      if (p.role !== "assistant") continue;
      if (!usable(p) || p.timestamp > m.timestamp) break;
      const changed = p.provider !== m.provider || p.api !== m.api || p.model !== m.model || (p.responseModel ?? p.model) !== (m.responseModel ?? m.model);
      const boundary = changed ? "model" : system ? "system/tools" : edit ? "context edit" :
        p.thinkingLevel !== m.thinkingLevel ? "effort" : selected ? "reselected, same effort" :
        image ? (omitted(e.parentId) > omitted(a.parentId) ? "image prune" : "image added") : user ? "user" : "other";
      const missed = Math.min(prompt(p), prompt(m)) - m.usage.cacheRead;
      yield { model: `${m.provider}/${m.model}`, boundary, missed: missed > 1024 ? missed : 0, zero: m.usage.cacheRead === 0 };
      break;
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const days = Number(process.argv[2] ?? 7), end = process.argv[3] ? Date.parse(process.argv[3]) : Date.now();
  if (!Number.isFinite(days) || days <= 0 || !Number.isFinite(end)) throw new Error("Usage: tsx experiments/stage-eval/cache-breaks.ts [days] [end-ISO]");
  const start = end - days * 86_400_000;
  const root = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions");
  const seen = new Set<string>();
  const totals = new Map<string, { pairs: number; misses: number; over10k: number; zero: number; missedTokens: number }>();
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const file = join(root, name);
    if (!name.endsWith(".jsonl") || statSync(file).mtimeMs < start) continue;
    const entries = parseSessionEntries(readFileSync(file, "utf8")).filter(e => e.type !== "session");
    for (const pair of cachePairs(entries, start, end, seen)) {
      const key = `${pair.model} · ${pair.boundary}`;
      const row = totals.get(key) ?? { pairs: 0, misses: 0, over10k: 0, zero: 0, missedTokens: 0 };
      row.pairs++;
      if (pair.missed) row.misses++;
      if (pair.missed > 10_000) row.over10k++;
      if (pair.zero) row.zero++;
      row.missedTokens += pair.missed;
      totals.set(key, row);
    }
  }
  console.log(new Date(start).toISOString(), "to", new Date(end).toISOString(), "(exclusive)");
  console.table(Object.fromEntries([...totals].sort((a, b) => b[1].missedTokens - a[1].missedTokens)));
}
