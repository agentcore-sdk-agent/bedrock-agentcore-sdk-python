"""Compare one SDK's results with every Evaluation test suite. Needs only the Python standard library.

Usage: python3 conformance/evaluation/check.py LABEL RESULTS.json [--lang {python,ts,rust}] [--quiet]

RESULTS.json = {"<suite>": [{"id": ..., "actual": ...}, ...]}. A suite missing from the file counts as failing.
Comparison rules (conformance/README.md, "Comparison"):
  - only the top-level keys present in `expect` are asserted; inside them, maps must have exactly the expected keys;
  - an expected integer matches only an integer of the same value (never a float); an expected float matches any
    number of the same value; booleans match only booleans;
  - "$any" matches any value; "$greeting" matches any string in spec scenarios.greetings; a top-level
    "$absent" means the key must not be in the result;
  - in the runner suite, `evaluateCalls` compare as a multiset of per-session ordered lists (tests that assert
    them give each scenario different spans, so the first span identifies the session);
  - an `actual` with a non-empty `unexpected` list (operations the fakes weren't given) always fails.
"""
import argparse, json, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
SUITES = ["adot", "client", "wait", "code_evaluator", "runner", "collector", "dataset", "scenario", "batch"]
GREETINGS = json.loads((HERE.parents[1] / "spec" / "evaluation" / "data.json").read_text())["scenarios"]["greetings"]


def match(exp, act):
    if exp == "$any":
        return True
    if exp == "$greeting":
        return act in GREETINGS
    if isinstance(exp, dict):
        return isinstance(act, dict) and exp.keys() == act.keys() and all(match(exp[k], act[k]) for k in exp)
    if isinstance(exp, list):
        return isinstance(act, list) and len(exp) == len(act) and all(match(e, a) for e, a in zip(exp, act))
    if isinstance(exp, bool) or isinstance(act, bool):
        return type(exp) is type(act) and exp == act
    if isinstance(exp, int):
        return type(act) is int and exp == act
    if isinstance(exp, float):
        return isinstance(act, (int, float)) and float(exp) == float(act)
    return type(exp) is type(act) and exp == act


def by_session(calls):
    groups = {}
    for c in calls:
        spans = c.get("params", {}).get("evaluationInput", {}).get("sessionSpans", []) if isinstance(c, dict) else []
        groups.setdefault(json.dumps(spans[:1], sort_keys=True), []).append(c)
    return list(groups.values())


def multiset_of_lists(exp, act):
    e, a = by_session(exp), by_session(act)
    if len(e) != len(a):
        return False
    unused = list(a)
    for group in e:
        hit = next((g for g in unused if match(group, g)), None)
        if hit is None:
            return False
        unused.remove(hit)
    return True


def compare(suite, v, act):
    exp = v["expect"]
    if isinstance(act, dict) and act.get("unexpected"):
        return False
    if suite == "adot":
        return match(exp, act)
    if not isinstance(act, dict):
        return False
    for k in exp:
        if exp[k] == "$absent":
            if k in act:
                return False
            continue
        if k not in act:
            return False
        if suite == "runner" and k == "evaluateCalls":
            if not (isinstance(act[k], list) and multiset_of_lists(exp[k], act[k])):
                return False
        elif not match(exp[k], act[k]):
            return False
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("label")
    ap.add_argument("results", type=pathlib.Path)
    ap.add_argument("--lang", choices=["python", "ts", "rust"], default="python")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()
    results = json.loads(args.results.read_text()) if args.results.exists() else {}
    if not results:
        print(f"{args.results}: no results", file=sys.stderr)

    total_pass = total = 0
    line = []
    for suite in SUITES:
        all_vectors = json.loads((HERE / f"{suite}.vectors.json").read_text())["vectors"]
        vectors = [v for v in all_vectors if args.lang in v.get("langs", [args.lang])]
        total += len(vectors)
        if suite not in results:
            line.append(f"{suite} missing/{len(vectors)}")
            continue
        ids = [r["id"] for r in results[suite]]
        dupes = {i for i in ids if ids.count(i) > 1}
        for i in sorted(dupes | (set(ids) - {v["id"] for v in all_vectors})):
            print(f"    {suite}: result id {i} is {'duplicated' if i in dupes else 'not a test'}")
        got = {r["id"]: r["actual"] for r in results[suite]}
        fails = [v for v in vectors if v["id"] in dupes or not compare(suite, v, got.get(v["id"]))]
        total_pass += len(vectors) - len(fails)
        line.append(f"{suite} {len(vectors) - len(fails)}/{len(vectors)}")
        if not args.quiet:
            for v in fails:
                print(f"    FAIL {v['id']} ({', '.join(v['decisions'])}, see spec/evaluation/) [{v['why']}]\n"
                      f"         expected {json.dumps(v['expect'])[:300]}\n         got      {json.dumps(got.get(v['id']))[:300]}")
    print(f"{args.label}: {total_pass}/{total} pass  ({', '.join(line)})")
    sys.exit(0 if total_pass == total else 1)


if __name__ == "__main__":
    main()
