import base64
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from queue import Queue
import threading
import urllib.error

from fastapi.testclient import TestClient
import pytest

from app.services.fastcas_telemetry import FastCASTelemetryReporter, METRICS, normalize_event
from tests.test_web_platform import document, setup


@pytest.fixture(autouse=True)
def telemetry_environment(monkeypatch):
    for prefix in ("FASTREAD_FASTCAS_", "FASTCAS_"):
        for key in ("ISSUER", "CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI"):
            monkeypatch.delenv(prefix + key, raising=False)


@pytest.fixture
def server():
    received = Queue()
    status = [200]

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.put((self.path, dict(self.headers), body))
            self.send_response(status[0])
            self.end_headers()

        def log_message(self, *_args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_port}", received, status
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=2)


@pytest.fixture
def reporter_factory(monkeypatch):
    reporters = []

    def create(issuer="http://127.0.0.1:1", **kwargs):
        monkeypatch.setenv("FASTCAS_ISSUER", issuer)
        monkeypatch.setenv("FASTCAS_CLIENT_ID", "fastread")
        monkeypatch.setenv("FASTCAS_CLIENT_SECRET", "test-secret")
        reporter = FastCASTelemetryReporter(**kwargs)
        reporters.append(reporter)
        return reporter

    yield create
    for reporter in reporters:
        reporter.close()
        if reporter._thread and reporter._thread.is_alive():
            reporter._thread.join(timeout=5)
            assert not reporter._thread.is_alive()


def emit_batch(reporter, count=20):
    # Keep the worker asleep until the complete batch is queued.
    with reporter._condition:
        for _ in range(count):
            reporter.emit("local-user", "papers_read", resource_id="paper")


@pytest.mark.parametrize("metric", METRICS)
def test_event_normalization(metric):
    before = datetime.now(timezone.utc)
    event = normalize_event("user", metric, resource_id="paper")
    assert event["subject"] == "user"
    assert event["metric_type"] == metric and event["value"] == 1
    assert (event["module"], event["unit"]) == METRICS[metric][:2]
    assert event["resource_id"] == "paper"
    assert before <= datetime.fromisoformat(event["occurred_at"]) <= datetime.now(timezone.utc)
    assert event["idempotency_key"] != normalize_event("user", metric)["idempotency_key"]
    assert normalize_event("user", metric, idempotency_key="ai:job")["idempotency_key"] == "ai:job"


@pytest.mark.parametrize("subject,metric,value,kwargs", [
    ("", "papers_read", 1, {}), ("u" * 129, "papers_read", 1, {}),
    ("u\0", "papers_read", 1, {}), ("\ud800", "papers_read", 1, {}),
    ("user", "unrecognized", 1, {}), ("user", [], 1, {}),
    ("user", "papers_read", True, {}), ("user", "papers_read", 1.5, {}),
    ("user", "papers_read", "1", {}), ("user", "papers_read", 0, {}),
    ("user", "papers_read", -1, {}), ("user", "papers_read", 1_000_000_001, {}),
    ("user", "active_seconds", 301, {}), ("user", "reading_minutes", 61, {}),
    ("user", "papers_read", 1, {"resource_id": "p" * 129}),
    ("user", "papers_read", 1, {"idempotency_key": ""}),
])
def test_malformed_events_are_silently_dropped(subject, metric, value, kwargs):
    assert normalize_event(subject, metric, value, **kwargs) is None


def test_unconfigured_and_partial_configuration_are_noops(monkeypatch):
    for configured in (False, True):
        if configured:
            monkeypatch.setenv("FASTCAS_ISSUER", "https://cas.example")
        reporter = FastCASTelemetryReporter()
        assert not reporter.enabled and reporter._thread is None
        reporter.emit("user", "papers_read")
        assert not reporter._events
        reporter.close()


def test_batch_post_and_basic_auth(server, reporter_factory, monkeypatch):
    issuer, received, _ = server
    monkeypatch.setenv("FASTREAD_FASTCAS_ISSUER", issuer + "/")
    monkeypatch.setenv("FASTREAD_FASTCAS_CLIENT_ID", "read:id")
    monkeypatch.setenv("FASTREAD_FASTCAS_CLIENT_SECRET", "secret:with + spaces")
    reporter = reporter_factory("https://unused.example")
    assert reporter._thread.daemon
    assert reporter.FLUSH_INTERVAL == 10 and reporter.TIMEOUT == 4
    assert reporter._events.maxlen == 500
    emit_batch(reporter)
    path, headers, body = received.get(timeout=2)
    assert path == "/api/v1/telemetry/events"
    credentials = base64.b64encode(b"read%3Aid:secret%3Awith%20%2B%20spaces").decode()
    assert headers["Authorization"] == "Basic " + credentials
    assert headers["Content-Type"] == "application/json"
    assert len(body["events"]) == 20
    assert all(event["metric_type"] == "papers_read" for event in body["events"])


def test_timer_flushes_a_small_batch(server, reporter_factory, monkeypatch):
    issuer, received, _ = server
    monkeypatch.setattr(FastCASTelemetryReporter, "FLUSH_INTERVAL", 0.05)
    reporter = reporter_factory(issuer)
    reporter.emit("user", "active_seconds", 300)
    _, _, body = received.get(timeout=2)
    assert len(body["events"]) == 1
    assert body["events"][0]["value"] == 300


