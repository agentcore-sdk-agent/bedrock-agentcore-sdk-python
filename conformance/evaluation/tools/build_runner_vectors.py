"""Hand-specified tests for span collection, datasets, scenario execution and the batch runner.

Expected values are written from spec/evaluation/*.md and spec/evaluation/data.json, NOT recorded from an SDK.
The only exception is the built-in simulator prompt, rendered here from the spec's own template file.
Each test lists the decisions (V-xx) it checks. Fake semantics are described in conformance/README.md.

Run from python-sdk/ (needs jinja2):  uv run python ../conformance/evaluation/tools/build_runner_vectors.py
"""
import json, pathlib

OUT = pathlib.Path(__file__).parents[1]
SPEC = pathlib.Path(__file__).parents[3] / "spec" / "evaluation"
DATA = json.loads((SPEC / "data.json").read_text())
COL, DS, SC, BR = DATA["collector"], DATA["datasets"], DATA["scenarios"], DATA["batchRunner"]
compact = lambda x: json.dumps(x, separators=(",", ":"), ensure_ascii=False)  # V-57


def epoch(iso):  # "2026-01-01T00:00:00Z" -> 1767225600
    from datetime import datetime
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp())


def iso(n):  # fake clock (README): the k-th clock reading is 2026-01-01T00:00:00Z + k seconds
    return f"2026-01-01T00:{n // 60:02d}:{n % 60:02d}Z"


# ---------------------------------------------------------------- span collection
K = []
def k(d, why, args, responses, expect): K.append({"decisions": d, "why": why, "args": args, "responses": responses, "expect": expect})

START, END = "2026-01-01T00:00:00Z", "2026-01-01T00:10:00Z"
LG = "/aws/bedrock-agentcore/runtimes/my-agent-DEFAULT"
A = {"logGroupName": LG, "sessionId": "sess-1", "startTime": START, "endTime": END, "maxWaitSeconds": 300, "pollIntervalSeconds": 30}
query = lambda sid: COL["query"].replace("{sessionId}", sid)
def SQ(lg, sid="sess-1"): return {"op": "StartQuery", "params": {"logGroupName": lg, "startTime": epoch(START), "endTime": epoch(END) + COL["endTimeBufferSeconds"], "queryString": query(sid)}}
GQ = lambda q: {"op": "GetQueryResults", "params": {"queryId": q}}
row = lambda doc: [{"field": "@timestamp", "value": "2026-01-01 00:00:01.000"}, {"field": "@message", "value": doc if isinstance(doc, str) else json.dumps(doc)}]
done = lambda *docs: {"status": "Complete", "results": [row(x) for x in docs], "statistics": {"recordsMatched": len(docs)}}
span = lambda sid, end, **kw: {"scope": {"name": "strands"}, "traceId": "t1", "spanId": sid, "endTimeUnixNano": end, **kw}
S1, S2, S3 = span("a", 300), span("b", 100), span("c", 200)
two = {"StartQuery": [{"queryId": "q1"}, {"queryId": "q2"}]}

k(["V-35", "V-36"], "queries aws/spans then the agent's log group with the session filter and a 60 s end buffer; results merged and sorted by endTimeUnixNano",
  A, {**two, "GetQueryResults": [done(S1, S2), done(S3)]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), SQ(LG), GQ("q2")], "sleeps": [], "result": [S2, S3, S1]})
k(["V-36"], "non-JSON @message rows are skipped; a span without endTimeUnixNano sorts first",
  A, {**two, "GetQueryResults": [done("not json", S1), done({"scope": {}, "traceId": "t1", "spanId": "x"})]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), SQ(LG), GQ("q2")], "sleeps": [], "result": [{"scope": {}, "traceId": "t1", "spanId": "x"}, S1]})
k(["V-37"], "query results polled with exponential backoff until Complete",
  A, {**two, "GetQueryResults": [{"status": "Running"}, {"status": "Running"}, done(S1), done()]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), GQ("q1"), GQ("q1"), SQ(LG), GQ("q2")], "sleeps": [0.5, 1.0], "result": [S1]})
qp = COL["queryPolling"]
backoff = [min(qp["initialBackoffSeconds"] * 2 ** i, qp["maxBackoffSeconds"]) for i in range(qp["maxAttempts"])]
k(["V-37"], "a query still running after 30 attempts contributes nothing (backoff capped at 5 s); the other log group still counts",
  A, {**two, "GetQueryResults": [{"status": "Running"}] * qp["maxAttempts"] + [done(S3)]},
  {"calls": [SQ(COL["spansLogGroup"])] + [GQ("q1")] * qp["maxAttempts"] + [SQ(LG), GQ("q2")], "sleeps": backoff, "result": [S3]})
k(["V-37"], "a Failed query or a StartQuery error contributes nothing, without raising (maxWait below pollInterval: one round only)",
  {**A, "maxWaitSeconds": 20}, {"StartQuery": [{"queryId": "q1"}, {"error": "AccessDeniedException"}], "GetQueryResults": [{"status": "Failed"}]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), SQ(LG)], "sleeps": [], "result": []})
