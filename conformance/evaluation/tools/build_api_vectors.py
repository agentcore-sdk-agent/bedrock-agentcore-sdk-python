"""Hand-specified API-call tests. Expected values are written from spec/evaluation/*.md and spec/evaluation/data.json,
NOT recorded from an SDK. Each test lists the decisions (V-xx) it checks.

Fake service semantics shared by every runner (spec section "fakes"):
  GetEvaluator  -> {"level": levels[id]}, or a service error if levels[id] is {"error": code}
  Evaluate      -> "echo": {"evaluationResults": [{"evaluatorId": id, "targets": <traceIds|spanIds|"SESSION">}]}
                   "empty": {} ; errors injected by 0-based Evaluate call index via evaluateErrors
  Polling ops   -> successive items of responses[op]; an item {"error": code} raises a service error
"""
import json, pathlib

OUT = pathlib.Path(__file__).parents[1]
DATA = json.loads((pathlib.Path(__file__).parents[3] / "spec" / "evaluation" / "data.json").read_text())
K = DATA["constants"]
MAX = K["maxTargetIdsPerRequest"]
WAITERS = {w["name"]: w for w in DATA["waiters"]}
timeout_msg = lambda waiter, secs: f"Did not reach {' or '.join(WAITERS[waiter]['success'])} within {secs} seconds"
T = [f"{i:032x}" for i in range(1, 13)]  # 12 trace ids
sp = lambda tid, sid, **attrs: {"traceId": tid, "spanId": sid, "attributes": attrs}
GA = {"gen_ai.operation.name": "execute_tool"}
SPANS3 = [sp(T[0], "s01"), sp(T[0], "s02", **GA), sp(T[1], "s03"), sp(T[1], "s04", **GA), sp(T[2], "s05")]
LG = K["logGroupTemplate"].format(agentId="my-agent")
RD = DATA["collector"]["runDefaults"]
COLL = lambda lg, sid: {"logGroupName": lg, "sessionId": sid, "maxWaitSeconds": RD["maxWaitSeconds"], "pollIntervalSeconds": RD["pollIntervalSeconds"], "windowSeconds": K["runLookBackSeconds"]}
GE = lambda e: {"op": "GetEvaluator", "params": {"evaluatorId": e}}
def EV(e, spans, target=None, refs=None):
    p = {"evaluatorId": e, "evaluationInput": {"sessionSpans": spans}}
    if refs: p["evaluationReferenceInputs"] = refs
    if target: p["evaluationTarget"] = target
    return {"op": "Evaluate", "params": p}
def R(e, target): return {"evaluatorId": e, "targets": target}

C = []
def c(d, why, args, spans, levels, expect, **kw): C.append({"decisions": d, "why": why, "method": "run", "args": args, "collectedSpans": spans, "levels": levels, **kw, "expect": expect})

