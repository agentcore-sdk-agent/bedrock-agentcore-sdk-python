"""Run the shared Evaluation tests against the Python SDK (bedrock_agentcore.evaluation), through its public API.

Run from python-sdk/:  uv run python ../conformance/runners/python/evaluation.py > results.json
Then check:            uv run python ../conformance/evaluation/check.py "Python SDK" results.json
"""
import json, pathlib, sys
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).parents[2] / "evaluation" / "tools"))
from fakes import SESSION_RE, FakeClock, FakeServices, error_kind, tokenize_sessions  # noqa: E402
from otel_fixture import neutral_to_readable  # noqa: E402

import bedrock_agentcore._utils.polling as polling  # noqa: E402
import bedrock_agentcore.evaluation.client as client_mod  # noqa: E402
from bedrock_agentcore._utils.config import WaitConfig  # noqa: E402
from bedrock_agentcore.evaluation import EvaluationClient, ReferenceInputs  # noqa: E402
from bedrock_agentcore.evaluation.agent_span_collector import AgentSpanCollector  # noqa: E402
from bedrock_agentcore.evaluation.custom_code_based_evaluators import EvaluatorOutput, custom_code_based_evaluator  # noqa: E402
from bedrock_agentcore.evaluation.runner.dataset_types import Dataset, PredefinedScenario, Turn  # noqa: E402
from bedrock_agentcore.evaluation.runner.invoker_types import AgentInvokerOutput  # noqa: E402
from bedrock_agentcore.evaluation.runner.on_demand import EvaluationRunConfig, EvaluatorConfig, OnDemandEvaluationDatasetRunner  # noqa: E402
from bedrock_agentcore.evaluation.span_to_adot_serializer import convert_strands_to_adot  # noqa: E402

V = pathlib.Path(__file__).parents[2] / "evaluation"
snake = lambda op: __import__('re').sub(r'(?<!^)(?=[A-Z])', '_', op).lower()
load = lambda s: json.loads((V / f"{s}.vectors.json").read_text())["vectors"]
SNAKE = {"createEvaluatorAndWait": "create_evaluator_and_wait", "startBatchEvaluationAndWait": "start_batch_evaluation_and_wait",
         "deleteEvaluatorAndWait": "delete_evaluator_and_wait", "createOnlineEvaluationConfigAndWait": "create_online_evaluation_config_and_wait"}


def run_adot(v):
    return json.loads(json.dumps(convert_strands_to_adot([neutral_to_readable(s) for s in v["input"]])))


def new_client(fake):
    c = EvaluationClient(region_name="us-west-2")
    c._dp_client = c._cp_client = fake
    return c


def run_client(v):
    fake, seen = FakeServices(v), {}
    if v["method"] == "passthrough":
        try:
            out = {"result": getattr(new_client(fake), snake(v["op"]))(**v["args"])}
        except AttributeError:
            out = {"error": "InvalidArgument"}
        return {**out, "calls": fake.calls}

    class Collector:
        def __init__(self, log_group_name, **_):
            seen["logGroupName"] = log_group_name

        def collect(self, session_id, start_time, end_time):
            seen["sessionId"] = session_id
            return json.loads(json.dumps(v["collectedSpans"]))

    a = v["args"]
    ref = a.get("referenceInputs")
    with mock.patch.object(client_mod, "CloudWatchAgentSpanCollector", Collector):
        try:
            res = new_client(fake).run(evaluator_ids=a["evaluatorIds"], session_id=a["sessionId"], agent_id=a.get("agentId"), log_group_name=a.get("logGroupName"),
                                      trace_id=a.get("traceId"), reference_inputs=ReferenceInputs(assertions=ref.get("assertions"), expected_trajectory=ref.get("expectedTrajectory"),
                                                                                                  expected_response=ref.get("expectedResponse")) if ref else None)
            out = {"result": res}
        except Exception as e:
            out = error_kind(e) or {"error": "InvalidArgument" if "Provide either" in str(e) else "InvalidLevel" if "Unknown evaluator level" in str(e) else f"Unexpected:{e!r}"}
    out.update(calls=fake.calls, **({"collector": seen} if seen else {}))
    return out


def run_wait(v):
    fake, clock = FakeServices(v), FakeClock()
    try:
        wc = WaitConfig(max_wait=v["waitConfig"]["maxWait"], poll_interval=v["waitConfig"]["pollInterval"])
    except ValueError:
        return {"calls": [], "error": "InvalidConfig"}
    with mock.patch.object(polling, "time", clock):
        try:
            out = {"result": getattr(new_client(fake), SNAKE.get(v["method"], v["method"]))(wait_config=wc, **v["args"])}
        except Exception as e:
            out = error_kind(e) or {"error": "InvalidArgument" if "Invalid parameter name" in str(e) else f"Unexpected:{e!r}"}
    out.update(calls=fake.calls, sleeps=clock.sleeps)
    return out


def run_code_evaluator(v):
    seen = {}

    @custom_code_based_evaluator()
    def handler(inp, context):
        seen["input"] = inp.model_dump()
        ret = v["returns"]
        return ret["raw"] if "raw" in ret else EvaluatorOutput(**ret["output"])

    try:
        resp = handler(v["event"], None)
        return {"input": seen["input"], "response": resp}
    except Exception as e:
        return {"error": "InvalidOutput" if "input" in seen else "InvalidEvent", "detail": type(e).__name__}


def run_runner(v):
    fake, invocations, sessions = FakeServices(v), {}, {}

    def invoker(inp):
        scen = SESSION_RE.match(inp.session_id).group("sid")
        sessions[inp.session_id] = scen
        invocations.setdefault(scen, []).append(inp.payload)
        if inp.payload == "FAIL":
            raise RuntimeError("agent failed on FAIL")
        return AgentInvokerOutput(agent_output="ok")

    class Collector(AgentSpanCollector):
        def collect(self, session_id, start_time, end_time):
            return json.loads(json.dumps(v["spansByScenario"][SESSION_RE.match(session_id).group("sid")]))

    ds = Dataset(scenarios=[PredefinedScenario(scenario_id=s["scenarioId"], turns=[Turn(input=t["input"], expected_response=t.get("expectedResponse")) for t in s["turns"]],
                                               assertions=s.get("assertions"), expected_trajectory=s.get("expectedTrajectory")) for s in v["dataset"]])
    runner = OnDemandEvaluationDatasetRunner(region="us-west-2")
    runner._client = runner._control_client = fake
    res = runner.run(EvaluationRunConfig(evaluator_config=EvaluatorConfig(evaluator_ids=v["evaluatorIds"]), evaluation_delay_seconds=0), ds, invoker, Collector())
    return tokenize_sessions({"invocations": invocations, "evaluateCalls": [c for c in fake.calls if c["op"] == "Evaluate"],
                              "result": res.model_dump()["scenario_results"]}, sessions)


out = {}
for suite, fn in (("adot", run_adot), ("client", run_client), ("wait", run_wait), ("code_evaluator", run_code_evaluator), ("runner", run_runner)):
    out[suite] = [{"id": v["id"], "actual": fn(v)} for v in load(suite)]
json.dump(out, sys.stdout, ensure_ascii=False)
