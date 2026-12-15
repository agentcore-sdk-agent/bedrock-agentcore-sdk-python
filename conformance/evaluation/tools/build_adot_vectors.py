"""Build ADOT characterisation vectors. Inputs are hand-written Strands-shaped spans; expected outputs are
recorded from the CURRENT Python SDK (the reference), then reviewed. Re-run only when the spec changes."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from otel_fixture import neutral_to_readable
from bedrock_agentcore.evaluation.span_to_adot_serializer import convert_strands_to_adot

T = "5b8efff798038103d269b633813fc60c"
RES = {"attributes": {"service.name": "weather-agent", "cloud.region": "us-west-2"}}
SCOPE = {"name": "strands.telemetry.tracer", "version": "1.12.0"}
t0 = 1765000000123456789  # ns since epoch: > 2^53, so JS Number would lose precision


def span(sid, name, *, parent="eee19b7ec3c1b174", attrs=None, events=(), kind="INTERNAL", status="UNSET", start=t0, dur=2_500_000_000, **kw):
    s = {"name": name, "context": {"traceId": T, "spanId": sid, "traceFlags": 1}, "parent": {"spanId": parent} if parent else None,
         "kind": kind, "status": {"code": status}, "startTimeUnixNano": start, "endTimeUnixNano": None if start is None else start + dur,
         "attributes": attrs or {}, "events": list(events), "resource": RES, "scope": SCOPE}
    s.update(kw)
    return s


def ev(name, **attrs):
    return {"name": name, "attributes": attrs}


LLM = {"gen_ai.operation.name": "chat", "gen_ai.system": "strands-agents", "gen_ai.request.model": "us.anthropic.claude-sonnet-4-5",
       "gen_ai.usage.input_tokens": 1520, "gen_ai.usage.output_tokens": 230}
TOOL = {"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "get_weather", "gen_ai.tool.call.id": "tooluse_abc"}
U = lambda c: ev("gen_ai.user.message", content=c)
A = lambda c: ev("gen_ai.assistant.message", content=c)
C = lambda m, fr="end_turn", **kw: ev("gen_ai.choice", message=m, finish_reason=fr, **kw)

cases = [
    (["V-01", "V-02", "V-05", "V-08"], "single turn: user + choice", [span("a1b2c3d4e5f60718", "chat", attrs=LLM, events=[U('[{"text": "Weather in Seattle?"}]'), C('[{"text": "Sunny, 18C."}]')])]),
    (["V-05"], "multi-turn history keeps arrival order", [span("a1b2c3d4e5f60719", "chat", attrs=LLM, events=[U("hi"), A("hello!"), U("weather?"), C("sunny")])]),
    (["V-06"], "choice carrying tool.result is duplicated into output", [span("a1b2c3d4e5f6071a", "chat", attrs=LLM, events=[U("weather?"), C("calling tool", fr="tool_use", **{"tool.result": '{"temp": 18}'})])]),
    (["V-06"], "tool message on an LLM span becomes a tool result", [span("a1b2c3d4e5f6071b", "chat", attrs=LLM, events=[U("q"), ev("gen_ai.tool.message", content='{"temp": 18}', id="tooluse_abc"), C("It is 18C")])]),
    (["V-06"], "several choices; tool result attached to the first only", [span("a1b2c3d4e5f6071c", "chat", attrs=LLM, events=[U("q"), C("one", **{"tool.result": "R1"}), C("two", fr=""), ev("gen_ai.tool.message", content="R2")])]),
    (["V-07", "V-08"], "execute_tool span -> tool log", [span("b1b2c3d4e5f60718", "execute_tool get_weather", attrs=TOOL, events=[ev("gen_ai.tool.message", content='{"city": "Seattle"}', id="tooluse_abc", role="tool"), ev("gen_ai.choice", message='[{"text": "18C"}]', id="tooluse_abc")])]),
    (["V-07"], "execute_tool: id taken from choice when tool message has none", [span("b1b2c3d4e5f60719", "execute_tool x", attrs=TOOL, events=[ev("gen_ai.tool.message", content="{}"), ev("gen_ai.choice", message="ok", id="tooluse_from_choice")])]),
    (["V-07"], "execute_tool: tool message without content defaults input to '{}'", [span("b1b2c3d4e5f6071a", "execute_tool x", attrs=TOOL, events=[ev("gen_ai.tool.message", id="t1"), ev("gen_ai.choice", message="ok")])]),
    (["V-07"], "execute_tool without output -> no tool log", [span("b1b2c3d4e5f6071b", "execute_tool x", attrs=TOOL, events=[ev("gen_ai.tool.message", content="{}", id="t1")])]),
    (["V-05"], "span without events -> span document only", [span("c1b2c3d4e5f60718", "invoke_agent weather-agent", attrs={"gen_ai.operation.name": "invoke_agent", "session.id": "sess-1"})]),
    (["V-03"], "root span: parentSpanId is null", [span("c1b2c3d4e5f60719", "root", parent=None)]),
    (["V-05"], "no user input -> no conversation log", [span("c1b2c3d4e5f6071a", "chat", attrs=LLM, events=[U(""), A("prior"), C("answer")])]),
    (["V-05"], "choice without message -> no conversation log", [span("c1b2c3d4e5f6071b", "chat", attrs=LLM, events=[U("q"), ev("gen_ai.choice", finish_reason="end_turn")])]),
    (["V-32"], "unicode and emoji pass through unchanged", [span("d1b2c3d4e5f60718", "chat", attrs={**LLM, "user.locale": "ja-JP"}, events=[U("東京の天気は？ ☀️"), C("晴れ、18°C — “nice” 👍")])]),
    (["V-32"], "attribute value types: int, float, bool, list", [span("d1b2c3d4e5f60719", "chat", attrs={"i": 42, "f": 0.25, "tiny": 1e-07, "big": 1e21, "b": True, "l": ["a", "b"], "nl": [1, 2, 3]})]),
    (["V-01"], "status ERROR, kind CLIENT, flags 0", [span("d1b2c3d4e5f6071a", "http", kind="CLIENT", status="ERROR", context={"traceId": T, "spanId": "d1b2c3d4e5f6071a", "traceFlags": 0})]),
    (["V-33"], "no scope, no resource -> empty strings and empty attributes", [span("d1b2c3d4e5f6071b", "bare", scope=None, resource=None)]),
    (["V-03"], "ids: uppercase input and short ids are lower-cased and zero-padded", [span("AB", "pad", context={"traceId": "ABCDEF", "spanId": "AB", "traceFlags": 1}, parent="1")]),
    (["V-04"], "span without context is skipped", [span("e1b2c3d4e5f60718", "lost", context=None)]),
    (["V-04"], "span without timestamps is skipped", [span("e1b2c3d4e5f60719", "untimed", start=None)]),
    (["V-32"], "large payload (64 KiB) is not truncated", [span("e1b2c3d4e5f6071a", "chat", attrs=LLM, events=[U("x" * 65536), C("y" * 65536)])]),
    (["V-02", "V-32"], "full agent trace: agent -> cycle -> chat -> tool -> chat, order preserved", [
        span("f000000000000001", "invoke_agent weather-agent", parent=None, attrs={"gen_ai.operation.name": "invoke_agent"}, events=[U("weather?"), C("Sunny, 18C")]),
        span("f000000000000002", "execute_event_loop_cycle", parent="f000000000000001"),
        span("f000000000000003", "chat", parent="f000000000000002", attrs=LLM, events=[U("weather?"), C("", fr="tool_use")]),
        span("f000000000000004", "execute_tool get_weather", parent="f000000000000002", attrs=TOOL, events=[ev("gen_ai.tool.message", content='{"city":"Seattle"}', id="tooluse_abc"), ev("gen_ai.choice", message="18C", id="tooluse_abc")]),
        span("f000000000000005", "chat", parent="f000000000000002", attrs=LLM, start=t0 + 3_000_000_000, events=[U("weather?"), A("calling tool"), ev("gen_ai.tool.message", content="18C"), C("Sunny, 18C")]),
    ]),
    (["V-07"], "execute_tool: events are read in order; a later tool message without an id clears it, the choice then supplies it, and the last choice is the output",
     [span("b1b2c3d4e5f6071c", "execute_tool x", attrs=TOOL, events=[ev("gen_ai.tool.message", content="first", id="t1"), ev("gen_ai.tool.message", content="second"),
                                                                      ev("gen_ai.choice", message="out1", id="c1"), ev("gen_ai.choice", message="out2", id="c2")])]),
    (["V-04"], "bad spans are skipped without affecting the others: good, no context, start time only, good",
     [span("c000000000000001", "good-1"), span("c000000000000002", "no-ctx", context=None), span("c000000000000003", "start-only", endTimeUnixNano=None), span("c000000000000004", "good-2")]),
    (["V-08"], "one execute_tool span with user, choice and tool events: span document, conversation record, tool record, in that order",
     [span("c000000000000005", "execute_tool get_weather", attrs=TOOL, events=[U("weather?"), ev("gen_ai.tool.message", content='{"city":"Paris"}', id="t9"), C("18C")])]),
    (["V-32"], "documents come out in input order, not start-time or id order", [
        span("d000000000000009", "second-started-first-listed", start=t0 + 5_000_000_000), span("d000000000000001", "first-started-last-listed", start=t0)]),
    (["V-33"], "a scope without a version gets version \"\"; a log record on that span has scope {name}", [
        span("d00000000000000a", "chat", attrs=LLM, scope={"name": "strands"}, events=[U("q"), C("a")])]),
    (["V-05", "V-08"], "span flags come from traceFlags; log records always use adot.logFlags", [
        span("d00000000000000b", "chat", attrs=LLM, context={"traceId": T, "spanId": "d00000000000000b", "traceFlags": 0}, events=[U("q"), C("a")])]),
]
vectors = []
for i, (decisions, why, spans) in enumerate(cases, 1):
    docs = convert_strands_to_adot([neutral_to_readable(s) for s in spans])
    vectors.append({"id": f"A{i:02d}", "decisions": decisions, "why": why, "input": spans, "expect": json.loads(json.dumps(docs))})
out = pathlib.Path(__file__).parents[1] / "adot.vectors.json"
out.write_text(json.dumps({"suite": "adot", "fn": "convertStrandsToAdot", "vectors": vectors}, indent=1, ensure_ascii=False))
print(len(vectors), "ADOT vectors ->", out)