k(["V-38"], "no spans yet: wait pollInterval and query again",
  A, {"StartQuery": [{"queryId": "q1"}, {"queryId": "q2"}, {"queryId": "q3"}, {"queryId": "q4"}], "GetQueryResults": [done(), done(), done(), done(S1)]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), SQ(LG), GQ("q2"), SQ(COL["spansLogGroup"]), GQ("q3"), SQ(LG), GQ("q4")], "sleeps": [30], "result": [S1]})
k(["V-38"], "never any spans: stop when the next wait would pass maxWait, and return no spans",
  {**A, "maxWaitSeconds": 60}, {"StartQuery": [{"queryId": "q"}], "GetQueryResults": [done()]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q"), SQ(LG), GQ("q")] * 3, "sleeps": [30, 30], "result": []})
k(["V-39"], "quotes and backslashes in the session id are escaped in the query",
  {**A, "sessionId": 'a"b\\c'}, {**two, "GetQueryResults": [done(S1), done()]},
  {"calls": [SQ(COL["spansLogGroup"], 'a\\"b\\\\c'), GQ("q1"), SQ(LG, 'a\\"b\\\\c'), GQ("q2")], "sleeps": [], "result": [S1]})
BIG1, BIG2 = span("late", 1765000000123456789), span("early", 1765000000123456788)
k(["V-02", "V-36"], "19-digit endTimeUnixNano values stay exact and sort exactly (they are equal as 64-bit floats)",
  A, {**two, "GetQueryResults": [done(BIG1, BIG2), done()]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), SQ(LG), GQ("q2")], "sleeps": [], "result": [BIG2, BIG1]})
k(["V-37"], "Cancelled and Timeout are final like Failed: no further GetQueryResults calls for that query",
  {**A, "maxWaitSeconds": 20}, {**two, "GetQueryResults": [{"status": "Cancelled"}, {"status": "Timeout"}, done(S1)]},
  {"calls": [SQ(COL["spansLogGroup"]), GQ("q1"), SQ(LG), GQ("q2")], "sleeps": [], "result": []})

# ---------------------------------------------------------------- datasets
D = []
def dfile(d, why, fmt, content, expect): D.append({"decisions": d, "why": why, "method": "file", "format": fmt, "content": content, "expect": expect})
def dsvc(d, why, args, responses, downloads, expect): D.append({"decisions": d, "why": why, "method": "service", "args": args, "responses": responses, "downloads": downloads, "expect": expect})
P = lambda sid, turns, **kw: {"type": "predefined", "scenarioId": sid, "turns": turns, **kw}
SIM = lambda sid, **kw: {"type": "simulated", "scenarioId": sid, "scenarioDescription": kw.pop("scenarioDescription", ""), "actorProfile": kw.pop("actorProfile"),
                         "maxTurns": kw.pop("maxTurns", DS["defaultMaxTurns"]), **kw}
AP = {"traits": {"tone": "terse"}, "context": "frequent flyer", "goal": "change a flight"}
raw = [{"scenario_id": "weather", "turns": [{"input": "hi", "expected_response": "hello"}, {"input": {"city": "Paris"}}],
        "expected_trajectory": ["get_weather"], "assertions": ["polite"], "metadata": {"owner": "qa"}, "future_field": 1},
       {"scenario_id": "one-shot", "input": "what time is it?"},
       {"scenario_id": "flyer", "actor_profile": AP, "scenario_description": "rebooking", "input": "I need to change my flight", "max_turns": 4}]
parsed = {"scenarios": [P("weather", [{"input": "hi", "expectedResponse": "hello"}, {"input": {"city": "Paris"}}], expectedTrajectory=["get_weather"], assertions=["polite"], metadata={"owner": "qa"}),
                        P("one-shot", [{"input": "what time is it?"}]),
                        SIM("flyer", actorProfile=AP, scenarioDescription="rebooking", input="I need to change my flight", maxTurns=4)]}
dfile(["V-40", "V-41"], "JSON file: turns -> predefined, bare input -> one-turn predefined, actor_profile -> simulated; unknown fields ignored",
      "json", json.dumps({"scenarios": raw}), {"result": parsed})
dfile(["V-40"], "JSONL file: one scenario per line, blank lines skipped", "jsonl", "\n".join(json.dumps(r) for r in raw[:2]) + "\n\n",
      {"result": {"scenarios": parsed["scenarios"][:2]}})
dfile(["V-41"], "a simulated scenario's max_turns defaults to 10", "json", json.dumps({"scenarios": [{"scenario_id": "s", "actor_profile": AP}]}),
      {"result": {"scenarios": [SIM("s", actorProfile=AP)]}})