c(["V-24", "V-38"], "SESSION evaluator; log group derived from agentId", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "sess-1", "agentId": "my-agent"}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "sess-1"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3)], "result": [R("Builtin.Helpfulness", "SESSION")]})
c(["V-24"], "explicit logGroupName, no agentId", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "sess-1", "logGroupName": "/custom/lg"}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL("/custom/lg", "sess-1"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3)], "result": [R("Builtin.Helpfulness", "SESSION")]})
c(["V-24"], "neither agentId nor logGroupName -> InvalidArgument, no calls", {"evaluatorIds": ["x"], "sessionId": "s"}, SPANS3, {}, {"error": "InvalidArgument", "calls": []})
c(["V-25"], "no spans collected -> [] and no API calls at all", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent"}, [], {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [], "result": []})
ORDER = [T[i] for i in (7, 2, 11, 0, 5, 9, 1, 10, 3, 8, 6, 4)]  # first-appearance order, deliberately not sorted
many = [sp(t, f"x{i:02d}") for i, t in enumerate(ORDER)] + [sp(ORDER[0], "dup")]
c(["V-10"], "TRACE: 12 unique traces (first-appearance order, duplicates dropped) -> batches of 10 + 2", {"evaluatorIds": ["Builtin.Correctness"], "sessionId": "s", "agentId": "my-agent"}, many, {"Builtin.Correctness": "TRACE"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Correctness"), EV("Builtin.Correctness", many, {"traceIds": ORDER[:MAX]}), EV("Builtin.Correctness", many, {"traceIds": ORDER[MAX:]})],
   "result": [R("Builtin.Correctness", ORDER[:MAX]), R("Builtin.Correctness", ORDER[MAX:])]})
c(["V-26"], "TRACE with traceId targets only that trace", {"evaluatorIds": ["Builtin.Correctness"], "sessionId": "s", "agentId": "my-agent", "traceId": T[1]}, SPANS3, {"Builtin.Correctness": "TRACE"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Correctness"), EV("Builtin.Correctness", SPANS3, {"traceIds": [T[1]]})], "result": [R("Builtin.Correctness", [T[1]])]})
tools = [sp(T[0], f"t{i:02d}", **GA) for i in range(8)] + [sp(T[1], "oi1", **{"openinference.span.kind": "TOOL"}), sp(T[1], "tl1", **{"traceloop.span.kind": "tool"}),
         sp(T[1], "", **GA), sp(T[2], "t99", **GA), sp(T[2], "notool", **{"gen_ai.operation.name": "chat"}), {"traceId": T[2], "spanId": "noattrs"}]
tool_ids = [f"t{i:02d}" for i in range(8)] + ["oi1", "tl1", "t99"]
c(["V-10", "V-27"], "TOOL_CALL: three tool conventions, empty spanId skipped, 11 ids -> 10 + 1", {"evaluatorIds": ["Builtin.ToolSelection"], "sessionId": "s", "agentId": "my-agent"}, tools, {"Builtin.ToolSelection": "TOOL_CALL"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.ToolSelection"), EV("Builtin.ToolSelection", tools, {"spanIds": tool_ids[:MAX]}), EV("Builtin.ToolSelection", tools, {"spanIds": tool_ids[MAX:]})],
   "result": [R("Builtin.ToolSelection", tool_ids[:MAX]), R("Builtin.ToolSelection", tool_ids[MAX:])]})
c(["V-26"], "TOOL_CALL with traceId keeps only that trace's tool spans", {"evaluatorIds": ["Builtin.ToolSelection"], "sessionId": "s", "agentId": "my-agent", "traceId": T[1]}, SPANS3, {"Builtin.ToolSelection": "TOOL_CALL"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.ToolSelection"), EV("Builtin.ToolSelection", SPANS3, {"spanIds": ["s04"]})], "result": [R("Builtin.ToolSelection", ["s04"])]})
notool = [sp(T[0], "a"), sp(T[0], "b")]
c(["V-27"], "TOOL_CALL with no tool spans -> evaluator skipped", {"evaluatorIds": ["Builtin.ToolSelection"], "sessionId": "s", "agentId": "my-agent"}, notool, {"Builtin.ToolSelection": "TOOL_CALL"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.ToolSelection")], "result": []})
c(["V-12"], "same evaluator twice -> one level lookup (cache), two evaluations", {"evaluatorIds": ["Builtin.Helpfulness", "Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent"}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3), EV("Builtin.Helpfulness", SPANS3)], "result": [R("Builtin.Helpfulness", "SESSION")] * 2})
REF_S = {"context": {"spanContext": {"sessionId": "s"}}, "assertions": [{"text": "uses the weather tool"}], "expectedTrajectory": {"toolNames": ["get_weather"]}}
LASTS = [sp(T[1], "l1"), sp(T[2], "l2"), sp(T[0], "l3"), sp(T[2], "l4")]  # first appearance: T1, T2, T0 -> last is T0
ref_last = {"context": {"spanContext": {"sessionId": "s", "traceId": T[0]}}, "expectedResponse": {"text": "Sunny"}}
c(["V-09", "V-14"], "reference inputs: assertions + trajectory (session) and string response -> last trace in first-appearance order (not the largest id, not the last span's)",
  {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent", "referenceInputs": {"assertions": ["uses the weather tool"], "expectedTrajectory": ["get_weather"], "expectedResponse": "Sunny"}}, LASTS, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", LASTS, refs=[REF_S, ref_last])], "result": [R("Builtin.Helpfulness", "SESSION")]})
c(["V-14"], "string expectedResponse + traceId -> targets traceId", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent", "traceId": T[0], "referenceInputs": {"expectedResponse": "Sunny"}}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3, refs=[{"context": {"spanContext": {"sessionId": "s", "traceId": T[0]}}, "expectedResponse": {"text": "Sunny"}}])], "result": [R("Builtin.Helpfulness", "SESSION")]})
c(["V-14"], "dict expectedResponse -> one entry per trace in dict order", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent", "referenceInputs": {"expectedResponse": {T[1]: "B", T[0]: "A"}}}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3, refs=[{"context": {"spanContext": {"sessionId": "s", "traceId": T[1]}}, "expectedResponse": {"text": "B"}}, {"context": {"spanContext": {"sessionId": "s", "traceId": T[0]}}, "expectedResponse": {"text": "A"}}])], "result": [R("Builtin.Helpfulness", "SESSION")]})
untraced = [{"spanId": "a", "attributes": {}}]
c(["V-14"], "string expectedResponse but no trace ids -> no evaluationReferenceInputs key", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent", "referenceInputs": {"expectedResponse": "Sunny"}}, untraced, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", untraced)], "result": [R("Builtin.Helpfulness", "SESSION")]})
c(["V-11"], "level lookup fails -> error, no silent SESSION fallback", {"evaluatorIds": ["arn:aws:bedrock-agentcore:us-west-2:123456789012:evaluator/custom-1"], "sessionId": "s", "agentId": "my-agent"}, SPANS3,
  {"arn:aws:bedrock-agentcore:us-west-2:123456789012:evaluator/custom-1": {"error": "ThrottlingException"}},
  {"error": "ServiceError:ThrottlingException", "calls": [GE("arn:aws:bedrock-agentcore:us-west-2:123456789012:evaluator/custom-1")]})
c(["V-13"], "unknown level -> InvalidLevel", {"evaluatorIds": ["Weird"], "sessionId": "s", "agentId": "my-agent"}, SPANS3, {"Weird": "AGENT"}, {"error": "InvalidLevel", "calls": [GE("Weird")]})
c(["V-15"], "Evaluate service error propagates from client.run", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent"}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"error": "ServiceError:ThrottlingException", "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3)]}, evaluateErrors={"0": "ThrottlingException"})
c(["V-28"], "response without evaluationResults counts as no results", {"evaluatorIds": ["Builtin.Helpfulness"], "sessionId": "s", "agentId": "my-agent"}, SPANS3, {"Builtin.Helpfulness": "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE("Builtin.Helpfulness"), EV("Builtin.Helpfulness", SPANS3)], "result": []}, evaluateMode="empty")

C.append({"decisions": ["V-23"], "why": "allow-listed pass-through reaches ListDatasetGenerations", "method": "passthrough", "op": "ListDatasetGenerations", "args": {"maxResults": 5},
          "responses": {"ListDatasetGenerations": [{"datasetGenerations": []}]}, "expect": {"calls": [{"op": "ListDatasetGenerations", "params": {"maxResults": 5}}], "result": {"datasetGenerations": []}}})
C.append({"decisions": ["V-29"], "why": "operations outside the allow-list are rejected (InvokeAgentRuntime)", "langs": ["python"], "method": "passthrough", "op": "InvokeAgentRuntime", "args": {"agentRuntimeArn": "arn"}, "responses": {},
          "expect": {"calls": [], "error": "InvalidArgument"}})

C.append({"decisions": ["V-23", "V-31"], "why": "DatasetClient pass-through, called with snake_case keyword arguments in Python", "method": "passthrough", "client": "DatasetClient", "op": "ListDatasets", "args": {"maxResults": 5},
          "pyArgs": {"max_results": 5}, "responses": {"ListDatasets": [{"datasets": []}]}, "expect": {"calls": [{"op": "ListDatasets", "params": {"maxResults": 5}}], "result": {"datasets": []}}})
C.append({"decisions": ["V-23"], "why": "RecommendationClient pass-through", "method": "passthrough", "client": "RecommendationClient", "op": "GetRecommendation", "args": {"recommendationId": "r-1"},
          "responses": {"GetRecommendation": [{"recommendationId": "r-1", "status": "COMPLETED"}]}, "expect": {"calls": [{"op": "GetRecommendation", "params": {"recommendationId": "r-1"}}], "result": {"recommendationId": "r-1", "status": "COMPLETED"}}})
C.append({"decisions": ["V-29"], "why": "each client exposes only its own operations (Evaluate is not a DatasetClient operation)", "langs": ["python"], "method": "passthrough", "client": "DatasetClient", "op": "Evaluate", "args": {"evaluatorId": "x"},
          "responses": {}, "expect": {"calls": [], "error": "InvalidArgument"}})

H, CO = "Builtin.Helpfulness", "Builtin.Correctness"
c(["V-15"], "run stops at the first failed Evaluate: no request for later evaluators", {"evaluatorIds": [H, CO], "sessionId": "s", "agentId": "my-agent"}, SPANS3, {H: "SESSION", CO: "SESSION"},
  {"error": "ServiceError:ThrottlingException", "calls": [GE(H), EV(H, SPANS3)]}, evaluateErrors={"0": "ThrottlingException"})
c(["V-13", "V-15"], "levels are looked up evaluator by evaluator: earlier evaluators are evaluated before an unknown level stops run",
  {"evaluatorIds": [H, "Weird"], "sessionId": "s", "agentId": "my-agent"}, SPANS3, {H: "SESSION", "Weird": "AGENT"},
  {"error": "InvalidLevel", "calls": [GE(H), EV(H, SPANS3), GE("Weird")]})
c(["V-14"], "empty assertions and expectedTrajectory count as unset: no evaluationReferenceInputs", {"evaluatorIds": [H], "sessionId": "s", "agentId": "my-agent",
   "referenceInputs": {"assertions": [], "expectedTrajectory": []}}, SPANS3, {H: "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE(H), EV(H, SPANS3)], "result": [R(H, "SESSION")]})
c(["V-26"], "TRACE with a traceId that no span has still sends exactly one request for that trace", {"evaluatorIds": [CO], "sessionId": "s", "agentId": "my-agent", "traceId": T[9]}, SPANS3, {CO: "TRACE"},
  {"collector": COLL(LG, "s"), "calls": [GE(CO), EV(CO, SPANS3, {"traceIds": [T[9]]})], "result": [R(CO, [T[9]])]})
BIGSPANS = [{"traceId": T[0], "spanId": "b1", "attributes": {}, "startTimeUnixNano": 1765000000123456789, "endTimeUnixNano": 1765000002623456789}]
c(["V-02"], "19-digit timestamps in collected spans reach Evaluate exactly", {"evaluatorIds": [H], "sessionId": "s", "agentId": "my-agent"}, BIGSPANS, {H: "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE(H), EV(H, BIGSPANS)], "result": [R(H, "SESSION")]})
c(["V-24"], "logGroupName wins when agentId is also given", {"evaluatorIds": [H], "sessionId": "s", "agentId": "my-agent", "logGroupName": "/custom/lg"}, SPANS3, {H: "SESSION"},
  {"collector": COLL("/custom/lg", "s"), "calls": [GE(H), EV(H, SPANS3)], "result": [R(H, "SESSION")]})
for client, planes in DATA["passthrough"].items():  # V-23: every allow-listed operation, parameters and response unchanged
    for op in [o for ops in planes.values() for o in ops]:
        C.append({"decisions": ["V-23"], "why": f"{client}.{op} passes parameters and the response through unchanged", "method": "passthrough", "client": client, "op": op,
                  "args": {"someParam": "v", "nested": {"n": 1}}, "pyArgs": {"someParam": "v", "nested": {"n": 1}},
                  "responses": {op: [{"echo": op, "items": [1, 2]}]},
                  "expect": {"calls": [{"op": op, "params": {"someParam": "v", "nested": {"n": 1}}}], "result": {"echo": op, "items": [1, 2]}}})
c(["V-26"], "an empty traceId counts as not given: TRACE targets every trace", {"evaluatorIds": [CO], "sessionId": "s", "agentId": "my-agent", "traceId": ""}, SPANS3, {CO: "TRACE"},
  {"collector": COLL(LG, "s"), "calls": [GE(CO), EV(CO, SPANS3, {"traceIds": T[:3]})], "result": [R(CO, T[:3])]})

c(["V-24"], "an empty logGroupName counts as not given: the log group comes from agentId", {"evaluatorIds": [H], "sessionId": "s", "agentId": "my-agent", "logGroupName": ""}, SPANS3, {H: "SESSION"},
  {"collector": COLL(LG, "s"), "calls": [GE(H), EV(H, SPANS3)], "result": [R(H, "SESSION")]})
c(["V-24"], "an empty agentId and no logGroupName -> InvalidArgument, no calls", {"evaluatorIds": [H], "sessionId": "s", "agentId": ""}, SPANS3, {H: "SESSION"}, {"error": "InvalidArgument", "calls": []})
c(["V-73"], "lookBackTime sets the collection window", {"evaluatorIds": [H], "sessionId": "s", "agentId": "my-agent", "lookBackTime": 3600}, SPANS3, {H: "SESSION"},
  {"collector": {**COLL(LG, "s"), "windowSeconds": 3600}, "calls": [GE(H), EV(H, SPANS3)], "result": [R(H, "SESSION")]})
for bad in (0, -60):
    c(["V-73"], f"lookBackTime {bad} -> InvalidArgument before any call", {"evaluatorIds": [H], "sessionId": "s", "agentId": "my-agent", "lookBackTime": bad}, SPANS3, {H: "SESSION"}, {"error": "InvalidArgument", "calls": []})
for op in ("UpdateEvaluator", "DeleteEvaluator"):
    C.append({"decisions": ["V-12"], "why": f"a successful {op} through the same client forgets the remembered level", "method": "steps", "levels": {CO: "TRACE"},
              "steps": [{"method": "getEvaluatorLevel", "evaluatorId": CO}, {"method": "passthrough", "op": op, "args": {"evaluatorId": CO}}, {"method": "getEvaluatorLevel", "evaluatorId": CO}],
              "responses": {op: [{"evaluatorId": CO}]}, "expect": {"calls": [GE(CO), {"op": op, "params": {"evaluatorId": CO}}, GE(CO)], "result": "TRACE"}})

# ---------------- polling (*_and_wait) ----------------
W = []
def w(d, why, method, args, responses, expect, waitConfig=None, langs=None, client="EvaluationClient"):
    v = {"decisions": d, "why": why, "client": client, "method": method, "args": args, "responses": responses, "waitConfig": waitConfig or {"maxWait": 30, "pollInterval": 10}, "expect": expect}
    if langs: v["langs"] = langs
    W.append(v)
E_ARGS = {"evaluatorName": "tone", "level": "TRACE", "evaluatorConfig": {"llmAsAJudge": {"instructions": "rate tone"}}}
get = lambda n: [{"op": "GetEvaluator", "params": {"evaluatorId": "ev-1"}}] * n
w(["V-16"], "create_evaluator_and_wait: CREATING x2 then ACTIVE", "createEvaluatorAndWait", E_ARGS,
  {"CreateEvaluator": [{"evaluatorId": "ev-1"}], "GetEvaluator": [{"status": "CREATING"}, {"status": "CREATING"}, {"status": "ACTIVE", "level": "TRACE"}]},
  {"calls": [{"op": "CreateEvaluator", "params": E_ARGS}] + get(3), "sleeps": [10, 10], "result": {"status": "ACTIVE", "level": "TRACE"}})
w(["V-16"], "CREATE_FAILED -> Failed with status (GetEvaluator has no reason field)", "createEvaluatorAndWait", E_ARGS,
  {"CreateEvaluator": [{"evaluatorId": "ev-1"}], "GetEvaluator": [{"status": "CREATING"}, {"status": "CREATE_FAILED"}]},
  {"calls": [{"op": "CreateEvaluator", "params": E_ARGS}] + get(2), "sleeps": [10], "error": "Failed", "status": "CREATE_FAILED", "reason": "$absent"})
w(["V-16"], "never ACTIVE -> Timeout after polls at t=0,10,20,30", "createEvaluatorAndWait", E_ARGS,
  {"CreateEvaluator": [{"evaluatorId": "ev-1"}], "GetEvaluator": [{"status": "CREATING"}] * 10},
  {"calls": [{"op": "CreateEvaluator", "params": E_ARGS}] + get(4), "sleeps": [10, 10, 10], "error": "Timeout", "message": timeout_msg("createEvaluatorAndWait", 30)})
B_ARGS = {"batchEvaluationName": "nightly", "evaluators": [{"evaluatorId": "Builtin.Helpfulness"}]}
bget = lambda n: [{"op": "GetBatchEvaluation", "params": {"batchEvaluationId": "be-1"}}] * n
w(["V-16"], "batch: COMPLETED_WITH_ERRORS is a success state", "startBatchEvaluationAndWait", B_ARGS,
  {"StartBatchEvaluation": [{"batchEvaluationId": "be-1"}], "GetBatchEvaluation": [{"status": "IN_PROGRESS"}, {"status": "COMPLETED_WITH_ERRORS", "evaluationResults": [{"value": 1}]}]},
  {"calls": [{"op": "StartBatchEvaluation", "params": B_ARGS}] + bget(2), "sleeps": [10], "result": {"status": "COMPLETED_WITH_ERRORS", "evaluationResults": [{"value": 1}]}})
w(["V-16"], "batch: FAILED -> Failed (reason read from errorDetails)", "startBatchEvaluationAndWait", B_ARGS,
  {"StartBatchEvaluation": [{"batchEvaluationId": "be-1"}], "GetBatchEvaluation": [{"status": "FAILED", "errorDetails": ["quota"]}]},
  {"calls": [{"op": "StartBatchEvaluation", "params": B_ARGS}] + bget(1), "sleeps": [], "error": "Failed", "status": "FAILED", "reason": ["quota"]})
w(["V-16"], "batch timeout message is deterministic for multi-status targets", "startBatchEvaluationAndWait", B_ARGS,
  {"StartBatchEvaluation": [{"batchEvaluationId": "be-1"}], "GetBatchEvaluation": [{"status": "IN_PROGRESS"}] * 10},
  {"calls": [{"op": "StartBatchEvaluation", "params": B_ARGS}] + bget(4), "sleeps": [10, 10, 10], "error": "Timeout", "message": timeout_msg("startBatchEvaluationAndWait", 30)})
w(["V-17"], "response missing status keeps polling", "createEvaluatorAndWait", E_ARGS,
  {"CreateEvaluator": [{"evaluatorId": "ev-1"}], "GetEvaluator": [{}, {"status": "ACTIVE"}]},
  {"calls": [{"op": "CreateEvaluator", "params": E_ARGS}] + get(2), "sleeps": [10], "result": {"status": "ACTIVE"}})
w(["V-18"], "delete_evaluator_and_wait: done on ResourceNotFoundException", "deleteEvaluatorAndWait", {"evaluatorId": "ev-1"},
  {"DeleteEvaluator": [{"evaluatorId": "ev-1", "status": "DELETING"}], "GetEvaluator": [{"status": "DELETING"}, {"error": "ResourceNotFoundException"}]},
  {"calls": [{"op": "DeleteEvaluator", "params": {"evaluatorId": "ev-1"}}] + get(2), "sleeps": [10], "result": None})
w(["V-18"], "delete wait: other service errors propagate", "deleteEvaluatorAndWait", {"evaluatorId": "ev-1"},
  {"DeleteEvaluator": [{"evaluatorId": "ev-1"}], "GetEvaluator": [{"error": "AccessDeniedException"}]},
  {"calls": [{"op": "DeleteEvaluator", "params": {"evaluatorId": "ev-1"}}] + get(1), "sleeps": [], "error": "ServiceError:AccessDeniedException"})
oget = lambda n: [{"op": "GetOnlineEvaluationConfig", "params": {"onlineEvaluationConfigId": "oc-1"}}] * n
O_ARGS = {"onlineEvaluationConfigName": "prod", "samplingConfig": {"samplingPercentage": 10}}
w(["V-16"], "online config: failure reason read from failureReason", "createOnlineEvaluationConfigAndWait", O_ARGS,
  {"CreateOnlineEvaluationConfig": [{"onlineEvaluationConfigId": "oc-1"}], "GetOnlineEvaluationConfig": [{"status": "CREATE_FAILED", "failureReason": "no log group"}]},
  {"calls": [{"op": "CreateOnlineEvaluationConfig", "params": O_ARGS}] + oget(1), "sleeps": [], "error": "Failed", "status": "CREATE_FAILED", "reason": "no log group"})
w(["V-22"], "WaitConfig maxWait < 1 -> InvalidConfig before any call", "createEvaluatorAndWait", E_ARGS, {}, {"calls": [], "error": "InvalidConfig"}, waitConfig={"maxWait": 0, "pollInterval": 10})
w(["V-31"], "Python ergonomics: snake_case kwargs are converted to camelCase", "create_evaluator_and_wait", {"evaluator_name": "tone", "level": "TRACE"},
  {"CreateEvaluator": [{"evaluatorId": "ev-1"}], "GetEvaluator": [{"status": "ACTIVE"}]},
  {"calls": [{"op": "CreateEvaluator", "params": {"evaluatorName": "tone", "level": "TRACE"}}] + get(1), "sleeps": [], "result": {"status": "ACTIVE"}}, langs=["python"])
w(["V-31"], "Python ergonomics: malformed snake_case -> InvalidArgument", "create_evaluator_and_wait", {"evaluator__name": "tone"}, {}, {"calls": [], "error": "InvalidArgument"}, langs=["python"])

D_ARGS = {"datasetName": "golden", "source": {"inlineExamples": {"examples": [{"input": "hi"}]}}}
dget = lambda n, **extra: [{"op": "GetDataset", "params": {"datasetId": "ds-1", **extra}}] * n
w(["V-16"], "DatasetClient create_dataset_and_wait: CREATING then ACTIVE", "createDatasetAndWait", D_ARGS,
  {"CreateDataset": [{"datasetId": "ds-1"}], "GetDataset": [{"status": "CREATING"}, {"status": "ACTIVE"}]},
  {"calls": [{"op": "CreateDataset", "params": D_ARGS}] + dget(2), "sleeps": [10], "result": {"status": "ACTIVE"}}, client="DatasetClient")
w(["V-16"], "DatasetClient add_examples_and_wait: UPDATE_FAILED -> Failed", "addExamplesAndWait", {"datasetId": "ds-1", "examples": []},
  {"AddDatasetExamples": [{"datasetId": "ds-1"}], "GetDataset": [{"status": "UPDATE_FAILED", "failureReason": "bad row"}]},
  {"calls": [{"op": "AddDatasetExamples", "params": {"datasetId": "ds-1", "examples": []}}] + dget(1), "sleeps": [], "error": "Failed", "status": "UPDATE_FAILED", "reason": "bad row"}, client="DatasetClient")
w(["V-44"], "create_dataset_version_and_wait returns GetDataset for the new version", "createDatasetVersionAndWait", {"datasetId": "ds-1"},
  {"CreateDatasetVersion": [{"datasetId": "ds-1", "datasetVersion": "2"}], "GetDataset": [{"status": "UPDATING"}, {"status": "ACTIVE"}, {"status": "ACTIVE", "datasetVersion": "2"}]},
  {"calls": [{"op": "CreateDatasetVersion", "params": {"datasetId": "ds-1"}}] + dget(2) + dget(1, datasetVersion="2"), "sleeps": [10], "result": {"status": "ACTIVE", "datasetVersion": "2"}}, client="DatasetClient")
w(["V-18", "V-44"], "delete_dataset_and_wait: waits for ResourceNotFoundException; DELETE_FAILED -> Failed", "deleteDatasetAndWait", {"datasetId": "ds-1"},
  {"DeleteDataset": [{"datasetId": "ds-1"}], "GetDataset": [{"status": "DELETING"}, {"status": "DELETE_FAILED", "failureReason": "in use"}]},
  {"calls": [{"op": "DeleteDataset", "params": {"datasetId": "ds-1"}}] + dget(2), "sleeps": [10], "error": "Failed", "status": "DELETE_FAILED", "reason": "in use"}, client="DatasetClient")
w(["V-44"], "delete_dataset_and_wait with datasetVersion: the dataset stays; wait for ACTIVE and return it", "deleteDatasetAndWait", {"datasetId": "ds-1", "datasetVersion": "2"},
  {"DeleteDataset": [{"datasetId": "ds-1"}], "GetDataset": [{"status": "UPDATING"}, {"status": "ACTIVE"}]},
  {"calls": [{"op": "DeleteDataset", "params": {"datasetId": "ds-1", "datasetVersion": "2"}}] + dget(2), "sleeps": [10], "result": {"status": "ACTIVE"}}, client="DatasetClient")
w(["V-18"], "delete wait timeout message", "deleteDatasetAndWait", {"datasetId": "ds-1"},
  {"DeleteDataset": [{"datasetId": "ds-1"}], "GetDataset": [{"status": "DELETING"}]},
  {"calls": [{"op": "DeleteDataset", "params": {"datasetId": "ds-1"}}] + dget(4), "sleeps": [10, 10, 10], "error": "Timeout",
   "message": DATA["waiterMessages"]["deleteTimeout"].format(maxWait=30)}, client="DatasetClient")
R_ARGS = {"name": "prompt-rec", "type": "SYSTEM_PROMPT_RECOMMENDATION"}
rget = lambda n: [{"op": "GetRecommendation", "params": {"recommendationId": "r-1"}}] * n
w(["V-16"], "start_recommendation_and_wait: IN_PROGRESS then COMPLETED", "startRecommendationAndWait", R_ARGS,
  {"StartRecommendation": [{"recommendationId": "r-1"}], "GetRecommendation": [{"status": "IN_PROGRESS"}, {"status": "COMPLETED", "recommendationResult": {"text": "Be concise"}}]},
  {"calls": [{"op": "StartRecommendation", "params": R_ARGS}] + rget(2), "sleeps": [10], "result": {"status": "COMPLETED", "recommendationResult": {"text": "Be concise"}}}, client="RecommendationClient")
w(["V-16"], "start_recommendation_and_wait: FAILED -> Failed with recommendationResult as the reason", "startRecommendationAndWait", R_ARGS,
  {"StartRecommendation": [{"recommendationId": "r-1"}], "GetRecommendation": [{"status": "FAILED", "recommendationResult": {"error": "no traces"}}]},
  {"calls": [{"op": "StartRecommendation", "params": R_ARGS}] + rget(1), "sleeps": [], "error": "Failed", "status": "FAILED", "reason": {"error": "no traces"}}, client="RecommendationClient")

w(["V-16"], "online config: ERROR is a failure status", "createOnlineEvaluationConfigAndWait", O_ARGS,
  {"CreateOnlineEvaluationConfig": [{"onlineEvaluationConfigId": "oc-1"}], "GetOnlineEvaluationConfig": [{"status": "CREATING"}, {"status": "ERROR", "failureReason": "role revoked"}]},
  {"calls": [{"op": "CreateOnlineEvaluationConfig", "params": O_ARGS}] + oget(2), "sleeps": [10], "error": "Failed", "status": "ERROR", "reason": "role revoked"})
w(["V-16"], "batch: DELETING while waiting for completion -> Failed", "startBatchEvaluationAndWait", B_ARGS,
  {"StartBatchEvaluation": [{"batchEvaluationId": "be-1"}], "GetBatchEvaluation": [{"status": "IN_PROGRESS"}, {"status": "DELETING"}]},
  {"calls": [{"op": "StartBatchEvaluation", "params": B_ARGS}] + bget(2), "sleeps": [10], "error": "Failed", "status": "DELETING"})
w(["V-16"], "recommendation: DELETING while waiting for completion -> Failed", "startRecommendationAndWait", R_ARGS,
  {"StartRecommendation": [{"recommendationId": "r-1"}], "GetRecommendation": [{"status": "DELETING"}]},
  {"calls": [{"op": "StartRecommendation", "params": R_ARGS}] + rget(1), "sleeps": [], "error": "Failed", "status": "DELETING"}, client="RecommendationClient")

# ---------------- code-based evaluator Lambda contract ----------------
E = []
def e(d, why, event, returns, expect, langs=None, **kw):
    kw.pop("strictNulls", None)
    if "response" in expect and "V-20" not in d:
        d = d + ["V-20"]  # every response is compared strictly: unset fields must be absent, not null
    E.append({"decisions": d, "why": why, **({"langs": langs} if langs else {}), "event": event, "returns": returns, **kw, "expect": expect})
SS = [{"traceId": T[0], "spanId": "s1"}]
def camel(k): return k.split("_")[0] + "".join(w.title() for w in k.split("_")[1:])
def BASE_IN(**kw):  # neutral form of the parsed event: camelCase fields, unset fields omitted
    base = {"evaluation_level": "SESSION", "session_spans": SS, "target_trace_id": None, "target_span_id": None, "schema_version": DATA["codeEvaluator"]["defaultSchemaVersion"],
            "evaluator_id": None, "evaluator_name": None, "reference_inputs": [], **kw}
    base["reference_inputs"] = [{camel(k) if k in ("expected_response", "expected_trajectory") else k: v for k, v in r.items()} for r in base["reference_inputs"]]
    return {camel(k): v for k, v in base.items() if v is not None}
e(["V-19"], "minimal SESSION event -> defaults", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}}, {"output": {"value": 1.0, "label": "Pass"}},
  {"input": BASE_IN(), "response": {"value": 1.0, "label": "Pass"}})
e(["V-19"], "TRACE event: first traceId becomes target_trace_id", {"evaluationLevel": "TRACE", "evaluationInput": {"sessionSpans": SS}, "evaluationTarget": {"traceIds": [T[0], T[1]]}, "evaluatorId": "ev-1", "evaluatorName": "tone"},
  {"output": {"value": 0.5, "label": "Partial", "explanation": "meh"}},
  {"input": BASE_IN(evaluation_level="TRACE", target_trace_id=T[0], evaluator_id="ev-1", evaluator_name="tone"), "response": {"value": 0.5, "label": "Partial", "explanation": "meh"}})
e(["V-19"], "TOOL_CALL event: first spanId becomes target_span_id", {"evaluationLevel": "TOOL_CALL", "evaluationInput": {"sessionSpans": SS}, "evaluationTarget": {"spanIds": ["s1", "s2"]}},
  {"output": {"label": "Fail"}}, {"input": BASE_IN(evaluation_level="TOOL_CALL", target_span_id="s1"), "response": {"label": "Fail"}})
e(["V-19"], "reference inputs: camelCase keys parsed, assertions kept, unknown keys preserved", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}, "schemaVersion": "2.0",
   "evaluationReferenceInputs": [{"context": {"spanContext": {"sessionId": "s"}}, "expectedResponse": {"text": "Sunny"}, "assertions": [{"text": "polite"}], "expectedTrajectory": {"toolNames": ["get_weather"]}, "customKey": 7}]},
  {"output": {"label": "Pass"}},
  {"input": BASE_IN(schema_version="2.0", reference_inputs=[{"context": {"spanContext": {"sessionId": "s"}}, "expected_response": {"text": "Sunny"}, "assertions": [{"text": "polite"}], "expected_trajectory": {"toolNames": ["get_weather"]}, "customKey": 7}]),
   "response": {"label": "Pass"}})
e(["V-19"], "null evaluationTarget -> no targets", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}, "evaluationTarget": None, "evaluationReferenceInputs": None}, {"output": {"label": "Pass"}},
  {"input": BASE_IN(), "response": {"label": "Pass"}})