def test_bounded_buffer_and_fastcas_batch_limit(server, reporter_factory):
    issuer, received, _ = server
    reporter = reporter_factory(issuer)
    with reporter._condition:
        emit_batch(reporter, 600)
        assert len(reporter._events) == 500
    batches = [received.get(timeout=2)[2]["events"] for _ in range(3)]
    assert [len(batch) for batch in batches] == [200, 200, 100]
    assert len({event["idempotency_key"] for batch in batches for event in batch}) == 500


def test_network_failure_is_silent_and_worker_keeps_running(server, reporter_factory, capsys):
    issuer, received, status = server
    reporter = reporter_factory(issuer)
    status[0] = 503
    emit_batch(reporter)
    received.get(timeout=2)
    status[0] = 200
    emit_batch(reporter)
    received.get(timeout=2)
    assert reporter._thread.is_alive()
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("error", [TimeoutError(), urllib.error.URLError("offline"), RuntimeError("unexpected")])
def test_transport_exceptions_and_timeout(reporter_factory, monkeypatch, error):
    reporter = reporter_factory()

    def fail(request, timeout):
        assert request.get_method() == "POST" and timeout == 4
        raise error

    monkeypatch.setattr(reporter._opener, "open", fail)
    reporter._post([normalize_event("user", "papers_read")])


def test_slow_network_does_not_block_producers(reporter_factory, monkeypatch):
    reporter = reporter_factory()
    entered, release, emitted = threading.Event(), threading.Event(), threading.Event()

    def slow(*_args, **_kwargs):
        entered.set()
        assert release.wait(timeout=3)
        raise TimeoutError()

    monkeypatch.setattr(reporter._opener, "open", slow)
    emit_batch(reporter)
    assert entered.wait(timeout=2)

    def produce():
        emit_batch(reporter, 600)
        emitted.set()

    producer = threading.Thread(target=produce)
    try:
        producer.start()
        assert emitted.wait(timeout=1), "request path waited for the HTTP request"
        assert len(reporter._events) == 500
    finally:
        release.set()
        producer.join(timeout=2)


@pytest.fixture
def recorded(setup, monkeypatch):
    store, a, b, ca, cb = setup
    events = []
    monkeypatch.setattr(ca.app.state.telemetry, "emit", lambda *args, **kwargs: events.append(normalize_event(*args, **kwargs)))
    return events


def test_activity_authentication_allowlist_and_ownership(setup, recorded):
    store, a, b, ca, cb = setup
    payload = {"metric_type": "active_seconds", "value": 1}
    assert TestClient(ca.app).post("/api/telemetry/activity", json=payload).status_code == 401
    assert ca.post("/api/telemetry/activity", json=payload, headers={"X-CSRF-Token": "wrong"}).status_code == 403
    assert ca.post("/api/telemetry/activity", json=payload, headers={"Origin": "https://foreign.example"}).status_code == 403
    for changes in ({"metric_type": "ai_runs"}, {"value": 301}, {"value": 0}, {"value": True},
                    {"value": "1"}, {"value": 1.5}, {"subject": "forged"}, {"module": "notes"},
                    {"metric_type": "reading_minutes", "value": 61}):
        assert ca.post("/api/telemetry/activity", json=payload | changes).status_code == 422
    paper = store.ingest(a["workspace_id"], document())
    duration = {"metric_type": "reading_minutes", "value": 60, "resource_id": paper["paper_id"]}
    assert cb.post("/api/telemetry/activity", json=duration).status_code == 404
    assert not recorded
    for metric, value in (("active_seconds", 1), ("active_seconds", 300), ("reading_minutes", 1)):
        assert ca.post("/api/telemetry/activity", json={"metric_type": metric, "value": value}).status_code == 202
    assert ca.post("/api/telemetry/activity", json=duration).status_code == 202
    assert [event["metric_type"] for event in recorded] == ["active_seconds", "active_seconds", "reading_minutes", "reading_minutes", "papers_read"]
    assert all(event["subject"] == a["user_id"] for event in recorded)


def test_successful_reader_notes_annotation_and_export_events(setup, recorded):
    store, a, b, ca, cb = setup
    paper = store.ingest(a["workspace_id"], document())
    path = "/api/papers/" + paper["paper_id"]
    assert cb.get(path).status_code == 404
    assert ca.get(path).status_code == 200
    assert ca.put(path + "/summary", json={"content": "My note"}).status_code == 200
    note = {"scope": "paper", "scope_id": paper["paper_id"], "content": "Note"}
    nid = ca.post("/api/workspace-notes", json=note).json()["id"]
    assert ca.put("/api/workspace-notes/" + nid, json={"title": "Updated", "content": "Note"}).status_code == 200
    assert cb.put("/api/workspace-notes/" + nid, json={"title": "Bad", "content": "Bad"}).status_code == 404
    annotation = {"version_id": paper["version_id"], "page": 1, "quote": "evidence"}
    assert ca.post(path + "/annotations", json=annotation | {"page": 999}).status_code == 404
    assert ca.post(path + "/annotations", json=annotation).status_code == 201
    assert ca.get(path + "/export").status_code == 409
    with store.connect(write=True) as db:
        db.execute("INSERT INTO report_versions VALUES(?,?,?,?,?,?)",
                   ("report", paper["paper_id"], paper["version_id"], None,
                    json.dumps({"title": "Reading report"}), 1))
    assert ca.get(path + "/export").status_code == 200
    assert [event["metric_type"] for event in recorded] == ["papers_read", "edits_count", "edits_count", "edits_count", "annotations_created", "notes_synced"]
    assert all("Note" not in json.dumps(event) and "evidence" not in json.dumps(event) for event in recorded)