for why, sc in (("both turns and actor_profile", {"scenario_id": "x", "turns": [{"input": "a"}], "actor_profile": AP}),
                ("none of turns, actor_profile or input", {"scenario_id": "x", "assertions": ["a"]})):
    dfile(["V-41"], f"{why} -> InvalidDataset", "json", json.dumps({"scenarios": [sc]}), {"error": "InvalidDataset"})
for why, scs in (("no scenarios", []), ("duplicate scenario ids", [{"scenario_id": "x", "input": "a"}, {"scenario_id": "x", "input": "b"}]),
                 ("empty turns", [{"scenario_id": "x", "turns": []}]), ("max_turns below 1", [{"scenario_id": "x", "actor_profile": AP, "max_turns": 0}]),
                 ("missing scenario_id", [{"input": "a"}])):
    dfile(["V-42"], f"{why} -> InvalidDataset", "json", json.dumps({"scenarios": scs}), {"error": "InvalidDataset"})
URL = "https://example-bucket.s3.amazonaws.com/ds-1.jsonl"
dsvc(["V-43"], "service dataset: GetDataset (DRAFT when no version), then download the JSONL file", {"datasetId": "ds-1"},
     {"GetDataset": [{"datasetId": "ds-1", "status": "ACTIVE", "downloadUrl": URL}]}, {URL: "\n".join(json.dumps(r) for r in raw[:2])},
     {"calls": [{"op": "GetDataset", "params": {"datasetId": "ds-1"}}], "downloads": [URL], "result": {"scenarios": parsed["scenarios"][:2]}})
dsvc(["V-43"], "service dataset with a version id passes datasetVersion", {"datasetId": "ds-1", "versionId": "3"},
     {"GetDataset": [{"datasetId": "ds-1", "status": "ACTIVE", "downloadUrl": URL}]}, {URL: json.dumps(raw[1])},
     {"calls": [{"op": "GetDataset", "params": {"datasetId": "ds-1", "datasetVersion": "3"}}], "downloads": [URL], "result": {"scenarios": [parsed["scenarios"][1]]}})
dsvc(["V-43"], "no downloadUrl -> InvalidDataset, nothing downloaded", {"datasetId": "ds-1"}, {"GetDataset": [{"datasetId": "ds-1", "status": "CREATING"}]}, {},
     {"calls": [{"op": "GetDataset", "params": {"datasetId": "ds-1"}}], "downloads": [], "error": "InvalidDataset"})
dsvc(["V-43"], "download fails -> DownloadFailed", {"datasetId": "ds-1"}, {"GetDataset": [{"datasetId": "ds-1", "downloadUrl": URL}]}, {URL: {"status": 403}},
     {"calls": [{"op": "GetDataset", "params": {"datasetId": "ds-1"}}], "downloads": [URL], "error": "DownloadFailed"})

for why, content in (("text that isn't JSON", "{not json"), ("no scenarios key", json.dumps({"items": []})),
                     ("turns is null", json.dumps({"scenarios": [{"scenario_id": "x", "turns": None}]})),
                     ("a turn without input", json.dumps({"scenarios": [{"scenario_id": "x", "turns": [{"expected_response": "a"}]}]}))):
    dfile(["V-42"], f"{why} -> InvalidDataset", "json", content, {"error": "InvalidDataset"})
dfile(["V-42"], "a key repeated with a different value -> InvalidDataset", "json",
      '{"scenarios": [{"scenario_id": "a", "scenario_id": "b", "input": "hi"}]}', {"error": "InvalidDataset"})
dfile(["V-42"], "a key repeated with the same value is accepted", "jsonl",
      '{"scenario_id": "a", "input": "hi", "input": "hi"}', {"result": {"scenarios": [{"type": "predefined", "scenarioId": "a", "turns": [{"input": "hi"}]}]}})

# ---------------------------------------------------------------- scenario execution
S = []
def s(d, why, kind, expect, **kw): S.append({"decisions": d, "why": why, "kind": kind, **kw, "expect": expect})
SID = lambda sc: f"{{session:{sc}}}"
s(["V-46", "V-47"], "predefined: one session id for every turn; payloads sent as given, in order", "predefined",
  {"invocations": [{"payload": "hi", "sessionId": SID("weather")}, {"payload": {"city": "Paris"}, "sessionId": SID("weather")}],
   "result": {"scenarioId": "weather", "sessionId": SID("weather"), "status": "COMPLETED"}},
  scenario=P("weather", [{"input": "hi"}, {"input": {"city": "Paris"}}]))
s(["V-47"], "predefined: the first failing turn stops the scenario, FAILED with the error text", "predefined",
  {"invocations": [{"payload": "ok", "sessionId": SID("bad")}, {"payload": "FAIL", "sessionId": SID("bad")}],
   "result": {"scenarioId": "bad", "sessionId": SID("bad"), "status": "FAILED", "error": "agent failed on FAIL"}},
  scenario=P("bad", [{"input": "ok"}, {"input": "FAIL"}, {"input": "never"}]))