e(["V-19"], "missing evaluationLevel -> InvalidEvent", {"evaluationInput": {"sessionSpans": SS}}, {"output": {"label": "Pass"}}, {"error": "InvalidEvent"})
e(["V-19"], "missing evaluationInput -> InvalidEvent", {"evaluationLevel": "SESSION"}, {"output": {"label": "Pass"}}, {"error": "InvalidEvent"})
e(["V-21"], "no label and no errorCode -> InvalidOutput", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}}, {"output": {"value": 1.0}}, {"error": "InvalidOutput"})
e(["V-21"], "error response: errorCode without label", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}}, {"output": {"errorCode": "VALIDATION_FAILED", "errorMessage": "no spans"}},
  {"input": BASE_IN(), "response": {"errorCode": "VALIDATION_FAILED", "errorMessage": "no spans"}})
e(["V-21"], "evaluator returns a plain dict instead of an output object -> InvalidOutput", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}}, {"raw": {"label": "Pass"}}, {"error": "InvalidOutput"}, langs=["python"])
e(["V-20"], "response omits unset fields: no null errorCode/errorMessage on success", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS}}, {"output": {"value": 1.0, "label": "Pass"}},
  {"input": BASE_IN(), "response": {"value": 1.0, "label": "Pass"}}, strictNulls=True)

