"""Check that a spec and its shared tests agree. Needs only the Python standard library.

Usage: python3 conformance/check_spec.py AREA [AREA ...] [--fix-tests]      e.g.  python3 conformance/check_spec.py evaluation

--fix-tests rewrites each decision's "**Tests:**" line from the tests, then checks.

For spec/AREA.md, spec/AREA.data.json and conformance/AREA/*.vectors.json it checks that:
  - the data file is valid JSON;
  - decision ids in AREA.md are unique, and each decision has a "**Tests:**" line;
  - test ids are unique, and every test lists at least one decision that exists in AREA.md;
  - each decision's "**Tests:**" line names exactly the tests that list that decision.
"""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parents[1]


def tagged_tests(area):
    tagged = {}
    for path in sorted((ROOT / "conformance" / area).glob("*.vectors.json")):
        for v in json.loads(path.read_text())["vectors"]:
            for d in v.get("decisions", []):
                tagged.setdefault(d, []).append(v["id"])
    return tagged


def fix_tests(area):
    md_path, tagged, current, out = ROOT / "spec" / f"{area}.md", tagged_tests(area), None, []
    for line in md_path.read_text().splitlines(keepends=True):
        if m := re.match(r"#{2,4} (V-\d+)\b", line):
            current = m.group(1)
        elif line.startswith("**Tests:**") and current:
            line = f"**Tests:** {', '.join(tagged.get(current, [])) or '-'}\n"
        out.append(line)
    md_path.write_text("".join(out))


def check(area):
    problems = []
    md_path, data_path = ROOT / "spec" / f"{area}.md", ROOT / "spec" / f"{area}.data.json"
    try:
        json.loads(data_path.read_text())
    except (OSError, ValueError) as e:
        problems.append(f"{data_path.relative_to(ROOT)}: {e}")

    listed, current = {}, None  # decision id -> tests named on its Tests: line (None until seen)
    for n, line in enumerate(md_path.read_text().splitlines(), 1):
        if m := re.match(r"#{2,4} (V-\d+)\b", line):
            current = m.group(1)
            if current in listed:
                problems.append(f"{area}.md:{n}: decision {current} defined twice")
            listed[current] = None
        elif line.startswith("**Tests:**") and current:
            listed[current] = {t.strip() for t in line.split("**Tests:**", 1)[1].split(",") if t.strip() not in ("", "-")}
    for d, tests in listed.items():
        if tests is None:
            problems.append(f"{area}.md: {d} has no **Tests:** line")

    tagged, seen = {}, set()  # decision id -> tests that list it
    for path in sorted((ROOT / "conformance" / area).glob("*.vectors.json")):
        for v in json.loads(path.read_text())["vectors"]:
            tid = v["id"]
            if tid in seen:
                problems.append(f"{path.name}: test id {tid} used twice")
            seen.add(tid)
            if not v.get("decisions"):
                problems.append(f"{path.name}: {tid} lists no decisions")
            for d in v.get("decisions", []):
                if d not in listed:
                    problems.append(f"{path.name}: {tid} lists {d}, which isn't in {area}.md")
                tagged.setdefault(d, set()).add(tid)

    for d, tests in listed.items():
        if tests is None:
            continue
        actual = tagged.get(d, set())
        if not actual:
            problems.append(f"{area}.md: {d} has no tests")
        if tests != actual:
            missing, extra = sorted(actual - tests), sorted(tests - actual)
            problems.append(f"{area}.md: {d} **Tests:** line is out of date"
                            + (f"; add {', '.join(missing)}" if missing else "")
                            + (f"; remove {', '.join(extra)}" if extra else ""))

    print(f"{area}: {len(listed)} decisions, {len(seen)} tests, {len(problems)} problems")
    for p in problems:
        print(f"  {p}")
    return not problems


if __name__ == "__main__":
    areas = [a for a in sys.argv[1:] if not a.startswith("--")] or sys.exit(__doc__)
    if "--fix-tests" in sys.argv:
        for a in areas:
            fix_tests(a)
    sys.exit(0 if all([check(a) for a in areas]) else 1)