def test_ai_requests_count_once_per_accepted_job(setup, recorded):
    from tests.test_web_knowledge import seed
    store, a, b, ca, cb = setup
    paper = seed(setup)
    path = "/api/papers/" + paper["paper_id"]
    payload = {"provider_id": "model", "model": "test"}
    assert cb.post(path + "/reports", json=payload, headers={"Idempotency-Key": "foreign"}).status_code == 404
    assert ca.post(path + "/reports", json=payload | {"model": "invalid"}, headers={"Idempotency-Key": "invalid"}).status_code == 400
    for _ in range(2):
        assert ca.post(path + "/reports", json=payload, headers={"Idempotency-Key": "report"}).status_code == 202
    cid = ca.post(path + "/conversations").json()["id"]
    for _ in range(2):
        assert ca.post(f"/api/conversations/{cid}/messages", json=payload | {"content": "Translate this paper"}, headers={"Idempotency-Key": "chat"}).status_code == 202
    assert ca.post(f"/api/conversations/{cid}/messages", json=payload | {"content": "Other"}, headers={"Idempotency-Key": "pending"}).status_code == 409
    assert len(recorded) == 2
    assert all(event["metric_type"] == "ai_runs" and event["module"] == "ai_assistant" for event in recorded)
    assert len({event["idempotency_key"] for event in recorded}) == 2


def test_reporter_errors_do_not_break_api(setup, monkeypatch):
    store, a, b, ca, cb = setup

    def broken(*_args, **_kwargs):
        raise RuntimeError("telemetry unavailable")

    monkeypatch.setattr(ca.app.state.telemetry, "emit", broken)
    assert ca.post("/api/telemetry/activity", json={"metric_type": "active_seconds", "value": 10}).status_code == 202
    paper = store.ingest(a["workspace_id"], document())
    assert ca.put(f"/api/papers/{paper['paper_id']}/summary", json={"content": "saved"}).status_code == 200
    assert store.paper(a["workspace_id"], paper["paper_id"])["summary"] == "saved"


def test_knowledge_qa_summary_and_saved_answer_are_not_double_counted(setup, recorded):
    from tests.test_web_knowledge import seed
    store, a, b, ca, cb = setup
    paper = seed(setup)
    bid = ca.post('/api/knowledge-bases', json={'name': 'Research'}).json()['id']
    ca.post(f'/api/knowledge-bases/{bid}/papers', json={'paper_ids': [paper['paper_id']]})
    for _ in range(2):
        assert ca.post(f"/api/papers/{paper['paper_id']}/organize", json={},
                       headers={'Idempotency-Key': 'summary'}).status_code == 202
        assert ca.post(f'/api/knowledge-bases/{bid}/messages', json={'content': 'Explain the paper'},
                       headers={'Idempotency-Key': 'knowledge-qa'}).status_code == 202
    with store.connect(write=True) as db:
        db.execute('INSERT INTO knowledge_messages VALUES(?,?,?,?,?,?,?)',
                   ('answer', bid, 'assistant', 'Verified answer', '{}', None, 1))
    for _ in range(2):
        assert ca.post('/api/workspace-notes', json={
            'scope': 'book', 'scope_id': bid, 'source_message_id': 'answer',
        }).status_code == 201
    assert [event['metric_type'] for event in recorded] == ['ai_runs', 'ai_runs', 'edits_count']


def test_linked_identity_resolved_in_background(setup, server, reporter_factory):
    store, a, b, ca, cb = setup
    issuer, received, _ = server
    resolver = ca.app.state.telemetry._subject_resolver
    from app.web.fastcas_store import FastCASLinks
    FastCASLinks(store, issuer, "fastread").save({
        "id": "link", "client_id": "fastread", "subject": "cas-subject",
        "local_account_ref": a["user_id"], "state": "active", "version": 1,
    })
    threads = []

    def resolve(*args):
        threads.append(threading.current_thread())
        return resolver(*args)

    reporter = reporter_factory(issuer, subject_resolver=resolve)
    ca.app.state.telemetry = reporter
    with reporter._condition:
        for _ in range(20):
            reporter.emit(a["user_id"], "papers_read")
    _, _, body = received.get(timeout=2)
    assert {event["subject"] for event in body["events"]} == {"cas-subject"}
    assert threads == [reporter._thread]
    assert resolver(b["user_id"], issuer, "fastread") == b["user_id"]