e(["V-19"], "snake_case reference keys are aliases: renamed to camelCase, not kept twice", {"evaluationLevel": "SESSION", "evaluationInput": {"sessionSpans": SS},
   "evaluationReferenceInputs": [{"context": {"spanContext": {"sessionId": "s"}}, "expected_response": {"text": "Sunny"}}]}, {"output": {"label": "Pass"}},
  {"input": BASE_IN(reference_inputs=[{"context": {"spanContext": {"sessionId": "s"}}, "expected_response": {"text": "Sunny"}, "assertions": []}]), "response": {"label": "Pass"}})

# ---------------- on-demand dataset runner ----------------
RR = []
def r(d, why, dataset, levels, spans_by_scenario, expect, **kw):
    kw.setdefault("evaluationDelaySeconds", 0)
    kw.setdefault("maxConcurrentScenarios", 5)
    dataset = {"scenarios": [{"type": "predefined", **x} if "type" not in x else x for x in dataset]}  # neutral form, as in the batch suite
    RR.append({"decisions": d, "why": why, "dataset": dataset, "evaluatorIds": kw.pop("evaluatorIds"), "levels": levels, "spansByScenario": spans_by_scenario, **kw, "expect": expect})
s1 = [sp(T[0], "a1"), sp(T[0], "a2", **GA), sp(T[1], "a3")]
s2 = [sp(T[5], "b1")]
DS = [{"scenarioId": "weather", "turns": [{"input": "hi", "expectedResponse": "hello"}, {"input": "weather?", "expectedResponse": "sunny"}], "assertions": ["polite"], "expectedTrajectory": ["get_weather"]},
      {"scenarioId": "greet", "turns": [{"input": "hey"}]}]
