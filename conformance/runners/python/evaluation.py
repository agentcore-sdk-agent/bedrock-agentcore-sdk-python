"""Run the shared Evaluation tests against the Python SDK (bedrock_agentcore.evaluation), through its public API.

Run from python-sdk/:  uv run python ../conformance/runners/python/evaluation.py > results.json
Then check:            uv run python ../conformance/evaluation/check.py "Python SDK" results.json

Results use the neutral form described in conformance/README.md: camelCase field names, unset fields left out,
timestamps as ISO-8601 UTC strings, generated session ids replaced by "{session:<scenarioId>}".
"""
import json, pathlib, re, sys, tempfile, threading, time as real_time
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).parents[2] / "evaluation" / "tools"))
from fakes import INSTANCES, SESSION_RE, FakeClock, FakeServices, FakeWallClock, error_kind, tokenize_sessions  # noqa: E402
from otel_fixture import neutral_to_readable  # noqa: E402

from botocore.exceptions import ClientError  # noqa: E402
import bedrock_agentcore._utils.polling as polling  # noqa: E402
import bedrock_agentcore.evaluation.client as client_mod  # noqa: E402
import bedrock_agentcore.evaluation.agent_span_collector.agent_span_collector as collector_mod  # noqa: E402
import bedrock_agentcore.evaluation.utils.cloudwatch_span_helper as cw_helper_mod  # noqa: E402
import bedrock_agentcore.evaluation.runner.scenario_executor as executor_mod  # noqa: E402
import bedrock_agentcore.evaluation.runner.on_demand.on_demand_runner as on_demand_mod  # noqa: E402
import bedrock_agentcore.evaluation.runner.batch.batch_evaluation_runner as batch_mod  # noqa: E402
import bedrock_agentcore.evaluation.runner.batch.batch_evaluation_models as batch_models_mod  # noqa: E402
from bedrock_agentcore._utils.config import WaitConfig  # noqa: E402
from bedrock_agentcore.evaluation import (  # noqa: E402
    ActorProfile, BatchEvaluationResult, BatchEvaluationRunConfig, BatchEvaluationRunner, BatchEvaluatorConfig, CloudWatchDataSourceConfig,
    CloudWatchOutputDataConfig, DatasetClient, DatasetManagementServiceProvider, EvaluationClient, FileDatasetProvider,
    OnlineEvaluationDataSourceConfig, RecommendationClient, ReferenceInputs, SimulatedScenario, SimulationConfig)
from bedrock_agentcore.evaluation.agent_span_collector import AgentSpanCollector, CloudWatchAgentSpanCollector  # noqa: E402
from bedrock_agentcore.evaluation.custom_code_based_evaluators import EvaluatorOutput, custom_code_based_evaluator  # noqa: E402
from bedrock_agentcore.evaluation.runner.dataset_types import Dataset, PredefinedScenario, Turn  # noqa: E402
from bedrock_agentcore.evaluation.runner.invoker_types import AgentInvokerOutput  # noqa: E402
from bedrock_agentcore.evaluation.runner.on_demand import EvaluationRunConfig, EvaluatorConfig, OnDemandEvaluationDatasetRunner  # noqa: E402
from bedrock_agentcore.evaluation.runner.scenario_executor import (  # noqa: E402
    AgentCoreActorSimulator, PredefinedScenarioExecutor, SimulatedScenarioExecutor, SimulatorResult, _render_system_prompt)
from bedrock_agentcore.evaluation.span_to_adot_serializer import convert_strands_to_adot  # noqa: E402

V = pathlib.Path(__file__).parents[2] / "evaluation"
load = lambda s: json.loads((V / f"{s}.vectors.json").read_text())["vectors"]
snake = lambda name: re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()
camel = lambda k: k.split("_")[0] + "".join(w.title() for w in k.split("_")[1:])


