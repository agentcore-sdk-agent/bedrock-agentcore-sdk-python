"""Fake AWS services + clock shared by every Python runner (legacy SDK and new implementations)."""
import copy, re
from botocore.exceptions import ClientError


def pascal(snake):
    return "".join(p.title() for p in snake.split("_"))


def service_error(code, op):
    return ClientError({"Error": {"Code": code, "Message": f"fake {code}"}}, op)


class FakeServices:
    """Implements the fake semantics documented in build_api_vectors.py. One instance stands in for both the
    data-plane and control-plane boto3 clients; `calls` records (op, params) in order."""

    def __init__(self, v):
        self.v, self.calls, self._seq, self._evaluate_n = v, [], {}, 0

    def call(self, op, params):
        self.calls.append({"op": op, "params": copy.deepcopy(params)})
        v = self.v
        if op == "GetEvaluator" and "levels" in v and params["evaluatorId"] in v["levels"]:
            lvl = v["levels"][params["evaluatorId"]]
            if isinstance(lvl, dict):
                raise service_error(lvl["error"], op)
            return {"evaluatorId": params["evaluatorId"], "level": lvl}
        if op == "Evaluate":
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
        if seq is None:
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

    def sleep(self, s):
        self.sleeps.append(s)
        self.now += s


def error_kind(e):
    if isinstance(e, ClientError):
        return {"error": f"ServiceError:{e.response['Error']['Code']}"}
    if isinstance(e, TimeoutError):
        return {"error": "Timeout", "message": str(e)}
    m = re.match(r"Reached (\w+):", str(e))
    if isinstance(e, RuntimeError) and m:
        return {"error": "Failed", "status": m.group(1)}
    return None


SESSION_RE = re.compile(r"^(?P<sid>.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def tokenize_sessions(obj, sessions):
    """Replace generated session ids ("<scenario>-<uuid4>") by "{session:<scenario>}"."""
    if isinstance(obj, str):
        return f"{{session:{sessions[obj]}}}" if obj in sessions else obj
    if isinstance(obj, list):
        return [tokenize_sessions(x, sessions) for x in obj]
    if isinstance(obj, dict):
        return {k: tokenize_sessions(x, sessions) for k, x in obj.items()}
    return obj