REFS1 = [{"context": {"spanContext": {"sessionId": "{session:weather}"}}, "expectedTrajectory": {"toolNames": ["get_weather"]}, "assertions": [{"text": "polite"}]},
         {"context": {"spanContext": {"sessionId": "{session:weather}", "traceId": T[0]}}, "expectedResponse": {"text": "hello"}},
         {"context": {"spanContext": {"sessionId": "{session:weather}", "traceId": T[1]}}, "expectedResponse": {"text": "sunny"}}]
r(["V-09", "V-14"], "two scenarios, SESSION + TRACE; turn i expectedResponse -> trace i", DS, {"Builtin.Helpfulness": "SESSION", "Builtin.Correctness": "TRACE"}, {"weather": s1, "greet": s2},
  {"invocations": {"weather": ["hi", "weather?"], "greet": ["hey"]}, "sleeps": [],
   "evaluateCalls": [EV("Builtin.Helpfulness", s1, refs=REFS1), EV("Builtin.Correctness", s1, {"traceIds": [T[0], T[1]]}, REFS1), EV("Builtin.Helpfulness", s2), EV("Builtin.Correctness", s2, {"traceIds": [T[5]]})],
   "result": [{"scenario_id": "weather", "session_id": "{session:weather}", "status": "COMPLETED", "error": None, "evaluator_results": [
                 {"evaluator_id": "Builtin.Helpfulness", "results": [R("Builtin.Helpfulness", "SESSION")]}, {"evaluator_id": "Builtin.Correctness", "results": [R("Builtin.Correctness", [T[0], T[1]])]}]},
              {"scenario_id": "greet", "session_id": "{session:greet}", "status": "COMPLETED", "error": None, "evaluator_results": [
                 {"evaluator_id": "Builtin.Helpfulness", "results": [R("Builtin.Helpfulness", "SESSION")]}, {"evaluator_id": "Builtin.Correctness", "results": [R("Builtin.Correctness", [T[5]])]}]}]},
  evaluatorIds=["Builtin.Helpfulness", "Builtin.Correctness"])
