"""Fake AWS services + clock shared by every Python runner (legacy SDK and new implementations)."""
import copy, re, threading
from datetime import datetime, timedelta, timezone
from botocore.exceptions import ClientError


class _Exceptions:  # boto3-style modeled exceptions, e.g. logs_client.exceptions.ResourceNotFoundException
    ResourceNotFoundException = type("ResourceNotFoundException", (ClientError,), {})


def pascal(snake):
    return "".join(p.title() for p in snake.split("_"))


def service_error(code, op):
    return getattr(_Exceptions, code, ClientError)({"Error": {"Code": code, "Message": f"fake {code}"}}, op)


INSTANCES = []  # every FakeServices created for the current test; the runner reports their `unexpected` calls


class FakeServices:
    """Implements the fake semantics documented in build_api_vectors.py. One instance stands in for both the
    data-plane and control-plane boto3 clients; `calls` records (op, params) in order."""
    exceptions = _Exceptions

    def __init__(self, v):
        self.v, self.calls, self.unexpected, self._seq, self._evaluate_n = v, [], [], {}, 0
        INSTANCES.append(self)

    def call(self, op, params):
        self.calls.append({"op": op, "params": copy.deepcopy(params)})
        v = self.v
        if op == "GetEvaluator" and "levels" in v and params["evaluatorId"] in v["levels"]:
            lvl = v["levels"][params["evaluatorId"]]
            if isinstance(lvl, dict):
                raise service_error(lvl["error"], op)
            return {"evaluatorId": params["evaluatorId"], "level": lvl}
        if op == "Evaluate" and "Evaluate" not in v.get("responses", {}):
            n, self._evaluate_n = self._evaluate_n, self._evaluate_n + 1
            errs = v.get("evaluateErrors", {})
            code = errs.get(str(n)) or errs.get(params["evaluatorId"])
            if code:
                raise service_error(code, op)
            if v.get("evaluateMode") == "empty":
                return {}
            t = params.get("evaluationTarget", {})
            return {"evaluationResults": [{"evaluatorId": params["evaluatorId"], "targets": t.get("traceIds") or t.get("spanIds") or "SESSION"}]}
        seq = v.get("responses", {}).get(op)
        if seq is None:  # recorded on a side channel too, because the SDK may swallow the error (V-37)
            self.unexpected.append(op)
            raise AssertionError(f"unexpected call {op}")
        i = self._seq.get(op, 0)
        self._seq[op] = i + 1
        item = seq[min(i, len(seq) - 1)]
        if isinstance(item, dict) and "error" in item:
            raise service_error(item["error"], op)
        return copy.deepcopy(item)

    def __getattr__(self, name):  # boto3-style snake_case methods
        if name.startswith("_"):
            raise AttributeError(name)
        return lambda **params: self.call(pascal(name), params)


class FakeClock:
    def __init__(self):
        self.now, self.sleeps = 1_000_000.0, []

    def time(self):
        return self.now

    monotonic = time

    def sleep(self, s):
        self.sleeps.append(s)
        self.now += s


class FakeWallClock:
    """Stands in for datetime: the k-th now() call returns 2026-01-01T00:00:00Z + k seconds (thread-safe)."""

    def __init__(self):
        self._n, self._lock = 0, threading.Lock()

    def now(self, tz=None):
        with self._lock:
            n, self._n = self._n, self._n + 1
        return datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=n)


def error_kind(e):
    if isinstance(e, ClientError):
        return {"error": f"ServiceError:{e.response['Error']['Code']}"}
    if isinstance(e, TimeoutError):
        return {"error": "Timeout", "message": str(e)}
    m = re.match(r"Reached (\w+): (.*)$", str(e), re.S)
    if isinstance(e, RuntimeError) and m:  # Python's error carries the reason only as text
        return {"error": "Failed", "status": m.group(1), "reason": m.group(2)}
    return None


SESSION_RE = re.compile(r"^(?P<sid>.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def session_tokens(ids):
    """Map generated session ids ("<scenario>-<uuid4>") to tokens: the first distinct id seen for a scenario is
    "{session:<scenario>}", later distinct ids for the same scenario are "{session:<scenario>#2}", "#3", ...
    `ids` must be in order of first appearance."""
    out, count = {}, {}
    for sid in ids:
        m = SESSION_RE.match(sid)
        if m and sid not in out:
            n = count[m["sid"]] = count.get(m["sid"], 0) + 1
            out[sid] = m["sid"] if n == 1 else f"{m['sid']}#{n}"
    return out


def tokenize_sessions(obj, sessions):
    """Replace generated session ids by tokens. `sessions` is any iterable of the generated ids, in order of first
    appearance (a dict's keys work)."""
    if not isinstance(sessions, Tokens):
        sessions = Tokens(session_tokens(list(sessions)))
    return _tokenize(obj, sessions)


class Tokens(dict):
    pass


def _tokenize(obj, sessions):
    if isinstance(obj, str):
        return f"{{session:{sessions[obj]}}}" if obj in sessions else obj
    if isinstance(obj, list):
        return [_tokenize(x, sessions) for x in obj]
    if isinstance(obj, dict):
        return {k: _tokenize(x, sessions) for k, x in obj.items()}
    return obj
