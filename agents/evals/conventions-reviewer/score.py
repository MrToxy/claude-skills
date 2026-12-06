#!/usr/bin/env python3
"""Scores conventions-reviewer reports against the golden cases.

    score.py <results-dir>    score the <case>.json files `claude -p --output-format json` wrote
    score.py --self-test      check the scorer itself against synthetic reports

A reported finding matches an expected one when the file is equal, the line is within the
expected range ±LINE_SLACK, the tier is one of the expected tiers, and `enforce` equals the
expected one when the case states it. Several reported findings
may match one expected finding (e.g. a glossary alias flagged in the file name and in the
function name). A reported finding that matches nothing in `expected` or `allowed` is a false
positive. A case passes when every expected finding is matched, there are no false positives,
`pass` agrees with `findings`, and a case marked `rerun` returns `"cache": "unchanged"` the
second time.
"""
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LINE_SLACK = 2


def extract_report(text):
    """The last ```json block if there is one (prose around it may contain braces), else the
    outermost braces."""
    blocks = re.findall(r"```json\s*(\{.*?\})\s*```", text, re.S)
    candidates = [blocks[-1]] if blocks else []
    start, end = text.find("{"), text.rfind("}")
    if start != -1 and end > start:
        candidates.append(text[start : end + 1])
    for candidate in candidates:
        try:
            return json.loads(candidate)
        except json.JSONDecodeError:
            continue
    return None


def matches(finding, expected):
    line = finding.get("line") or 1
    low, high = expected["lines"]
    return (
        finding.get("file") == expected["file"]
        and low - LINE_SLACK <= line <= high + LINE_SLACK
        and finding.get("tier") in expected["tiers"]
        and expected.get("enforce", finding.get("enforce")) == finding.get("enforce")
    )


def score_report(spec, report, rerun_report=None):
    if report is None:
        return {"pass": False, "error": "no parseable report", "recall": 0.0, "precision": 0.0,
                "missed": spec["expected"], "falsePositives": []}
    findings = report.get("findings") or []
    expected, allowed = spec["expected"], spec.get("allowed", [])
    missed = [e for e in expected if not any(matches(f, e) for f in findings)]
    false_positives = [f for f in findings if not any(matches(f, e) for e in expected + allowed)]
    errors = []
    if report.get("pass") != (len(findings) == 0):
        errors.append("`pass` disagrees with `findings`")
    if spec.get("rerun"):
        if rerun_report is None:
            errors.append("rerun: no parseable report")
        elif rerun_report.get("cache") != "unchanged":
            errors.append("rerun: cache was not reused")
    return {
        "pass": not missed and not false_positives and not errors,
        "error": "; ".join(errors) or None,
        "recall": (len(expected) - len(missed)) / len(expected) if expected else 1.0,
        "precision": (len(findings) - len(false_positives)) / len(findings) if findings else 1.0,
        "missed": missed,
        "falsePositives": false_positives,
    }