r(["V-30"], "invoker raises on a turn -> that scenario FAILED with the error text; others still evaluated", [{"scenarioId": "bad", "turns": [{"input": "ok"}, {"input": "FAIL"}, {"input": "never"}]}, {"scenarioId": "greet", "turns": [{"input": "hey"}]}],
  {"Builtin.Helpfulness": "SESSION"}, {"bad": s1, "greet": s2},
  {"invocations": {"bad": ["ok", "FAIL"], "greet": ["hey"]}, "evaluateCalls": [EV("Builtin.Helpfulness", s2)],
   "result": [{"scenario_id": "bad", "session_id": "{session:bad}", "status": "FAILED", "error": "agent failed on FAIL", "evaluator_results": []},
              {"scenario_id": "greet", "session_id": "{session:greet}", "status": "COMPLETED", "error": None, "evaluator_results": [{"evaluator_id": "Builtin.Helpfulness", "results": [R("Builtin.Helpfulness", "SESSION")]}]}]},
  evaluatorIds=["Builtin.Helpfulness"])
r(["V-15"], "Evaluate error is recorded as an SDKError result, not raised", [{"scenarioId": "greet", "turns": [{"input": "hey"}]}], {"Builtin.Helpfulness": "SESSION", "Builtin.Correctness": "SESSION"}, {"greet": s2},
  {"invocations": {"greet": ["hey"]}, "evaluateCalls": [EV("Builtin.Helpfulness", s2), EV("Builtin.Correctness", s2)],
   "result": [{"scenario_id": "greet", "session_id": "{session:greet}", "status": "COMPLETED", "error": None, "evaluator_results": [
       {"evaluator_id": "Builtin.Helpfulness", "results": [{"errorCode": K["runnerSdkErrorCode"], "errorMessage": "$any"}]}, {"evaluator_id": "Builtin.Correctness", "results": [R("Builtin.Correctness", "SESSION")]}]}]},
  evaluatorIds=["Builtin.Helpfulness", "Builtin.Correctness"], evaluateErrors={"Builtin.Helpfulness": "ThrottlingException"})