FLY = SIM("flyer", actorProfile=AP, input="I need to change my flight", maxTurns=4)
s(["V-48"], "simulated with input: first payload is the input; each agent reply goes to the actor; stops when the actor stops", "simulated",
  {"actorInit": {"initialQuery": "I need to change my flight", "maxTurns": 4},
   "invocations": [{"payload": "I need to change my flight", "sessionId": SID("flyer")}, {"payload": "AB123", "sessionId": SID("flyer")}],
   "actorCalls": [{"act": "Which booking?"}, {"act": "Done, rebooked."}],
   "result": {"scenarioId": "flyer", "sessionId": SID("flyer"), "status": "COMPLETED"}},
  scenario=FLY, agentReplies=["Which booking?", "Done, rebooked."],
  actor={"acts": [{"message": "AB123", "stop": False}, {"message": None, "stop": True, "stopReason": "goal_completed"}]})
s(["V-48"], "simulated without input: the actor writes the opening message (not counted as a turn)", "simulated",
  {"actorInit": {"initialQuery": None, "maxTurns": 10},
   "invocations": [{"payload": "Hello, I want a refund", "sessionId": SID("refund")}],
   "actorCalls": [{"opening": True}, {"act": "Refund issued."}],
   "result": {"scenarioId": "refund", "sessionId": SID("refund"), "status": "COMPLETED"}},
  scenario=SIM("refund", actorProfile=AP), agentReplies=["Refund issued."],
  actor={"opening": "Hello, I want a refund", "acts": [{"message": None, "stop": True, "stopReason": "goal_completed"}]})
s(["V-48"], "simulated: the executor stops at maxTurns even if the actor never stops", "simulated",
  {"invocations": [{"payload": p, "sessionId": SID("loop")} for p in ("start", "m1")], "actorCalls": [{"act": "r1"}, {"act": "r2"}],
   "result": {"scenarioId": "loop", "sessionId": SID("loop"), "status": "COMPLETED"}},
  scenario=SIM("loop", actorProfile=AP, input="start", maxTurns=2), agentReplies=["r1", "r2", "r3"],
  actor={"acts": [{"message": "m1", "stop": False}, {"message": "m2", "stop": False}, {"message": "m3", "stop": False}]})
s(["V-48"], "simulated: an agent error ends the scenario as FAILED", "simulated",
  {"invocations": [{"payload": "FAIL", "sessionId": SID("boom")}], "actorCalls": [],
   "result": {"scenarioId": "boom", "sessionId": SID("boom"), "status": "FAILED", "error": "agent failed on FAIL"}},
  scenario=SIM("boom", actorProfile=AP, input="FAIL"), agentReplies=[], actor={"acts": []})
s(["V-49", "V-57"], "agent output sent to the actor: strings as is, structured output as compact JSON", "simulated",
  {"actorCalls": [{"act": compact({"answer": "Paris", "note": "café"})}]},
  scenario=SIM("json", actorProfile=AP, input="q", maxTurns=1), agentReplies=[{"answer": "Paris", "note": "café"}],
  actor={"acts": [{"message": None, "stop": True, "stopReason": "goal_completed"}]})
G = SC["greetings"]
def a(d, why, expect, **kw): S.append({"decisions": d, "why": why, "kind": "actor", **kw, "expect": expect})
a(["V-50"], "actor with an initial query starts from [greeting, initial query]; stop=true -> goal_completed",
  {"history": [{"role": "user", "text": "$greeting"}, {"role": "assistant", "text": "I need to change my flight"}],
   "results": [{"message": "AB123", "stop": False, "stopReason": None}, {"message": None, "stop": True, "stopReason": "goal_completed"}],
   "llmPrompts": ["Which booking?", "Done."]},
  initialQuery="  I need to change my flight ", maxTurns=10, calls=[{"act": " Which booking? "}, {"act": "Done."}],
  llm=[{"reasoning": "r", "stop": False, "message": "AB123"}, {"reasoning": "r", "stop": True, "message": None}])
a(["V-50"], "actor reaching maxTurns stops with max_turns; a null message while not stopping counts as goal_completed",
  {"results": [{"message": None, "stop": True, "stopReason": "goal_completed"}]},
  initialQuery="q", maxTurns=5, calls=[{"act": "x"}], llm=[{"reasoning": "r", "stop": False, "message": None}])
a(["V-50"], "actor stops with max_turns on its maxTurns-th reply",
  {"results": [{"message": "m1", "stop": False, "stopReason": None}, {"message": "m2", "stop": True, "stopReason": "max_turns"}]},
  initialQuery="q", maxTurns=2, calls=[{"act": "x"}, {"act": "y"}], llm=[{"reasoning": "r", "stop": False, "message": "m1"}, {"reasoning": "r", "stop": False, "message": "m2"}])