def load_run(path):
    """Report + usage from one `claude -p --output-format json` output file."""
    if not path.exists():
        return None, {}
    try:
        raw = json.loads(path.read_text())
    except json.JSONDecodeError:
        return extract_report(path.read_text()), {}
    usage = raw.get("usage") or {}
    tokens = sum(usage.get(k, 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"))
    return extract_report(raw.get("result") or ""), {
        "tokens": tokens, "costUsd": raw.get("total_cost_usd"), "durationMs": raw.get("duration_ms"), "turns": raw.get("num_turns"),
    }


def score_results(results_dir):
    rows = []
    for case_dir in sorted((HERE / "cases").iterdir()):
        name = case_dir.name
        if not (results_dir / f"{name}.json").exists():
            continue
        spec = json.loads((case_dir / "case.json").read_text())
        report, usage = load_run(results_dir / f"{name}.json")
        rerun_report, rerun_usage = load_run(results_dir / f"{name}.rerun.json")
        result = score_report(spec, report, rerun_report)
        rows.append({"case": name, **result, "usage": usage, "rerunUsage": rerun_usage or None})

    expected_total = sum(len(json.loads((HERE / "cases" / r["case"] / "case.json").read_text())["expected"]) for r in rows)
    missed_total = sum(len(r["missed"]) for r in rows)
    summary = {
        "passed": sum(r["pass"] for r in rows),
        "cases": len(rows),
        "recall": (expected_total - missed_total) / expected_total if expected_total else 1.0,
        "falsePositives": sum(len(r["falsePositives"]) for r in rows),
        "tokens": sum(r["usage"].get("tokens", 0) for r in rows),
        "costUsd": round(sum((r["usage"].get("costUsd") or 0) + ((r["rerunUsage"] or {}).get("costUsd") or 0) for r in rows), 2),
        "rows": rows,
    }
    (results_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")

    for r in rows:
        mark = "PASS" if r["pass"] else "FAIL"
        cache = f"  rerun {r['rerunUsage']['tokens']} tok" if r["rerunUsage"] else ""
        print(f"{mark}  {r['case']:<22} recall {r['recall']:.2f}  precision {r['precision']:.2f}  {r['usage'].get('tokens', 0)} tok{cache}")
        for m in r["missed"]:
            print(f"      missed: {m['file']}:{m['lines']} {m['tiers']} ({m['why']})")
        for f in r["falsePositives"]:
            print(f"      false positive: {f.get('file')}:{f.get('line')} [{f.get('tier')}] {f.get('rule')}")
        if r["error"]:
            print(f"      {r['error']}")
    print(f"\n{summary['passed']}/{summary['cases']} cases pass · recall {summary['recall']:.2f} · "
          f"{summary['falsePositives']} false positives · {summary['tokens']} tokens · ${summary['costUsd']}")
    print(f"summary: {results_dir / 'summary.json'}")


def self_test():
    """Synthetic reports with known scores; the scorer must grade each one correctly."""
    failures = []

    def check(label, condition):
        if not condition:
            failures.append(label)

    def perfect(spec):
        findings = [{"file": e["file"], "line": e["lines"][0], "tier": e["tiers"][0], "enforce": e.get("enforce")}
                    for e in spec["expected"]]
        return {"pass": not findings, "findings": findings, "cache": {}}

    for case_dir in sorted((HERE / "cases").iterdir()):
        spec = json.loads((case_dir / "case.json").read_text())
        name, rerun = case_dir.name, {"cache": "unchanged"}
        check(f"{name}: perfect report passes", score_report(spec, perfect(spec), rerun)["pass"])

        noisy = perfect(spec)
        noisy["findings"].append({"file": "src/nowhere.ts", "line": 1, "tier": "inferred"})
        noisy["pass"] = False
        result = score_report(spec, noisy, rerun)
        check(f"{name}: spurious finding fails", not result["pass"] and len(result["falsePositives"]) == 1)

        if spec["expected"]:
            check(f"{name}: empty report fails", not score_report(spec, {"pass": True, "findings": []}, rerun)["pass"])
            e = spec["expected"][0]
            wrong_tier = perfect(spec)
            wrong_tier["findings"][0]["tier"] = "not-a-tier"
            check(f"{name}: wrong tier fails", not score_report(spec, wrong_tier, rerun)["pass"])
            if "enforce" in e:
                wrong_enforce = perfect(spec)
                wrong_enforce["findings"][0]["enforce"] = "semantic" if e["enforce"] == "lint" else "lint"
                check(f"{name}: wrong enforce fails", not score_report(spec, wrong_enforce, rerun)["pass"])
            far = perfect(spec)
            far["findings"][0]["line"] = e["lines"][1] + LINE_SLACK + 1
            check(f"{name}: line outside slack fails", not score_report(spec, far, rerun)["pass"])
            near = perfect(spec)
            near["findings"][0]["line"] = e["lines"][1] + LINE_SLACK
            check(f"{name}: line inside slack passes", score_report(spec, near, rerun)["pass"])
            lying = perfect(spec)
            lying["pass"] = True
            check(f"{name}: pass=true with findings fails", not score_report(spec, lying, rerun)["pass"])

        if spec.get("rerun"):
            check(f"{name}: cache miss on rerun fails", not score_report(spec, perfect(spec), {"cache": {}})["pass"])

    check("fenced report parses", extract_report('Report:\n```json\n{"pass": true}\n```') == {"pass": True})
    check("prose without json is no report", extract_report("all done") is None)
    check("braces in prose around a fenced report",
          extract_report('Use `{ orderId }`.\n```json\n{"pass": false}\n```\nSee { x }.') == {"pass": False})
    check("no report fails", not score_report({"expected": []}, None)["pass"])

    for f in failures:
        print(f"FAIL  {f}")
    print(f"self-test: {'ok' if not failures else f'{len(failures)} failures'}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    elif len(sys.argv) == 2:
        score_results(Path(sys.argv[1]).resolve())
    else:
        print(__doc__)
        sys.exit(2)