r(["V-11"], "level lookup failure -> scenario FAILED", [{"scenarioId": "greet", "turns": [{"input": "hey"}]}], {"custom-1": {"error": "ResourceNotFoundException"}}, {"greet": s2},
  {"invocations": {"greet": ["hey"]}, "evaluateCalls": [], "calls": [GE("custom-1")],
   "result": [{"scenario_id": "greet", "session_id": "{session:greet}", "status": "FAILED", "error": "$any", "evaluator_results": []}]},
  evaluatorIds=["custom-1"])
r(["V-27"], "TOOL_CALL evaluator with no tool spans is absent from results", [{"scenarioId": "greet", "turns": [{"input": "hey"}]}], {"Builtin.ToolSelection": "TOOL_CALL"}, {"greet": s2},
  {"invocations": {"greet": ["hey"]}, "evaluateCalls": [],
   "result": [{"scenario_id": "greet", "session_id": "{session:greet}", "status": "COMPLETED", "error": None, "evaluator_results": []}]},
  evaluatorIds=["Builtin.ToolSelection"])

r(["V-63"], "the evaluation delay is waited once, after invocation and before span collection", [{"scenarioId": "a", "turns": [{"input": "x"}]}, {"scenarioId": "b", "turns": [{"input": "y"}]}],
  {"Builtin.Helpfulness": "SESSION"}, {"a": s2, "b": s2},
  {"sleeps": [30], "result": [{"scenario_id": x, "session_id": f"{{session:{x}}}", "status": "COMPLETED", "error": None, "evaluator_results": [{"evaluator_id": "Builtin.Helpfulness", "results": [R("Builtin.Helpfulness", "SESSION")]}]} for x in "ab"]},
  evaluatorIds=["Builtin.Helpfulness"], evaluationDelaySeconds=30)