a(["V-50"], "actor without an initial query: empty history; the opening message answers a greeting",
  {"history": [], "llmPrompts": ["$greeting"], "results": [{"opening": "Hi, I want a refund"}]},
  initialQuery=None, maxTurns=10, calls=[{"opening": True}], llm=[{"reasoning": "r", "stop": False, "message": "Hi, I want a refund"}])
a(["V-50"], "an opening message of null is an error", {"error": "InvalidOutput"},
  initialQuery=None, maxTurns=10, calls=[{"opening": True}], llm=[{"reasoning": "r", "stop": True, "message": None}])

import jinja2
tmpl_text = (SPEC / SC["builtInPromptFile"]).read_text()
env = jinja2.Environment(autoescape=False, keep_trailing_newline=True)
render = lambda **kw: env.from_string(tmpl_text).render(**kw)
s(["V-51"], "the SDK ships the spec's built-in simulator prompt unchanged", "promptFile", {"text": tmpl_text})
s(["V-51"], "built-in prompt: actor profile as compact JSON, scenario description first", "prompt",
  {"prompt": render(actor_profile=compact(AP), scenario_description="rebooking", output_schema=None)},
  actorProfile=AP, scenarioDescription="rebooking")
s(["V-51"], "built-in prompt without a description", "prompt",
  {"prompt": render(actor_profile=compact(AP), scenario_description="", output_schema=None)}, actorProfile=AP, scenarioDescription="")
s(["V-51"], "custom prompt template gets actor_profile as an object with traits, context and goal", "prompt",
  {"prompt": "goal=change a flight; context=frequent flyer; desc=rebooking"},
  actorProfile=AP, scenarioDescription="rebooking",
  customTemplate="goal={{ actor_profile.goal }}; context={{ actor_profile.context }}; desc={{ scenario_description }}")

s(["V-51"], "printing actor_profile in a custom template gives its compact JSON, as in the built-in prompt", "prompt",
  {"prompt": f"profile={compact(AP)}"}, actorProfile=AP, scenarioDescription="", customTemplate="profile={{ actor_profile }}")
s(["V-49", "V-57"], "every non-string agent output (list, number, bool, null) reaches the actor as compact JSON, never a language's own printing", "simulated",
  {"actorCalls": [{"act": compact(["a", 1.5, True, None])}]},
  scenario=SIM("list", actorProfile=AP, input="q", maxTurns=1), agentReplies=[["a", 1.5, True, None]],
  actor={"acts": [{"message": None, "stop": True, "stopReason": "goal_completed"}]})
# V-68: SDKs without simulation reject a simulated scenario before invoking the agent
s(["V-68"], "an SDK without simulation rejects a simulated scenario with Unsupported, without invoking the agent", "simulated",
  {"invocations": [], "error": "Unsupported"}, langs=["ts", "rust"],
  scenario=SIM("sim", actorProfile=AP, input="q", maxTurns=1), agentReplies=["a"], actor={"acts": []})
for v in S:  # simulation (simulated scenarios, the actor and its prompt) is Python-only (README scope)
    if v["kind"] in ("simulated", "actor", "prompt", "promptFile") and "V-68" not in v["decisions"]:
        v["langs"] = ["python"]
for v in S:  # scenario results carry the fake clock's first two readings
    if v["kind"] in ("predefined", "simulated") and "result" in v["expect"]:
        v["expect"]["result"].update(startTime=iso(0), endTime=iso(1))

# ---------------------------------------------------------------- batch runner
B = []
def b(d, why, expect, **kw):
    v = {"decisions": d, "why": why, "method": kw.pop("method", "run"), **kw, "expect": expect}
    B.append(v)
CW = {"type": "cloudWatch", "serviceNames": ["weather-agent"], "logGroupNames": [LG], "ingestionDelaySeconds": 0}
CFG = {"batchEvaluationName": "nightly", "evaluatorIds": ["Builtin.Helpfulness", "Builtin.Correctness"], "dataSource": CW,
       "maxConcurrentScenarios": 1, "pollingTimeoutSeconds": 120, "pollingIntervalSeconds": 30}
ARN = "arn:aws:bedrock-agentcore:us-west-2:123456789012:batch-evaluation/be-1"
STARTED = {"batchEvaluationId": "be-1", "batchEvaluationArn": ARN}
DONE = {"batchEvaluationId": "be-1", "batchEvaluationName": "nightly", "status": "COMPLETED", "createdAt": "2026-01-01T01:00:00Z"}
GB = {"op": "GetBatchEvaluation", "params": {"batchEvaluationId": "be-1"}}
EVS = [{"evaluatorId": "Builtin.Helpfulness"}, {"evaluatorId": "Builtin.Correctness"}]
two_sc = [P("weather", [{"input": "hi", "expectedResponse": "hello"}, {"input": "and tomorrow?"}], assertions=["polite"], expectedTrajectory=["get_weather"]),
          P("plain", [{"input": "hey"}])]
