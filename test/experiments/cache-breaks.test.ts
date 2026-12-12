import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cachePairs } from "../../experiments/stage-eval/cache-breaks.js";
import { IMAGE_CONTEXT_LIMITS } from "../../src/pi/image-context.js";

const timestamp = new Date(0).toISOString();
function answer(id: string, parentId: string | null, at: number, read: number, thinkingLevel = "high"): SessionEntry {
  const message = fauxAssistantMessage("ok");
  return { type: "message", id, parentId, timestamp, message: { ...message, timestamp: at, thinkingLevel,
    usage: { ...message.usage, input: 0, cacheRead: read, cacheWrite: 20_000 - read } } } as SessionEntry;
}

it("compares the actual assistant ancestor across restored model choices; respects branch resets, window and noise floor", () => {
  const entries: SessionEntry[] = [answer("base", null, 1, 12_000),
    { type: "model_change", id: "idle", parentId: "base", timestamp, provider: "other", modelId: "idle" },
    answer("different", "idle", 2, 0, "medium"), answer("same", "idle", 3, 20_000 - 1024),
    { type: "branch_summary", id: "reset", parentId: "same", timestamp, summary: "new", fromId: "different" },
    answer("fresh", "reset", 4, 0), answer("outside", "fresh", 5, 0)];
  const seen = new Set<string>();
  expect([...cachePairs(entries, 2, 5, seen)]).toMatchObject([
    { boundary: "effort", missed: 20_000, zero: true }, { boundary: "reselected, same effort", missed: 0, zero: false },
  ]);
  expect([...cachePairs(entries, 2, 5, seen)]).toEqual([]);
});

it("separates a normal image addition from a real batch prune", () => {
  const entries = [answer("0", null, 0, 0)];
  const end = IMAGE_CONTEXT_LIMITS.maxImages + 1;
  for (let n = 1; n <= end; n++) {
    const id = `result-${n}`;
    entries.push({ type: "message", timestamp, id, parentId: String(n - 1), message: { role: "toolResult", toolName: "read", toolCallId: id,
      timestamp: n, isError: false, content: [{ type: "image", mimeType: "image/png", data: "YQ==" }] } });
    entries.push(answer(String(n), id, n, n === end ? 3000 : 20_000));
  }
  expect([...cachePairs(entries, end - 1, end + 1)]).toMatchObject([
    { boundary: "image added", missed: 0 }, { boundary: "image prune", missed: 17_000 },
  ]);
});
