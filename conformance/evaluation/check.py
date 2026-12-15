"""Compare one implementation's results with every vector suite.

Usage: check.py LABEL results.json [--lang python|ts|rust] [--quiet]
results.json = {"<suite>": [{"id": ..., "actual": ...}, ...]}; a suite missing from the file is reported as "missing".
Rules: only top-level keys present in `expect` are asserted; "$any" matches anything; "$greeting" matches any of
spec scenarios.greetings; runner evaluateCalls compare as a multiset;
code-evaluator responses ignore null-valued fields unless the vector sets strictNulls (V-20)."""
import json, pathlib, sys

HERE = pathlib.Path(__file__).parent
SUITES = ["adot", "client", "wait", "code_evaluator", "runner", "collector", "dataset", "scenario", "batch"]
GREETINGS = json.loads((HERE.parents[1] / "spec" / "evaluation" / "data.json").read_text())["scenarios"]["greetings"]
label, path = sys.argv[1], pathlib.Path(sys.argv[2])
lang = sys.argv[sys.argv.index("--lang") + 1] if "--lang" in sys.argv else "python"
quiet = "--quiet" in sys.argv
results = json.loads(path.read_text()) if path.exists() else {}


def match(exp, act):
    if exp == "$any":
        return True
    if exp == "$greeting":
        return act in GREETINGS
    if isinstance(exp, dict):
        return isinstance(act, dict) and exp.keys() == act.keys() and all(match(exp[k], act[k]) for k in exp)
    if isinstance(exp, list):
        return isinstance(act, list) and len(exp) == len(act) and all(match(e, a) for e, a in zip(exp, act))
    if isinstance(exp, float) or isinstance(act, float):
        return isinstance(act, (int, float)) and not isinstance(act, bool) and float(exp) == float(act)
    return type(exp) is type(act) and exp == act


def canon(x): return json.dumps(x, sort_keys=True)


def compare(suite, v, act):
    exp = v["expect"]
    if suite == "adot":
        return match(exp, act)
    if not isinstance(act, dict):
        return False
    act = dict(act)
    if suite == "code_evaluator" and isinstance(act.get("response"), dict) and not v.get("strictNulls"):
        act["response"] = {k: x for k, x in act["response"].items() if x is not None}
    if suite == "runner" and isinstance(act.get("evaluateCalls"), list):
        return all(k in act for k in exp) and all(
            (sorted(map(canon, exp[k])) == sorted(map(canon, act[k]))) if k == "evaluateCalls" else match(exp[k], act[k]) for k in exp)
    return all(k in act and match(exp[k], act[k]) for k in exp)


total_pass = total = 0
line = []
for suite in SUITES:
    vectors = [v for v in json.loads((HERE / f"{suite}.vectors.json").read_text())["vectors"] if lang in v.get("langs", [lang])]
    if suite not in results:
        line.append(f"{suite} missing/{len(vectors)}"); total += len(vectors); continue
    got = {r["id"]: r["actual"] for r in results[suite]}
    fails = [v for v in vectors if not compare(suite, v, got.get(v["id"]))]
    total += len(vectors); total_pass += len(vectors) - len(fails)
    line.append(f"{suite} {len(vectors) - len(fails)}/{len(vectors)}")
    if not quiet:
        for v in fails:
            print(f"    FAIL {v['id']} ({', '.join(v['decisions'])}, see spec/evaluation/) [{v['why']}]\n         expected {json.dumps(v['expect'])[:300]}\n         got      {json.dumps(got.get(v['id']))[:300]}")
print(f"{label}: {total_pass}/{total} pass  ({', '.join(line)})")
sys.exit(0 if total_pass == total else 1)