GT_W = {"assertions": [{"text": "polite"}], "expectedTrajectory": {"toolNames": ["get_weather"]},
        "turns": [{"input": {"prompt": "hi"}, "expectedResponse": {"text": "hello"}}, {"input": {"prompt": "and tomorrow?"}}]}
GT_P = {"turns": [{"input": {"prompt": "hey"}}]}
def START_CALL(meta, source, **extra):
    return {"op": "StartBatchEvaluation", "params": {"batchEvaluationName": "nightly", "evaluators": EVS, "dataSourceConfig": source,
                                                     "evaluationMetadata": {"sessionMetadata": meta}, **extra}}
def CW_SRC(sessions, start, end):
    return {"cloudWatchLogs": {"serviceNames": ["weather-agent"], "logGroupNames": [LG],
                               "filterConfig": {"timeRange": {"startTime": start, "endTime": end}, "sessionIds": sessions}}}
RES = {"batchEvaluationId": "be-1", "batchEvaluationArn": ARN, "batchEvaluationName": "nightly", "status": "COMPLETED", "createdAt": "2026-01-01T01:00:00Z", "agentInvocationFailures": []}
# Clock readings: scenario 1 start=0 end=1, scenario 2 start=2 end=3 (concurrency 1).
b(["V-53", "V-54", "V-55", "V-56"], "two scenarios: one StartBatchEvaluation with every session, its ground truth and the overall time range; then poll to COMPLETED",
  {"invocations": {"weather": ["hi", "and tomorrow?"], "plain": ["hey"]},
   "calls": [START_CALL([{"sessionId": SID("weather"), "testScenarioId": "weather", "groundTruth": {"inline": GT_W}},
                         {"sessionId": SID("plain"), "testScenarioId": "plain", "groundTruth": {"inline": GT_P}}],
                        CW_SRC([SID("weather"), SID("plain")], iso(0), iso(3))), GB, GB],
   "sleeps": [30], "result": RES},
  config=CFG, dataset={"scenarios": two_sc}, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{**DONE, "status": "IN_PROGRESS"}, DONE]})
b(["V-56", "V-57"], "a structured turn input becomes a compact JSON prompt, non-ASCII characters unescaped",
  {"calls": [START_CALL([{"sessionId": SID("paris"), "testScenarioId": "paris", "groundTruth": {"inline": {"turns": [{"input": {"prompt": compact({"unit": "°C", "city": "Paris"})}}]}}}],
                        CW_SRC([SID("paris")], iso(0), iso(1))), GB]},
  config=CFG, dataset={"scenarios": [P("paris", [{"input": {"unit": "°C", "city": "Paris"}}])]}, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
b(["V-53"], "the CloudWatch ingestion delay is waited once, before StartBatchEvaluation", {"sleeps": [45]},
  config={**CFG, "dataSource": {**CW, "ingestionDelaySeconds": 45}}, dataset={"scenarios": [P("plain", [{"input": "hey"}])]},
  responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
b(["V-53", "V-58"], "failed scenarios are reported, not submitted; only the others are evaluated",
  {"calls": [START_CALL([{"sessionId": SID("plain"), "testScenarioId": "plain", "groundTruth": {"inline": GT_P}}], CW_SRC([SID("plain")], iso(2), iso(3))), GB],
   "result": {**RES, "agentInvocationFailures": [{"scenarioId": "bad", "errorMessage": "agent failed on FAIL"}]}},
  config=CFG, dataset={"scenarios": [P("bad", [{"input": "FAIL"}]), P("plain", [{"input": "hey"}])]},
  responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
b(["V-53"], "every scenario failed -> AllScenariosFailed, no service call", {"calls": [], "error": "AllScenariosFailed"},
  config=CFG, dataset={"scenarios": [P("bad", [{"input": "FAIL"}])]}, responses={})
b(["V-54"], "optional fields sent only when set",
  {"sleeps": [], "calls": [START_CALL([{"sessionId": SID("s"), "testScenarioId": "s", "groundTruth": {"inline": {"turns": [{"input": {"prompt": "q"}}]}}}], {"onlineEvaluationConfigSource": {"onlineEvaluationConfigArn": "arn:oec"}},
                        description="nightly run", kmsKeyArn="arn:kms", tags={"team": "qa"}), GB]},
  config={**CFG, "description": "nightly run", "kmsKeyArn": "arn:kms", "tags": {"team": "qa"},
          "dataSource": {"type": "onlineEvaluation", "onlineEvaluationConfigArn": "arn:oec", "useInvocationTimeRange": False}},
  dataset={"scenarios": [P("s", [{"input": "q"}])]}, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
b(["V-53", "V-55"], "online evaluation source with the invocation time range (timeRange); no ingestion sleep for online sources",
  {"sleeps": [], "calls": [START_CALL([{"sessionId": SID("plain"), "testScenarioId": "plain", "groundTruth": {"inline": GT_P}}],
                        {"onlineEvaluationConfigSource": {"onlineEvaluationConfigArn": "arn:oec", "timeRange": {"startTime": iso(0), "endTime": iso(1)}}}), GB]},
  config={**CFG, "dataSource": {"type": "onlineEvaluation", "onlineEvaluationConfigArn": "arn:oec"}}, dataset={"scenarios": [P("plain", [{"input": "hey"}])]},
  responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
b(["V-58"], "sessions and failures are listed in dataset order, whatever order the scenarios finish in",
  {"calls": [START_CALL([{"sessionId": SID(x), "testScenarioId": x, "groundTruth": {"inline": {"turns": [{"input": {"prompt": "go"}}]}}} for x in ("slow", "medium", "fast")],
                        {"cloudWatchLogs": {"serviceNames": ["weather-agent"], "logGroupNames": [LG], "filterConfig": {"timeRange": "$any", "sessionIds": [SID(x) for x in ("slow", "medium", "fast")]}}}), GB],
   "result": {**RES, "agentInvocationFailures": [{"scenarioId": x, "errorMessage": "agent failed on FAIL"} for x in ("slow-bad", "fast-bad")]}},
  config={**CFG, "maxConcurrentScenarios": 5}, invokeDelays={"slow": 0.6, "slow-bad": 0.45, "medium": 0.3},
  dataset={"scenarios": [P("slow", [{"input": "go"}]), P("slow-bad", [{"input": "FAIL"}]), P("medium", [{"input": "go"}]), P("fast", [{"input": "go"}]), P("fast-bad", [{"input": "FAIL"}])]},
  responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
one = {"scenarios": [P("plain", [{"input": "hey"}])]}
b(["V-59"], "FAILED is terminal: the result is returned, not raised", {"sleeps": [], "result": {**RES, "status": "FAILED", "errorDetails": ["quota"]}},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{**DONE, "status": "FAILED", "errorDetails": ["quota"]}]})
b(["V-59"], "PENDING and STOPPING keep polling; STOPPED is returned", {"calls": ["$any", GB, GB, GB], "sleeps": [30, 30], "result": {**RES, "status": "STOPPED"}},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{**DONE, "status": "PENDING"}, {**DONE, "status": "STOPPING"}, {**DONE, "status": "STOPPED"}]})
b(["V-59"], "an unknown status -> UnknownStatus", {"error": "UnknownStatus"},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{**DONE, "status": "MYSTERY"}]})
b(["V-59"], "timeout is checked before each poll: polls at t=0,30,60,90,120, then Timeout",
  {"calls": ["$any"] + [GB] * 5, "sleeps": [30] * 5, "error": "Timeout", "message": BR["timeoutMessage"].format(timeout=120, batchEvaluationId="be-1")},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{**DONE, "status": "IN_PROGRESS"}]})