r(["V-63"], "no delay when every scenario failed", [{"scenarioId": "bad", "turns": [{"input": "FAIL"}]}], {"Builtin.Helpfulness": "SESSION"}, {"bad": s2},
  {"sleeps": [], "result": [{"scenario_id": "bad", "session_id": "{session:bad}", "status": "FAILED", "error": "agent failed on FAIL", "evaluator_results": []}]},
  evaluatorIds=["Builtin.Helpfulness"], evaluationDelaySeconds=30)

many_r = [sp(t, f"m{i:02d}") for i, t in enumerate(T)]
r(["V-15"], "Evaluate errors are recorded per request: the failed batch becomes an SDKError result, the next batch still runs", [{"scenarioId": "big", "turns": [{"input": "go"}]}],
  {"Builtin.Correctness": "TRACE"}, {"big": many_r},
  {"invocations": {"big": ["go"]}, "evaluateCalls": [EV("Builtin.Correctness", many_r, {"traceIds": T[:MAX]}), EV("Builtin.Correctness", many_r, {"traceIds": T[MAX:]})],
   "result": [{"scenario_id": "big", "session_id": "{session:big}", "status": "COMPLETED", "error": None, "evaluator_results": [
       {"evaluator_id": "Builtin.Correctness", "results": [{"errorCode": K["runnerSdkErrorCode"], "errorMessage": "$any"}, R("Builtin.Correctness", T[MAX:])]}]}]},
  evaluatorIds=["Builtin.Correctness"], evaluateErrors={"0": "ThrottlingException"})
r(["V-25"], "a scenario whose collector returns no spans is COMPLETED with no evaluator results and no Evaluate call", [{"scenarioId": "quiet", "turns": [{"input": "hi"}]}],
  {"Builtin.Helpfulness": "SESSION"}, {"quiet": []},
  {"invocations": {"quiet": ["hi"]}, "evaluateCalls": [], "calls": [],
   "result": [{"scenario_id": "quiet", "session_id": "{session:quiet}", "status": "COMPLETED", "error": None, "evaluator_results": []}]},
  evaluatorIds=["Builtin.Helpfulness"])
r(["V-68"], "an SDK without simulation rejects a dataset with a simulated scenario before any agent or service call",
  [{"scenarioId": "plain", "turns": [{"input": "hey"}]}, {"type": "simulated", "scenarioId": "sim", "scenarioDescription": "", "maxTurns": 1, "input": "q",
   "actorProfile": {"traits": {}, "context": "c", "goal": "g"}}], {"Builtin.Helpfulness": "SESSION"}, {},
  {"invocations": {}, "evaluateCalls": [], "error": "Unsupported"}, evaluatorIds=["Builtin.Helpfulness"], langs=["ts", "rust"])

r(["V-13"], "an unknown level marks the scenario FAILED", [{"scenarioId": "greet", "turns": [{"input": "hey"}]}], {"Weird": "AGENT"}, {"greet": s2},
  {"evaluateCalls": [], "result": [{"scenario_id": "greet", "session_id": "{session:greet}", "status": "FAILED", "error": "$any", "evaluator_results": []}]},
  evaluatorIds=["Weird"])
three = [sp(T[3], "c1"), sp(T[4], "c2")]
r(["V-14"], "turn i's expectedResponse -> trace i; a turn without one adds nothing; turns beyond the traces add nothing",
  [{"scenarioId": "multi", "turns": [{"input": "a", "expectedResponse": "A"}, {"input": "b"}, {"input": "c", "expectedResponse": "C"}]}], {H: "SESSION"}, {"multi": three},
  {"evaluateCalls": [EV(H, three, refs=[{"context": {"spanContext": {"sessionId": "{session:multi}", "traceId": T[3]}}, "expectedResponse": {"text": "A"}}])]},
  evaluatorIds=[H])
r(["V-12"], "with one scenario at a time, each evaluator is looked up once for the whole run", [{"scenarioId": "a", "turns": [{"input": "x"}]}, {"scenarioId": "b", "turns": [{"input": "y"}]}],
  {H: "SESSION"}, {"a": [sp(T[6], "a1")], "b": [sp(T[7], "b1")]},
  {"calls": [GE(H), EV(H, [sp(T[6], "a1")]), EV(H, [sp(T[7], "b1")])]}, evaluatorIds=[H], maxConcurrentScenarios=1)
r(["V-69"], "maxConcurrentScenarios below 1 -> InvalidConfig before any call", [{"scenarioId": "a", "turns": [{"input": "x"}]}], {H: "SESSION"}, {"a": s2},
  {"invocations": {}, "calls": [], "error": "InvalidConfig"}, evaluatorIds=[H], maxConcurrentScenarios=0)
r(["V-70"], "an evaluator listed twice gives one evaluatorResults entry holding both sets of results", [{"scenarioId": "greet", "turns": [{"input": "hey"}]}], {H: "SESSION"}, {"greet": s2},
  {"result": [{"scenario_id": "greet", "session_id": "{session:greet}", "status": "COMPLETED", "error": None, "evaluator_results": [{"evaluator_id": H, "results": [R(H, "SESSION"), R(H, "SESSION")]}]}]},
  evaluatorIds=[H, H])

r(["V-69"], "a negative evaluationDelaySeconds -> InvalidConfig before any call", [{"scenarioId": "a", "turns": [{"input": "x"}]}], {H: "SESSION"}, {"a": s2},
  {"invocations": {}, "calls": [], "error": "InvalidConfig"}, evaluatorIds=[H], evaluationDelaySeconds=-1)

def neutral_scenario_result(x):  # camelCase fields; error omitted when unset
    out = {"scenarioId": x["scenario_id"], "sessionId": x["session_id"], "status": x["status"], "error": x["error"],
           "evaluatorResults": [{"evaluatorId": e["evaluator_id"], "results": e["results"]} for e in x["evaluator_results"]]}
    return {k: v for k, v in out.items() if v is not None}
for v in RR:
    if "result" in v["expect"]:
        v["expect"]["result"] = [neutral_scenario_result(x) for x in v["expect"]["result"]]

for prefix, vs, name in (("C", C, "client"), ("W", W, "wait"), ("E", E, "code_evaluator"), ("R", RR, "runner")):
    vs[:] = [{"id": f"{prefix}{i:02d}", **v} for i, v in enumerate(vs, 1)]
    (OUT / f"{name}.vectors.json").write_text(json.dumps({"suite": name, "vectors": vs}, indent=1))
    print(name, len(vs))
