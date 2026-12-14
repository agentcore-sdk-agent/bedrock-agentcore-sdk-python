"""Neutral span JSON <-> OpenTelemetry Python ReadableSpan.

The neutral form is the cross-language input contract (spec V-01): hex ids, integer ns, enum *names*.
"""
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.sdk.util.instrumentation import InstrumentationScope
from opentelemetry.trace import SpanContext, SpanKind, Status, StatusCode, TraceFlags


def _ctx(trace_hex, span_hex, flags=1):
    return SpanContext(trace_id=int(trace_hex, 16), span_id=int(span_hex, 16), is_remote=False, trace_flags=TraceFlags(flags))


def neutral_to_readable(s: dict) -> ReadableSpan:
    c = s.get("context")
    ctx = _ctx(c["traceId"], c["spanId"], c.get("traceFlags", 1)) if c else None
    p = s.get("parent")
    parent = _ctx(c["traceId"] if c else "0" * 32, p["spanId"]) if p else None
    scope = s.get("scope")
    return ReadableSpan(
        name=s.get("name"),
        context=ctx,
        parent=parent,
        resource=Resource(s["resource"]["attributes"]) if s.get("resource") else Resource.get_empty(),
        attributes=s.get("attributes") or {},
        events=[Event(e["name"], attributes=e.get("attributes"), timestamp=e.get("timeUnixNano", 0)) for e in s.get("events", [])],
        kind=SpanKind[s.get("kind", "INTERNAL")],
        status=Status(StatusCode[(s.get("status") or {}).get("code", "UNSET")]),
        start_time=s.get("startTimeUnixNano"),
        end_time=s.get("endTimeUnixNano"),
        instrumentation_scope=InstrumentationScope(scope["name"], scope.get("version")) if scope else None,
    )