b(["V-59"], "a GetBatchEvaluation error -> ServiceError", {"error": "ServiceError:ThrottlingException", "calls": ["$any", GB]},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{"error": "ThrottlingException"}]})
b(["V-59"], "a StartBatchEvaluation error -> ServiceError, no polling", {"error": "ServiceError:ValidationException", "calls": ["$any"]},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [{"error": "ValidationException"}]})
SUMMARY = {"numberOfSessionsCompleted": 2, "numberOfSessionsFailed": 0, "totalNumberOfSessions": 2,
           "evaluatorSummaries": [{"evaluatorId": "Builtin.Helpfulness", "statistics": {"averageScore": 0.75}, "totalEvaluated": 2, "totalFailed": 0}]}
INSIGHT = {"type": "FAILURE", "name": "Wrong tool", "affectedSessionCount": 1,
           "rootCauses": [{"name": "Ambiguous tool names", "suggestedFix": "Rename", "affectedSessionCount": 1,
                           "sampleSessions": [{"sessionId": "s1", "findings": [{"description": "called get_time", "targetId": "sp1", "targetType": "SPAN_ID", "confidence": 0.9}]}]}]}
b(["V-60"], "result: response fields, summaries and insights; outputDataConfig from outputConfig.cloudWatchConfig",
  {"result": {**RES, "status": "COMPLETED_WITH_ERRORS", "updatedAt": "2026-01-01T01:05:00Z", "description": "d", "kmsKeyArn": "arn:kms",
              "evaluationResults": SUMMARY, "insightResults": [INSIGHT], "outputDataConfig": {"logGroupName": "/aws/eval/results", "logStreamName": "be-1"}}},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{**DONE, "status": "COMPLETED_WITH_ERRORS", "updatedAt": "2026-01-01T01:05:00Z",
      "description": "d", "kmsKeyArn": "arn:kms", "evaluationResults": SUMMARY, "insightResults": [INSIGHT],
      "outputConfig": {"cloudWatchConfig": {"logGroupName": "/aws/eval/results", "logStreamName": "be-1"}}}]})