def iso(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def neutral(x, camel_keys=False, drop_none=False):
    """Datetimes -> ISO strings; optionally camelCase keys and drop None values. Use camel_keys only on SDK model dumps."""
    if isinstance(x, datetime):
        return iso(x)
    if isinstance(x, list):
        return [neutral(i, camel_keys, drop_none) for i in x]
    if isinstance(x, dict):
        return {(camel(k) if camel_keys else k): neutral(v, camel_keys, drop_none) for k, v in x.items() if not (drop_none and v is None)}
    return x


def from_iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def drop_none(d):
    return {k: v for k, v in d.items() if v is not None}


# ------------------------------------------------------------------ neutral <-> SDK dataset objects
def to_scenario(s):
    if s["type"] == "predefined":
        return PredefinedScenario(scenario_id=s["scenarioId"], turns=[Turn(input=t["input"], expected_response=t.get("expectedResponse")) for t in s["turns"]],
                                  assertions=s.get("assertions"), expected_trajectory=s.get("expectedTrajectory"), metadata=s.get("metadata"))
    return SimulatedScenario(scenario_id=s["scenarioId"], scenario_description=s.get("scenarioDescription", ""), actor_profile=ActorProfile(**s["actorProfile"]),
                             input=s.get("input"), max_turns=s.get("maxTurns", 10), assertions=s.get("assertions"), metadata=s.get("metadata"))


def from_scenario(s):
    if isinstance(s, PredefinedScenario):
        return drop_none({"type": "predefined", "scenarioId": s.scenario_id, "turns": [drop_none({"input": t.input, "expectedResponse": t.expected_response}) for t in s.turns],
                          "expectedTrajectory": s.expected_trajectory, "assertions": s.assertions, "metadata": s.metadata})
    return drop_none({"type": "simulated", "scenarioId": s.scenario_id, "scenarioDescription": s.scenario_description, "actorProfile": s.actor_profile.model_dump(),
                      "input": s.input, "maxTurns": s.max_turns, "assertions": s.assertions, "metadata": s.metadata})


class Invoker:
    """Records each turn as {payload, sessionId}; payload "FAIL" raises; replies come from v["agentReplies"] (default "ok")."""

    def __init__(self, v):
        self.v, self.calls, self.by_scenario, self.sessions, self._lock, self._n = v, [], {}, {}, threading.Lock(), 0

    def __call__(self, inp):
        scen = SESSION_RE.match(inp.session_id).group("sid")
        with self._lock:
            self.sessions[inp.session_id] = scen
            self.calls.append({"payload": inp.payload, "sessionId": inp.session_id})
            self.by_scenario.setdefault(scen, []).append(inp.payload)
            i, self._n = self._n, self._n + 1
        real_time.sleep(self.v.get("invokeDelays", {}).get(scen, 0))
        if inp.payload == "FAIL":
            raise RuntimeError("agent failed on FAIL")
        replies = self.v.get("agentReplies")
        return AgentInvokerOutput(agent_output=replies[i] if replies is not None else "ok")


def fake_actor_class(v, record):
    acts = list(v.get("actor", {}).get("acts", []))

    class FakeActor:
        def __init__(self, actor_profile, initial_query, system_prompt, input_type=None, model=None, max_turns=10, **_):
            record["actorInit"] = {"initialQuery": initial_query, "maxTurns": max_turns}

        def opening_message(self):
            record["actorCalls"].append({"opening": True})
            return v["actor"]["opening"]

        def act(self, text):
            record["actorCalls"].append({"act": text})
            a = acts.pop(0)
            return SimulatorResult(message=a["message"], reasoning="", stop=a["stop"], stop_reason=a.get("stopReason"))

    return FakeActor


# ------------------------------------------------------------------ suites
def run_adot(v):
    return json.loads(json.dumps(convert_strands_to_adot([neutral_to_readable(s) for s in v["input"]])))


def new_client(name, fake):
    if name == "DatasetClient":
        c = DatasetClient(region_name="us-west-2")
        c._cp_client = fake
    elif name == "RecommendationClient":
        c = RecommendationClient(region_name="us-west-2")
        c._dp_client = fake
    else:
        c = EvaluationClient(region_name="us-west-2")
        c._dp_client = c._cp_client = fake
    return c


def run_client(v):
    fake, seen = FakeServices(v), {}
    if v["method"] == "passthrough":
        try:
            out = {"result": getattr(new_client(v.get("client"), fake), snake(v["op"]))(**v.get("pyArgs", v["args"]))}
        except AttributeError:
            out = {"error": "InvalidArgument"}
        return {**out, "calls": fake.calls}
    if v["method"] == "steps":
        client = new_client(v.get("client"), fake)
        try:
            for step in v["steps"]:
                out = {"result": client.get_evaluator_level(step["evaluatorId"]) if step["method"] == "getEvaluatorLevel" else getattr(client, snake(step["op"]))(**step["args"])}
        except Exception as e:
            out = error_kind(e) or {"error": f"Unexpected:{e!r}"}
        return {**out, "calls": fake.calls}

    class Collector:
        def __init__(self, log_group_name, region=None, max_wait_seconds=None, poll_interval_seconds=None):
            seen.update(logGroupName=log_group_name, maxWaitSeconds=max_wait_seconds, pollIntervalSeconds=poll_interval_seconds)

        def collect(self, session_id, start_time, end_time):
            seen.update(sessionId=session_id, windowSeconds=int((end_time - start_time).total_seconds()))
            return json.loads(json.dumps(v["collectedSpans"]))

    a = v["args"]
    ref = a.get("referenceInputs")
    with mock.patch.object(client_mod, "CloudWatchAgentSpanCollector", Collector):
        try:
            res = new_client(None, fake).run(evaluator_ids=a["evaluatorIds"], session_id=a["sessionId"], agent_id=a.get("agentId"), log_group_name=a.get("logGroupName"),
                                             trace_id=a.get("traceId"), reference_inputs=ReferenceInputs(assertions=ref.get("assertions"), expected_trajectory=ref.get("expectedTrajectory"),
                                                                                                         expected_response=ref.get("expectedResponse")) if ref else None,
                                             **({"look_back_time": timedelta(seconds=a["lookBackTime"])} if "lookBackTime" in a else {}))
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
            out = {"result": getattr(new_client(v.get("client"), fake), snake(v["method"]))(wait_config=wc, **v["args"])}
        except Exception as e:
            out = error_kind(e) or {"error": "InvalidArgument" if "Invalid parameter name" in str(e) else f"Unexpected:{e!r}"}
    out.update(calls=fake.calls, sleeps=clock.sleeps)
    return out


def run_code_evaluator(v):
    seen = {}

    @custom_code_based_evaluator()
    def handler(inp, context):
        d = inp.model_dump()
        d["reference_inputs"] = [r.model_dump(by_alias=True, exclude_none=True) for r in inp.reference_inputs]
        seen["input"] = {camel(k): x for k, x in d.items() if x is not None}
        ret = v["returns"]
        return ret["raw"] if "raw" in ret else EvaluatorOutput(**ret["output"])

    try:
        resp = handler(v["event"], None)
        return {"input": seen["input"], "response": resp}
    except Exception as e:
        return {"error": "InvalidOutput" if "input" in seen else "InvalidEvent", "detail": type(e).__name__}


def run_runner(v):
    fake, clock, invoker = FakeServices(v), FakeClock(), Invoker(v)

    class Collector(AgentSpanCollector):
        def collect(self, session_id, start_time, end_time):
            return json.loads(json.dumps(v["spansByScenario"][SESSION_RE.match(session_id).group("sid")]))

    ds = Dataset(scenarios=[to_scenario(s) for s in v["dataset"]["scenarios"]])
    runner = OnDemandEvaluationDatasetRunner(region="us-west-2")
    runner._client = runner._control_client = fake
    with mock.patch.object(on_demand_mod, "time", clock):
        try:
            cfg = EvaluationRunConfig(evaluator_config=EvaluatorConfig(evaluator_ids=v["evaluatorIds"]), evaluation_delay_seconds=v["evaluationDelaySeconds"],
                                      max_concurrent_scenarios=v["maxConcurrentScenarios"])
            res = runner.run(cfg, ds, invoker, Collector())
        except Exception as e:  # the error is reported with whatever the fakes recorded
            return tokenize_sessions({"invocations": invoker.by_scenario, "calls": fake.calls,
                                      **(error_kind(e) or {"error": "InvalidConfig" if isinstance(e, ValueError) else f"Unexpected:{e!r}"})}, invoker.sessions)
    results = [neutral({"scenarioId": r.scenario_id, "sessionId": r.session_id, "status": r.status, "error": r.error,
                        "evaluatorResults": [{"evaluatorId": e.evaluator_id, "results": e.results} for e in r.evaluator_results]}, drop_none=True) for r in res.scenario_results]
    return tokenize_sessions({"invocations": invoker.by_scenario, "evaluateCalls": [c for c in fake.calls if c["op"] == "Evaluate"],
                              "calls": fake.calls, "sleeps": clock.sleeps, "result": results}, invoker.sessions)


def run_collector(v):
    fake, clock, a = FakeServices(v), FakeClock(), v["args"]
    col = CloudWatchAgentSpanCollector(log_group_name=a["logGroupName"], region="us-west-2", max_wait_seconds=a["maxWaitSeconds"], poll_interval_seconds=a["pollIntervalSeconds"])
    col._helper.logs_client = fake
    with mock.patch.object(collector_mod, "time", clock), mock.patch.object(cw_helper_mod, "time", clock):
        result = col.collect(session_id=a["sessionId"], start_time=from_iso(a["startTime"]), end_time=from_iso(a["endTime"]))
    return {"calls": fake.calls, "sleeps": clock.sleeps, "result": result}


def run_dataset(v):
    out = {}
    try:
        if v["method"] == "file":
            with tempfile.TemporaryDirectory() as d:
                path = pathlib.Path(d) / f"dataset.{v['format']}"
                path.write_text(v["content"])
                ds = FileDatasetProvider(str(path)).get_dataset()
        else:
            fake, downloads = FakeServices(v), []
            out["calls"], out["downloads"] = fake.calls, downloads
            client = DatasetClient(region_name="us-west-2")
            client._cp_client = fake

            class Resp:
                def __init__(self, body):
                    self.body = body

                def raise_for_status(self):
                    import requests
                    if isinstance(self.body, dict):
                        raise requests.HTTPError(f"{self.body['status']} error")

                def iter_lines(self, decode_unicode=False):
                    return iter(self.body.encode().splitlines())

            def fake_get(url, **_):
                downloads.append(url)
                return Resp(v["downloads"][url])

            with mock.patch("requests.get", fake_get):
                ds = DatasetManagementServiceProvider(v["args"]["datasetId"], v["args"].get("versionId"), client=client).get_dataset()
        out["result"] = {"scenarios": [from_scenario(s) for s in ds.scenarios]}
    except ValueError:  # includes pydantic ValidationError
        out["error"] = "InvalidDataset"
    except RuntimeError as e:
        out["error"] = "DownloadFailed" if "download" in str(e).lower() else f"Unexpected:{e!r}"
    except Exception as e:
        out["error"] = f"Unexpected:{e!r}"
    return out


def run_scenario(v):
    kind = v["kind"]
    if kind == "promptFile":
        return {"text": (pathlib.Path(executor_mod.__file__).parent / "prompts" / "structured_user_simulator.j2").read_text()}
    if kind == "prompt":
        cfg = SimulationConfig(system_prompt_template=v["customTemplate"]) if "customTemplate" in v else None
        return {"prompt": _render_system_prompt(cfg, ActorProfile(**v["actorProfile"]), v["scenarioDescription"])}
    if kind == "actor":
        return run_actor(v)
    record, invoker = {"actorCalls": []}, Invoker(v)
    with mock.patch.object(executor_mod, "datetime", FakeWallClock()), mock.patch.object(executor_mod, "AgentCoreActorSimulator", fake_actor_class(v, record)):
        sc = to_scenario(v["scenario"])
        ex = PredefinedScenarioExecutor(agent_invoker=invoker) if kind == "predefined" else SimulatedScenarioExecutor(agent_invoker=invoker)
        r = ex.run_scenario(sc)
    out = {**record, "invocations": invoker.calls,
           "result": neutral(drop_none({"scenarioId": r.scenario_id, "sessionId": r.session_id, "status": r.status, "error": r.error, "startTime": r.start_time, "endTime": r.end_time}))}
    return tokenize_sessions(out, [*invoker.sessions, r.session_id])


def run_actor(v):
    llm, rec = list(v["llm"]), {"history": None, "llmPrompts": []}

    class FakeAgent:
        def __init__(self, system_prompt=None, messages=None, **_):
            rec["history"] = [{"role": m["role"], "text": m["content"][0]["text"]} for m in messages]

        def __call__(self, prompt, structured_output_model=None):
            rec["llmPrompts"].append(prompt)
            return type("Result", (), {"structured_output": structured_output_model(**llm.pop(0))})()

    with mock.patch("strands.Agent", FakeAgent):
        sim = AgentCoreActorSimulator(actor_profile={}, initial_query=v["initialQuery"], system_prompt="system", max_turns=v["maxTurns"])
        results = []
        try:
            for c in v["calls"]:
                if c.get("opening"):
                    results.append({"opening": sim.opening_message()})
                else:
                    r = sim.act(c["act"])
                    results.append({"message": r.message, "stop": r.stop, "stopReason": r.stop_reason})
        except ValueError:
            return {**rec, "error": "InvalidOutput"}
    return {**rec, "results": results}


def batch_config(c):
    s = c["dataSource"]
    if s["type"] == "cloudWatch":
        source = CloudWatchDataSourceConfig(service_names=s["serviceNames"], log_group_names=s["logGroupNames"], ingestion_delay_seconds=s["ingestionDelaySeconds"])
    else:
        source = OnlineEvaluationDataSourceConfig(online_evaluation_config_arn=s["onlineEvaluationConfigArn"], **({"use_invocation_time_range": s["useInvocationTimeRange"]} if "useInvocationTimeRange" in s else {}))
    return BatchEvaluationRunConfig(batch_evaluation_name=c["batchEvaluationName"], evaluator_config=BatchEvaluatorConfig(evaluator_ids=c["evaluatorIds"]), data_source=source,
                                    max_concurrent_scenarios=c["maxConcurrentScenarios"], polling_timeout_seconds=c["pollingTimeoutSeconds"],
                                    polling_interval_seconds=c["pollingIntervalSeconds"], description=c.get("description"), kms_key_arn=c.get("kmsKeyArn"), tags=c.get("tags"))


def batch_error(e):
    if isinstance(e, LookupError):
        return {"error": "NotFound"}
    cause = e.__cause__
    if isinstance(cause, ClientError):
        return {"error": f"ServiceError:{cause.response['Error']['Code']}"}
    if isinstance(e, TimeoutError):
        return {"error": "Timeout", "message": str(e)}
    if isinstance(e, ValueError) and str(e).startswith("All "):
        return {"error": "AllScenariosFailed"}
    if isinstance(e, RuntimeError) and "Unknown batch evaluation status" in str(e):
        return {"error": "UnknownStatus"}
    if isinstance(e, ValueError) and "output_data_config" in str(e):
        return {"error": "InvalidArgument"}
    return {"error": f"Unexpected:{e!r}"}


def run_batch(v):
    fake, clock, invoker, record = FakeServices(v), FakeClock(), Invoker(v), {"actorCalls": []}
    runner = BatchEvaluationRunner(region="us-west-2")
    runner.data_plane_client = runner._logs_client = fake
    out = {}
    with mock.patch.object(batch_mod, "time", clock), mock.patch.object(batch_models_mod, "time", clock), \
            mock.patch.object(executor_mod, "datetime", FakeWallClock()), mock.patch.object(executor_mod, "AgentCoreActorSimulator", fake_actor_class(v, record)):
        try:
            if v["method"] == "fetchEvents":
                odc = v["outputDataConfig"]
                res = BatchEvaluationResult(batch_evaluation_id="be-1", batch_evaluation_arn="arn", batch_evaluation_name="nightly", status="COMPLETED", created_at=datetime.now(timezone.utc),
                                            output_data_config=CloudWatchOutputDataConfig(log_group_name=odc["logGroupName"], log_stream_name=odc["logStreamName"]) if odc else None)
                out["result"] = runner.fetch_evaluation_events(res)
            else:
                try:
                    cfg = batch_config(v["config"])
                except ValueError:
                    return {"calls": [], "invocations": {}, "error": "InvalidConfig"}
                ds = Dataset(scenarios=[to_scenario(s) for s in v["dataset"]["scenarios"]])
                res = runner.run_dataset_evaluation(cfg, ds, invoker)
                out["result"] = neutral(res.model_dump(by_alias=True, exclude_none=True), camel_keys=True)
        except Exception as e:
            out.update(batch_error(e))
    out.update(invocations=invoker.by_scenario, calls=neutral(fake.calls), sleeps=clock.sleeps)
    return tokenize_sessions(out, invoker.sessions)


SUITES = (("adot", run_adot), ("client", run_client), ("wait", run_wait), ("code_evaluator", run_code_evaluator), ("runner", run_runner),
          ("collector", run_collector), ("dataset", run_dataset), ("scenario", run_scenario), ("batch", run_batch))
def run_one(fn, v):
    INSTANCES.clear()
    actual = fn(v)
    unexpected = [op for f in INSTANCES for op in f.unexpected]
    if unexpected and isinstance(actual, dict):
        actual = {**actual, "unexpected": unexpected}
    return actual


out = {suite: [{"id": v["id"], "actual": run_one(fn, v)} for v in load(suite) if "python" in v.get("langs", ["python"])] for suite, fn in SUITES}
json.dump(out, sys.stdout, ensure_ascii=False)
