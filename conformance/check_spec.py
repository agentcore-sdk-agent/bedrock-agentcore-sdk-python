"""Check that a spec and its shared tests agree. Needs only the Python standard library.

Usage: python3 conformance/check_spec.py AREA [AREA ...] [--fix-tests]      e.g.  python3 conformance/check_spec.py evaluation

--fix-tests rewrites each decision's "**Tests:**" line from the tests, then checks.

For spec/AREA/*.md, spec/AREA/data.json and conformance/AREA/*.vectors.json it checks that:
  - the data file is valid JSON;
  - decision ids are unique across the area's Markdown files;
  - each decision has a "**Status:**" line (accepted, proposed or question) and a "**Tests:**" line;
  - test ids are unique, and every test lists at least one decision that exists;
  - each decision's "**Tests:**" line names exactly the tests that list that decision;
  - test `langs` values are python, ts or rust, and a decision that applies to every SDK has at least one test that
    runs for TypeScript (a decision is Python-only when its section heading or its rule says "Python only").
A decision that can't be checked by a shared test says so with "**Tests:** none (<reason>)".
"""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
STATUSES = {"accepted", "proposed", "question"}
HEADING = re.compile(r"#{2,4} (V-\d+)\b")


def spec_files(area):
    return sorted((ROOT / "spec" / area).glob("*.md"))


def tagged_tests(area):
    tagged = {}
    for path in sorted((ROOT / "conformance" / area).glob("*.vectors.json")):
        for v in json.loads(path.read_text())["vectors"]:
            for d in v.get("decisions", []):
                tagged.setdefault(d, []).append(v["id"])
    return tagged


def fix_tests(area):
    tagged = tagged_tests(area)
    for md_path in spec_files(area):
        current, out = None, []
        for line in md_path.read_text().splitlines(keepends=True):
            if m := HEADING.match(line):
                current = m.group(1)
            elif line.startswith("**Tests:**") and current:
                tests = tagged.get(current, [])
                if tests or not line.startswith("**Tests:** none"):
                    line = f"**Tests:** {', '.join(tests) or '-'}\n"
            out.append(line)
        md_path.write_text("".join(out))


def check(area):
    problems = []
    data_path = ROOT / "spec" / area / "data.json"
    try:
        json.loads(data_path.read_text())
    except (OSError, ValueError) as e:
        problems.append(f"{data_path.relative_to(ROOT)}: {e}")

    listed, status, untestable, where, py_only = {}, {}, set(), {}, set()  # decision id -> tests on its Tests: line
    for md_path in spec_files(area):
        current, section_py = None, False
        for n, line in enumerate(md_path.read_text().splitlines(), 1):
            loc = f"{md_path.relative_to(ROOT)}:{n}"
            if line.startswith("## "):
                section_py, current = "Python only" in line, None
            if current and line.startswith("**Rule:**") and "Python only" in line:
                py_only.add(current)
            if m := HEADING.match(line):
                current = m.group(1)
                if current in listed:
                    problems.append(f"{loc}: decision {current} defined twice (first at {where[current]})")
                listed[current], where[current] = None, loc
                if section_py:
                    py_only.add(current)
            elif line.startswith("**Status:**") and current:
                status[current] = line.split("**Status:**", 1)[1].strip().split()[0].rstrip(".,;:") if line.split("**Status:**", 1)[1].strip() else ""
                if status[current] not in STATUSES:
                    problems.append(f"{loc}: {current} status '{status[current]}' is not one of {sorted(STATUSES)}")
            elif line.startswith("**Tests:**") and current:
                rest = line.split("**Tests:**", 1)[1].strip()
                if rest.startswith("none"):
                    untestable.add(current)
                    rest = ""
                listed[current] = {t.strip() for t in rest.split(",") if t.strip() not in ("", "-")}
    if not listed:
        problems.append(f"spec/{area}/: no decisions found")
    for d, tests in listed.items():
        if tests is None:
            problems.append(f"{where[d]}: {d} has no **Tests:** line")
        if d not in status:
            problems.append(f"{where[d]}: {d} has no **Status:** line")

    tagged, seen, ts_tagged = {}, set(), {}  # decision id -> tests that list it
    for path in sorted((ROOT / "conformance" / area).glob("*.vectors.json")):
        for v in json.loads(path.read_text())["vectors"]:
            tid = v["id"]
            if tid in seen:
                problems.append(f"{path.name}: test id {tid} used twice")
            seen.add(tid)
            if not v.get("decisions"):
                problems.append(f"{path.name}: {tid} lists no decisions")
            bad = set(v.get("langs", [])) - {"python", "ts", "rust"}
            if bad:
                problems.append(f"{path.name}: {tid} has unknown langs {sorted(bad)}")
            for d in v.get("decisions", []):
                if "ts" in v.get("langs", ["ts"]):
                    ts_tagged.setdefault(d, set()).add(tid)
                if d not in listed:
                    problems.append(f"{path.name}: {tid} lists {d}, which isn't in spec/{area}/")
                tagged.setdefault(d, set()).add(tid)

    for d, tests in listed.items():
        if tests is None:
            continue
        actual = tagged.get(d, set())
        if not actual and d not in untestable:
            problems.append(f"{where[d]}: {d} has no tests (say '**Tests:** none (<reason>)' if none can exist)")
        if actual and d in untestable:
            problems.append(f"{where[d]}: {d} says none but is tested by {', '.join(sorted(actual))}")
        if tests != actual and not (d in untestable and not actual):
            missing, extra = sorted(actual - tests), sorted(tests - actual)
            problems.append(f"{where[d]}: {d} **Tests:** line is out of date"
                            + (f"; add {', '.join(missing)}" if missing else "")
                            + (f"; remove {', '.join(extra)}" if extra else ""))

    for d in listed:
        if d in tagged and d not in py_only and d not in ts_tagged:
            problems.append(f"{where[d]}: {d} applies to every SDK but all its tests are Python-only")

    counts = {s: sum(1 for d in listed if status.get(d) == s) for s in sorted(STATUSES)}
    print(f"{area}: {len(listed)} decisions ({', '.join(f'{n} {s}' for s, n in counts.items())}), {len(seen)} tests, {len(problems)} problems")
    for p in problems:
        print(f"  {p}")
    return not problems


if __name__ == "__main__":
    areas = [a for a in sys.argv[1:] if not a.startswith("--")] or sys.exit(__doc__)
    if "--fix-tests" in sys.argv:
        for a in areas:
            fix_tests(a)
    sys.exit(0 if all([check(a) for a in areas]) else 1)