for why, cfg in (("pollingTimeoutSeconds not above pollingIntervalSeconds", {**CFG, "pollingTimeoutSeconds": 30}),
                 ("maxConcurrentScenarios 0", {**CFG, "maxConcurrentScenarios": 0}),
                 ("no evaluators", {**CFG, "evaluatorIds": []}),
                 ("two service names", {**CFG, "dataSource": {**CW, "serviceNames": ["a", "b"]}}),
                 ("six log groups", {**CFG, "dataSource": {**CW, "logGroupNames": [f"/lg{i}" for i in range(6)]}}),
                 ("negative ingestion delay", {**CFG, "dataSource": {**CW, "ingestionDelaySeconds": -1}})):
    b(["V-61"], f"{why} -> InvalidConfig before any call", {"calls": [], "invocations": {}, "error": "InvalidConfig"}, config=cfg, dataset=one, responses={})
ODC = {"logGroupName": "/aws/eval/results", "logStreamName": "be-1"}
GL = lambda **p: {"op": "GetLogEvents", "params": {"logGroupName": ODC["logGroupName"], "logStreamName": ODC["logStreamName"], **p}}
EV1, EV2 = {"gen_ai.evaluation.name": "Builtin.Helpfulness", "gen_ai.evaluation.score.value": 1.0}, {"gen_ai.evaluation.name": "Builtin.Correctness", "gen_ai.evaluation.score.value": 0.5}
b(["V-62"], "events: read from the head, follow nextForwardToken (startFromHead stays true, as the logs API requires) until it repeats; non-JSON events skipped",
  {"calls": [GL(startFromHead=True), GL(startFromHead=True, nextToken="f1"), GL(startFromHead=True, nextToken="f2")], "result": [EV1, EV2]}, method="fetchEvents", outputDataConfig=ODC,
  responses={"GetLogEvents": [{"events": [{"message": json.dumps(EV1)}, {"message": "plain text"}], "nextForwardToken": "f1"},
                              {"events": [{"message": json.dumps(EV2)}], "nextForwardToken": "f2"}, {"events": [], "nextForwardToken": "f2"}]})
b(["V-62"], "no outputDataConfig -> InvalidArgument", {"calls": [], "error": "InvalidArgument"}, method="fetchEvents", outputDataConfig=None, responses={})
b(["V-62"], "log stream not there yet -> NotFound", {"calls": [GL(startFromHead=True)], "error": "NotFound"}, method="fetchEvents", outputDataConfig=ODC,
  responses={"GetLogEvents": [{"error": "ResourceNotFoundException"}]})

b(["V-60"], "a poll response without createdAt -> InvalidResponse", {"error": "InvalidResponse"},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [{k: x for k, x in DONE.items() if k != "createdAt"}]})
b(["V-61"], "an empty onlineEvaluationConfigArn -> InvalidConfig before any call", {"calls": [], "invocations": {}, "error": "InvalidConfig"},
  config={**CFG, "dataSource": {"type": "onlineEvaluation", "onlineEvaluationConfigArn": ""}}, dataset=one, responses={})
b(["V-60"], "a start response without batchEvaluationId -> InvalidResponse, no polling", {"error": "InvalidResponse", "calls": ["$any"]},
  config=CFG, dataset=one, responses={"StartBatchEvaluation": [{"batchEvaluationArn": ARN}]})
b(["V-61"], "pollingIntervalSeconds below 1 -> InvalidConfig before any call", {"calls": [], "invocations": {}, "error": "InvalidConfig"},
  config={**CFG, "pollingIntervalSeconds": 0, "pollingTimeoutSeconds": 10}, dataset=one, responses={})
SIM1 = SIM("s", actorProfile=AP, input="q", maxTurns=1)
b(["V-56"], "a simulated scenario without assertions has no groundTruth key", {"calls": [START_CALL([{"sessionId": SID("s"), "testScenarioId": "s"}], CW_SRC([SID("s")], iso(0), iso(1))), GB]},
  langs=["python"], config=CFG, dataset={"scenarios": [SIM1]}, actor={"acts": [{"message": None, "stop": True, "stopReason": "goal_completed"}]},
  agentReplies=["a"], responses={"StartBatchEvaluation": [STARTED], "GetBatchEvaluation": [DONE]})
b(["V-68"], "an SDK without simulation rejects a dataset with a simulated scenario before any agent or service call",
  {"invocations": {}, "calls": [], "error": "Unsupported"}, langs=["ts", "rust"],
  config=CFG, dataset={"scenarios": [P("plain", [{"input": "hey"}]), SIM1]}, responses={})

for prefix, vs, name in (("K", K, "collector"), ("D", D, "dataset"), ("S", S, "scenario"), ("B", B, "batch")):
    vs[:] = [{"id": f"{prefix}{i:02d}", **v} for i, v in enumerate(vs, 1)]
    (OUT / f"{name}.vectors.json").write_text(json.dumps({"suite": name, "vectors": vs}, indent=1, ensure_ascii=False))
    print(name, len(vs))
