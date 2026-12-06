"""
Direct-mode behaviour metrics of stage-evaluation studies (experiments/stage-eval), from the preserved raw files of the primary runs
(runs/<task>/<arm>/r<n>; kept infra/interrupted attempts are excluded), for the direct-lean-2026-12-07 comparison
(docs/stage-eval-direct-lean-2026-12-07.md):
- first main request size (bytes of the first wire request of the run) and the tools it declared;
- bash calls, bash results that hit a timeout, and those that carry orche's default-timeout note (main's bashTimeout);
- orche_spawn calls and the sub-workers they ran; context_prune calls and the context_edit entries in the main transcript;
- compactions in the main transcript; edit calls and rejected edits;
- per-task outcomes per repeat (P primary pass, g graded pass but not primary, f fail) and wall time.

    python3 experiments/stage-eval/direct-lean-metrics.py <study dir>[:<arm>,...] [<study dir>[:<arm>,...] ...] > out.json
"""
import glob, json, os, re, statistics, sys


def session_files(run):
    return sorted(glob.glob(os.path.join(run, "sessions", "**", "*.jsonl"), recursive=True))


def main_transcript(run, meta):
    files = session_files(run)
    sid = meta.get("sessionId")
    for f in files:
        if sid and sid in os.path.basename(f):
            return f
    return files[0] if files else None


def run_metrics(run):
    meta = json.load(open(os.path.join(run, "meta.json")))
    out = dict(primary=meta.get("primaryPass") is True, graded=(meta.get("grade") or {}).get("passed") is True, terminal=meta.get("terminal"), wallS=(meta.get("wallMs") or 0) / 1000,
               firstRequestBytes=None, firstRequestTools=None, bashCalls=0, bashTimeouts=0, bashDefaultTimeouts=0, spawnCalls=0, subWorkers=0,
               contextPruneCalls=0, contextEdits=0, compactions=0, editCalls=0, editErrors=0, requests=0)
    wire = os.path.join(run, "wire.jsonl")
    if os.path.exists(wire):
        entries = [json.loads(line) for line in open(wire) if line.strip()]
        out["requests"] = len(entries)
        if entries:
            first = sorted(entries, key=lambda e: e.get("at") or 0)[0]
            out["firstRequestBytes"] = first.get("bytes")
            out["firstRequestTools"] = first.get("tools")
    path = main_transcript(run, meta)
    if path:
        names = {}
        for line in open(path):
            try:
                e = json.loads(line)
            except Exception:
                continue
            if e.get("type") == "context_edit":
                out["contextEdits"] += 1
            if e.get("type") == "compaction":
                out["compactions"] += 1
            m = e.get("message") or {}
            if m.get("role") == "assistant":
                for c in m.get("content") or []:
                    if c.get("type") == "toolCall":
                        names[c.get("id")] = c.get("name")
                        n = c.get("name")
                        out["bashCalls"] += n == "bash"
                        out["spawnCalls"] += n == "orche_spawn"
                        out["contextPruneCalls"] += n == "context_prune"
                        out["editCalls"] += n == "edit"
            if m.get("role") == "toolResult":
                name = m.get("toolName") or names.get(m.get("toolCallId"))
                text = "".join(c.get("text", "") for c in m.get("content") or [] if c.get("type") == "text")
                if name == "bash" and re.search(r"Command timed out after \d+", text):
                    out["bashTimeouts"] += 1
                if name == "bash" and "main session's default of" in text:
                    out["bashDefaultTimeouts"] += 1
                if name == "edit" and m.get("isError"):
                    out["editErrors"] += 1
                if name == "orche_spawn":
                    found = re.search(r"orche_spawn \(\w+\): (\d+) sub-worker", text)
                    out["subWorkers"] += int(found.group(1)) if found else 0
    return out


def main():
    result = {}
    for spec in sys.argv[1:]:
        study, _, arms = spec.partition(":")
        wanted = set(filter(None, arms.split(",")))
        for run in sorted(glob.glob(os.path.join(study, "runs", "*", "*", "r*"))):
            task, arm, name = run.split(os.sep)[-3:]
            if not re.fullmatch(r"r\d+", name) or (wanted and arm not in wanted) or not os.path.exists(os.path.join(run, "meta.json")):
                continue
            result.setdefault(arm, {}).setdefault(task, {})[name] = run_metrics(run)
    summary = {}
    for arm, tasks in result.items():
        runs = [m for t in tasks.values() for m in t.values()]
        sizes = [m["firstRequestBytes"] for m in runs if m["firstRequestBytes"]]
        keys = ["bashCalls", "bashTimeouts", "bashDefaultTimeouts", "spawnCalls", "subWorkers", "contextPruneCalls", "contextEdits", "compactions", "editCalls", "editErrors", "requests"]
        summary[arm] = dict(runs=len(runs), primary=sum(m["primary"] for m in runs), graded=sum(m["graded"] for m in runs),
                            firstRequestBytesMedian=statistics.median(sizes) if sizes else None, firstRequestBytesMin=min(sizes) if sizes else None, firstRequestBytesMax=max(sizes) if sizes else None,
                            **{key: sum(m[key] for m in runs) for key in keys},
                            perTask={task: "".join("P" if r["primary"] else "g" if r["graded"] else "f" for _, r in sorted(reps.items())) for task, reps in sorted(tasks.items())},
                            wallPerTask={task: [round(r["wallS"]) for _, r in sorted(reps.items())] for task, reps in sorted(tasks.items())},
                            terminals={task: [r["terminal"] for _, r in sorted(reps.items())] for task, reps in sorted(tasks.items())})
    json.dump({"summary": summary, "runs": result}, sys.stdout, indent=1)


if __name__ == "__main__":
    main()
