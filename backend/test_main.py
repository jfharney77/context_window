"""Tests for state.json loading: schema validation + the documented fallbacks.

Run from the backend/ directory:

    .venv/bin/python -m pytest -v

These exercise load_state end-to-end through the FastAPI app so the actual
HTTP error contract (per-message 400s) is covered, plus the two graceful
defaults the loader promises: a 128k context window when the field is absent,
and the whitespace tokenizer when tiktoken can't be loaded.
"""

import json

import pytest
from fastapi.testclient import TestClient

import main

# The process-wide default (as configured by the environment), restored after
# each test so the "disabled by default" tests see the real value.
_real_allow_local_paths = main.ALLOW_LOCAL_PATHS


@pytest.fixture(autouse=True)
def _allow_tmp_paths(tmp_path):
    """Let tests load state files from pytest's tmp directory.

    Server-side path loading is off by default (CV_ALLOW_LOCAL_PATHS); the suite
    exercises that loader, so it is switched on here and the default-off contract
    is covered by its own tests below.
    """
    main.ALLOW_LOCAL_PATHS = True
    main._ALLOWED_PATHS.append(tmp_path.resolve())
    # Reset rate limiter storage so limits don't carry across tests.
    if hasattr(main.app.state, "limiter"):
        try:
            main.app.state.limiter.reset()
        except Exception:
            try:
                main.app.state.limiter._limiter.reset()
            except Exception:
                pass
    # Reset the process-global caches and per-session state so one test never
    # observes another's leftovers. `_MSG_CACHE` in particular is keyed only by
    # (message content, tokenizer) -- without this, a test that loads some text
    # warms the cache, and a later test reloading an *edited* copy of that same
    # text hits the cache-hit branch in `_build_summary` and so never reaches the
    # partial-retokenization counting, mis-reporting `partial_retokenized_messages`
    # as 0. The default Session is recreated so its `prev_tokens` snapshot store
    # also starts clean each test.
    main._MSG_CACHE.clear()
    main._TOKEN_COUNT_CACHE.clear()
    main._watch_sessions.clear()
    main._SESSIONS.clear()
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    yield
    main._ALLOWED_PATHS.pop()
    main.ALLOW_LOCAL_PATHS = _real_allow_local_paths


@pytest.fixture
def client():
    return TestClient(main.app)


def write_state(tmp_path, state) -> str:
    p = tmp_path / "state.json"
    p.write_text(json.dumps(state))
    return str(p)


def load(client, tmp_path, state):
    return client.post("/api/load", json={"path": write_state(tmp_path, state)})


# --- empty / well-formed states -------------------------------------------

def test_empty_messages_loads_cleanly(client, tmp_path):
    r = load(client, tmp_path, {"model": "gpt-4o", "messages": []})
    assert r.status_code == 200
    body = r.json()
    assert body["used_tokens"] == 0
    assert body["messages"] == []
    assert body["totals_by_category"] == {}
    assert body["free_tokens"] == body["context_window_tokens"]


def test_missing_context_window_defaults_to_128k(client, tmp_path):
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hi"}],
    })
    assert r.status_code == 200
    assert r.json()["context_window_tokens"] == 128_000


# --- whitespace fallback when tiktoken is unavailable ----------------------

def test_whitespace_fallback_when_tiktoken_unavailable(client, tmp_path, monkeypatch):
    # Simulate tiktoken being missing: _enc is None and the cache is cleared so
    # resolve_tokenizer rebuilds against the patched module state.
    monkeypatch.setattr(main, "_enc", None)
    monkeypatch.setattr(main, "_fallback_multiplier", main.DEFAULT_FALLBACK_MULTIPLIER)
    main.resolve_tokenizer.cache_clear()
    main._TOKEN_COUNT_CACHE.clear()
    main._MSG_CACHE.clear()

    r = load(client, tmp_path, {
        "model": "claude-sonnet-4-6",  # no public local tokenizer -> fallback
        "messages": [{"role": "human", "content": "one two three four"}],
    })
    assert r.status_code == 200
    body = r.json()
    assert "whitespace" in body["tokenizer"]
    assert body["tokenizer_approximate"] is True
    # Whitespace fallback scales the 4-word split by the default 1.3 multiplier:
    # round(4 * 1.3) == 5.
    assert body["used_tokens"] == 5

    main.resolve_tokenizer.cache_clear()


def test_whitespace_split_helper_scales_by_multiplier():
    # The estimate is calibrated purely by len(_whitespace_split(...)).
    assert len(main._whitespace_split("one two three four", 1.0)) == 4
    assert len(main._whitespace_split("one two three four", 1.3)) == 5
    assert len(main._whitespace_split("one two three four", 2.0)) == 8
    # Empty / whitespace-only text yields no tokens at any multiplier.
    assert main._whitespace_split("   ", 2.5) == []
    # Pieces are real substrings that reassemble (no spaces) to the words.
    pieces = main._whitespace_split("hello world", 1.5)
    assert "".join(pieces) == "helloworld"


def test_fallback_multiplier_get_and_put(client, monkeypatch):
    monkeypatch.setattr(main, "_fallback_multiplier", main.DEFAULT_FALLBACK_MULTIPLIER)

    g = client.get("/api/settings/fallback_multiplier")
    assert g.status_code == 200
    assert g.json()["multiplier"] == main.DEFAULT_FALLBACK_MULTIPLIER

    p = client.put("/api/settings/fallback_multiplier", json={"multiplier": 2.4})
    assert p.status_code == 200
    assert p.json()["multiplier"] == 2.4
    assert main._fallback_multiplier == 2.4
    # New value survives a fresh GET.
    assert client.get("/api/settings/fallback_multiplier").json()["multiplier"] == 2.4


def test_fallback_multiplier_clamped_to_band(client, monkeypatch):
    monkeypatch.setattr(main, "_fallback_multiplier", main.DEFAULT_FALLBACK_MULTIPLIER)
    hi = client.put("/api/settings/fallback_multiplier", json={"multiplier": 99})
    assert hi.json()["multiplier"] == main.FALLBACK_MULTIPLIER_MAX
    lo = client.put("/api/settings/fallback_multiplier", json={"multiplier": -5})
    assert lo.json()["multiplier"] == main.FALLBACK_MULTIPLIER_MIN


def test_fallback_multiplier_changes_estimate_after_reload(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "_enc", None)
    monkeypatch.setattr(main, "_fallback_multiplier", main.DEFAULT_FALLBACK_MULTIPLIER)
    main.resolve_tokenizer.cache_clear()
    main._TOKEN_COUNT_CACHE.clear()
    main._MSG_CACHE.clear()

    payload = {
        "model": "claude-sonnet-4-6",
        "messages": [{"role": "human", "content": "one two three four"}],
    }
    assert load(client, tmp_path, payload).json()["used_tokens"] == 5

    client.put("/api/settings/fallback_multiplier", json={"multiplier": 2.0})
    # Caches were dropped by the PUT; a reload re-estimates at the new multiplier.
    assert load(client, tmp_path, payload).json()["used_tokens"] == 8

    main.resolve_tokenizer.cache_clear()


# --- state-file size pre-check ---------------------------------------------

def test_size_precheck_settings_reports_threshold(client):
    s = client.get("/api/settings/size_precheck")
    assert s.status_code == 200
    body = s.json()
    assert body["threshold_bytes"] == main.STATE_SIZE_WARN_BYTES
    assert body["max_bytes"] == main.MAX_CONTENT_SIZE
    assert body["parse_bytes_per_sec"] > 0


def test_precheck_small_file_has_no_warning(client, tmp_path):
    path = write_state(tmp_path, {"model": "gpt-4o", "messages": []})
    r = client.get("/api/precheck", params={"path": path})
    assert r.status_code == 200
    body = r.json()
    assert body["exceeds_threshold"] is False
    assert body["warning"] is None
    assert body["size_bytes"] > 0


def test_precheck_large_file_warns_with_estimate(client, tmp_path, monkeypatch):
    # Drop the warn threshold below the sample's size so it trips without having
    # to write a real multi-megabyte file.
    monkeypatch.setattr(main, "STATE_SIZE_WARN_BYTES", 1)
    path = write_state(tmp_path, {"model": "gpt-4o", "messages": []})
    body = client.get("/api/precheck", params={"path": path}).json()
    assert body["exceeds_threshold"] is True
    assert body["estimated_parse_seconds"] >= 0
    assert "parse" in body["warning"]


def test_precheck_missing_file_404(client, tmp_path):
    r = client.get("/api/precheck", params={"path": str(tmp_path / "nope.json")})
    assert r.status_code == 404


def test_size_precheck_helper_flags_over_max(monkeypatch):
    monkeypatch.setattr(main, "MAX_CONTENT_SIZE", 100)
    monkeypatch.setattr(main, "STATE_SIZE_WARN_BYTES", 10)
    info = main._size_precheck(500, filename="big.json")
    assert info["exceeds_max"] is True
    assert info["exceeds_threshold"] is True
    assert "exceeds" in info["warning"]
    assert info["filename"] == "big.json"


# --- per-message schema validation (clear 400s, no crash) ------------------

def test_non_dict_message_entry_returns_400(client, tmp_path):
    r = load(client, tmp_path, {"messages": ["not a dict"]})
    assert r.status_code == 400
    assert "message[0]" in r.json()["detail"]


def test_non_list_tool_calls_returns_400(client, tmp_path):
    r = load(client, tmp_path, {
        "messages": [{"role": "ai", "content": "x", "tool_calls": "oops"}],
    })
    assert r.status_code == 400
    detail = r.json()["detail"]
    assert "message[0]" in detail
    assert "tool_calls" in detail


def test_non_string_content_returns_400(client, tmp_path):
    r = load(client, tmp_path, {
        "messages": [{"role": "human", "content": {"unexpected": "object"}}],
    })
    assert r.status_code == 400
    detail = r.json()["detail"]
    assert "message[0]" in detail
    assert "content" in detail


def test_second_message_bad_reports_correct_index(client, tmp_path):
    r = load(client, tmp_path, {
        "messages": [
            {"role": "human", "content": "fine"},
            {"role": "ai", "content": 123},
        ],
    })
    assert r.status_code == 400
    assert "message[1]" in r.json()["detail"]


def test_messages_not_a_list_returns_400(client, tmp_path):
    r = load(client, tmp_path, {"messages": {"role": "human"}})
    assert r.status_code == 400
    assert "must be a list" in r.json()["detail"]


def test_valid_message_with_tool_calls_still_loads(client, tmp_path):
    # extra fields preserved, tool_calls categorized as a tool_call message.
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{
            "role": "ai",
            "content": "",
            "id": "run-abc",
            "tool_calls": [{"name": "search", "args": {"q": "hi"}}],
        }],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["messages"][0]["category"] == "tool_call"
    assert body["used_tokens"] > 0


# --- authoritative vs. estimated token counts ------------------------------

def test_missing_token_counts_flagged_and_estimated(client, tmp_path):
    # No per-message count in the file -> every message estimated, file flagged.
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [
            {"role": "human", "content": "hello there"},
            {"role": "ai", "content": "hi"},
        ],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["missing_token_counts"] is True
    assert body["estimated_message_count"] == 2
    assert body["message_count"] == 2
    assert all(m["estimated"] for m in body["messages"])


def test_authoritative_token_count_trusted_over_estimate(client, tmp_path):
    # A file-provided token_count is used verbatim and not flagged as estimated.
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hello there", "token_count": 999}],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["messages"][0]["tokens"] == 999
    assert body["messages"][0]["estimated"] is False
    assert body["missing_token_counts"] is False
    assert body["estimated_message_count"] == 0
    assert body["used_tokens"] == 999


def test_mixed_token_sources_count_only_missing(client, tmp_path):
    # Mixed file: usage metadata on one, nothing on the other.
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [
            {"role": "human", "content": "x", "usage": {"total_tokens": 12}},
            {"role": "ai", "content": "y"},
        ],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["estimated_message_count"] == 1
    assert body["missing_token_counts"] is True
    assert body["messages"][0]["estimated"] is False
    assert body["messages"][0]["tokens"] == 12
    assert body["messages"][1]["estimated"] is True
    # Only the second message (index 1) was estimated; the token share counts
    # just its tokens against the total.
    assert body["estimated_message_indices"] == [1]
    est_tokens = body["messages"][1]["tokens"]
    assert body["estimated_token_count"] == est_tokens
    expected_frac = round(est_tokens / body["used_tokens"], 4)
    assert body["estimated_token_fraction"] == expected_frac


def test_missing_token_alert_logged(client, tmp_path, caplog):
    # A load that falls back to estimation emits a WARNING on the load logger,
    # naming the share so operators see it even without the UI.
    import logging
    with caplog.at_level(logging.WARNING, logger="context_window.load"):
        r = load(client, tmp_path, {
            "model": "gpt-4o",
            "messages": [
                {"role": "human", "content": "x", "token_count": 5},
                {"role": "ai", "content": "estimate me"},
            ],
        })
    assert r.status_code == 200
    recs = [rec for rec in caplog.records if rec.name == "context_window.load"]
    assert recs and "missing token counts" in recs[0].getMessage()
    assert "estimated=1/2" in recs[0].getMessage()


def test_no_alert_when_all_counts_present(client, tmp_path, caplog):
    import logging
    with caplog.at_level(logging.WARNING, logger="context_window.load"):
        r = load(client, tmp_path, {
            "model": "gpt-4o",
            "messages": [{"role": "human", "content": "x", "token_count": 5}],
        })
    assert r.status_code == 200
    assert r.json()["estimated_token_count"] == 0
    assert r.json()["estimated_token_fraction"] == 0
    assert not [rec for rec in caplog.records if rec.name == "context_window.load"]


def test_malformed_token_count_falls_back_to_estimate(client, tmp_path):
    # A non-numeric token_count is ignored rather than corrupting totals.
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hello", "token_count": "lots"}],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["messages"][0]["estimated"] is True
    assert body["messages"][0]["tokens"] > 0


def test_stream_reports_estimated_flags(client, tmp_path):
    path = write_state(tmp_path, {
        "model": "gpt-4o",
        "messages": [
            {"role": "human", "content": "x", "token_count": 5},
            {"role": "ai", "content": "y"},
        ],
    })
    r = client.get("/api/load_stream", params={"path": path})
    assert r.status_code == 200
    events = _parse_sse(r.text)
    complete = [e for e in events if e["type"] == "complete"][0]
    assert complete["estimated_message_count"] == 1
    assert complete["missing_token_counts"] is True


# --- progressive (streaming) load ------------------------------------------

def _parse_sse(text):
    """Collect the JSON objects from a `data:`-framed SSE response body."""
    return [
        json.loads(line[len("data: "):])
        for line in text.splitlines()
        if line.startswith("data: ")
    ]


def test_load_stream_emits_start_progress_complete(client, tmp_path):
    state = {
        "model": "gpt-4o",
        "context_window_tokens": 1000,
        "messages": [
            {"role": "system", "content": "You are a helpful agent."},
            {"role": "human", "content": "What is the capital of France?"},
            {"role": "ai", "content": "Paris."},
        ],
    }
    r = client.get("/api/load_stream", params={"path": write_state(tmp_path, state)})
    assert r.status_code == 200
    events = _parse_sse(r.text)
    types = [e["type"] for e in events]
    assert types[0] == "start"
    assert types[-1] == "complete"
    assert "progress" in types

    start = events[0]
    assert start["total_messages"] == 3
    assert start["model"] == "gpt-4o"
    assert start["context_window_tokens"] == 1000

    complete = events[-1]
    # The complete payload matches what the blocking /api/load returns.
    blocking = load(client, tmp_path, state).json()
    assert complete["used_tokens"] == blocking["used_tokens"]
    assert len(complete["messages"]) == 3
    assert complete["totals_by_category"] == blocking["totals_by_category"]


def test_load_stream_progress_messages_cover_all(client, tmp_path):
    # Across many messages the per-batch `messages` arrays reconstruct the whole
    # conversation in order, and the final running total matches `complete`.
    msgs = [{"role": "human", "content": f"message number {i}"} for i in range(120)]
    r = client.get("/api/load_stream",
                   params={"path": write_state(tmp_path, {"model": "gpt-4o", "messages": msgs})})
    events = _parse_sse(r.text)
    streamed = [m for e in events if e["type"] == "progress" for m in e["messages"]]
    assert [m["index"] for m in streamed] == list(range(120))
    complete = events[-1]
    assert sum(m["tokens"] for m in streamed) == complete["used_tokens"]


def test_load_stream_commits_state_for_drilldown(client, tmp_path):
    state = {"model": "gpt-4o", "messages": [{"role": "human", "content": "hello world"}]}
    client.get("/api/load_stream", params={"path": write_state(tmp_path, state)})
    # After a streamed load the per-token drill-down endpoint works, proving the
    # singleton state was committed.
    r = client.get("/api/message/0")
    assert r.status_code == 200
    assert r.json()["token_list"]


def test_load_stream_missing_file_emits_error_event(client, tmp_path):
    missing = tmp_path / "state_missing.json"
    r = client.get("/api/load_stream", params={"path": str(missing)})
    assert r.status_code == 200  # error is in-stream, not an HTTP error
    events = _parse_sse(r.text)
    assert events[-1]["type"] == "error"
    assert "File not found" in events[-1]["detail"]


def test_load_stream_invalid_message_emits_error_event(client, tmp_path):
    state = {"model": "gpt-4o", "messages": [{"role": "ai", "content": 123}]}
    r = client.get("/api/load_stream", params={"path": write_state(tmp_path, state)})
    events = _parse_sse(r.text)
    assert events[-1]["type"] == "error"
    assert "message[0]" in events[-1]["detail"]


def test_load_stream_stores_ids_for_partial_retokenize(client, tmp_path):
    """The streaming load path shares the non-streaming optimizations.

    A session loaded via `/api/load_stream` must store per-message token ids so a
    later `/api/retokenize` of a localized edit splices the changed span instead
    of falling back to a full re-encode. Before unifying the two build paths the
    streaming loader dropped `ids`, silently degrading this optimization for every
    normally-loaded session.
    """
    base = "the quick brown fox jumps over the lazy dog. " * 20
    state = {"model": "gpt-4", "messages": [{"role": "human", "content": base}]}
    r = client.get("/api/load_stream", params={"path": write_state(tmp_path, state)})
    complete = [e for e in _parse_sse(r.text) if e["type"] == "complete"][0]
    # The streamed `complete` carries the same partial-retok stats and per-message
    # `delta` field the blocking /api/load response does.
    assert "partial_retokenized_messages" in complete
    assert complete["messages"][0]["delta"] == complete["messages"][0]["tokens"]

    # A localized edit reuses the surrounding ids -> partial splice, not a full
    # re-encode. This only works because the streamed load stored `ids`.
    new_text = base.replace("lazy dog", "sleepy cat", 1)
    rt = client.post("/api/retokenize", json={"index": 0, "new_text": new_text}).json()
    assert rt["partial"] is True
    assert rt["reused_tokens"] > 0
    tok = _cl100k()
    assert rt["tokens"] == len(tok.encode(new_text))


def test_load_stream_reload_counts_partial_retok(client, tmp_path):
    """Reloading a slightly-edited file over the streaming path diffs the snapshot.

    `session.prev_tokens` must be populated after a streaming load so a second
    streaming load of the same session re-encodes only the changed span and
    reports it in `partial_retokenized_messages`.
    """
    state = {"model": "gpt-4", "messages": [{"role": "human", "content": "word " * 200}]}
    path = write_state(tmp_path, state)
    client.get("/api/load_stream", params={"path": path})
    # Edit the tail and reload the same session via the streaming path.
    state["messages"][0]["content"] = "word " * 199 + "changed"
    path = write_state(tmp_path, state)
    r2 = client.get("/api/load_stream", params={"path": path})
    complete = [e for e in _parse_sse(r2.text) if e["type"] == "complete"][0]
    assert complete["partial_retokenized_messages"] == 1
    assert complete["partial_reused_tokens"] > 0


# --- websocket live watch --------------------------------------------------

def _drain_until(ws, want_type, max_frames=10):
    """Receive frames until one of ``want_type`` arrives (or give up)."""
    for _ in range(max_frames):
        msg = ws.receive_json()
        if msg["type"] == want_type:
            return msg
    raise AssertionError(f"never saw a {want_type!r} frame")


def test_ws_streams_update_for_existing_file(client, tmp_path):
    state = {
        "model": "gpt-4o",
        "context_window_tokens": 1000,
        "messages": [
            {"role": "system", "content": "You are a helpful agent."},
            {"role": "human", "content": "What is the capital of France?"},
            {"role": "ai", "content": "Paris."},
        ],
    }
    p = write_state(tmp_path, state)
    with client.websocket_connect(
        f"/api/watch/ws?path={p}&session=wstest&interval_ms=50"
    ) as ws:
        upd = _drain_until(ws, "update")
        # The update payload matches what the blocking /api/load returns.
        blocking = load(client, tmp_path, state).json()
        assert upd["used_tokens"] == blocking["used_tokens"]
        assert len(upd["messages"]) == 3
        assert upd["seq"] >= 1
        assert "emitted_at" in upd


def test_ws_waiting_for_missing_file(client, tmp_path):
    missing = str(tmp_path / "state_missing.json")
    with client.websocket_connect(
        f"/api/watch/ws?path={missing}&session=wsmiss&interval_ms=50"
    ) as ws:
        msg = ws.receive_json()
        assert msg["type"] == "waiting"
        assert "state_missing.json" in msg["path"]


def test_ws_refresh_command_pushes_update(client, tmp_path):
    state = {"model": "gpt-4o", "messages": [{"role": "human", "content": "hello world"}]}
    p = write_state(tmp_path, state)
    with client.websocket_connect(
        f"/api/watch/ws?path={p}&session=wsrefresh&interval_ms=50"
    ) as ws:
        first = _drain_until(ws, "update")
        # Without a file change the server would only heartbeat; a refresh forces
        # a fresh update (with a higher seq) even though mtime is unchanged.
        ws.send_json({"cmd": "refresh"})
        second = _drain_until(ws, "update")
        assert second["seq"] > first["seq"]


def test_ws_set_path_switches_target(client, tmp_path):
    state_a = {"model": "gpt-4o", "messages": [{"role": "human", "content": "short"}]}
    state_b = {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "a much longer message here please"}],
    }
    pa = write_state(tmp_path, state_a)
    pb = str((tmp_path / "state_b.json"))
    (tmp_path / "state_b.json").write_text(json.dumps(state_b))
    with client.websocket_connect(
        f"/api/watch/ws?path={pa}&session=wspath&interval_ms=50"
    ) as ws:
        first = _drain_until(ws, "update")
        ws.send_json({"cmd": "set_path", "path": pb})
        second = _drain_until(ws, "update")
        assert second["used_tokens"] != first["used_tokens"]


def test_ws_set_interval_retunes_without_breaking_stream(client, tmp_path):
    state = {"model": "gpt-4o", "messages": [{"role": "human", "content": "hello world"}]}
    p = write_state(tmp_path, state)
    with client.websocket_connect(
        f"/api/watch/ws?path={p}&session=wsinterval&interval_ms=500"
    ) as ws:
        first = _drain_until(ws, "update")
        # Retune the poll cadence live; the loop must keep serving frames, so a
        # follow-up refresh still produces a fresh (higher-seq) update.
        ws.send_json({"cmd": "set_interval", "interval_ms": 50})
        ws.send_json({"cmd": "refresh"})
        second = _drain_until(ws, "update")
        assert second["seq"] > first["seq"]


def test_ws_set_interval_ignores_bad_payload(client, tmp_path):
    state = {"model": "gpt-4o", "messages": [{"role": "human", "content": "hi"}]}
    p = write_state(tmp_path, state)
    with client.websocket_connect(
        f"/api/watch/ws?path={p}&session=wsintervalbad&interval_ms=50"
    ) as ws:
        first = _drain_until(ws, "update")
        # A malformed set_interval (missing/non-numeric value) is swallowed and
        # leaves the stream usable, so a refresh still lands.
        ws.send_json({"cmd": "set_interval"})
        ws.send_json({"cmd": "set_interval", "interval_ms": "nope"})
        ws.send_json({"cmd": "refresh"})
        second = _drain_until(ws, "update")
        assert second["seq"] > first["seq"]


def test_ws_invalid_json_file_emits_error_then_recovers(client, tmp_path):
    p = tmp_path / "broken.json"
    p.write_text("{not valid json")
    with client.websocket_connect(
        f"/api/watch/ws?path={p}&session=wsbad&interval_ms=50"
    ) as ws:
        err = _drain_until(ws, "error")
        assert "Invalid JSON" in err["detail"]


# --- multi-model comparison ------------------------------------------------

def _compare(client, tmp_path, state, **body):
    body.setdefault("path", write_state(tmp_path, state))
    return client.post("/api/compare_models", json=body)


def test_compare_models_default_lineup(client, tmp_path):
    r = _compare(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hello world from the agent"}],
    })
    assert r.status_code == 200
    body = r.json()
    # Default lineup is used when no models are passed.
    assert len(body["models"]) >= 5
    assert body["source_model"] == "gpt-4o"
    assert body["message_count"] == 1
    for m in body["models"]:
        assert m["used_tokens"] > 0
        assert m["context_window_tokens"] > 0
        assert "fits" in m and "overflow_tokens" in m
    # Results are sorted lightest-first by token usage.
    used = [m["used_tokens"] for m in body["models"]]
    assert used == sorted(used)


def test_compare_models_window_sized_per_model(client, tmp_path):
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hi"}],
    }, models=["gpt-4", "claude-opus-4-8", "gemini-1.5-pro"])
    by_model = {m["model"]: m for m in r.json()["models"]}
    # Each model gets its own published window.
    assert by_model["gpt-4"]["context_window_tokens"] == 8_192
    assert by_model["claude-opus-4-8"]["context_window_tokens"] == 200_000
    assert by_model["gemini-1.5-pro"]["context_window_tokens"] == 2_000_000


def test_compare_models_window_override_pins_all(client, tmp_path):
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hi"}],
    }, models=["gpt-4", "gemini-1.5-pro"], window_override=50_000)
    windows = {m["context_window_tokens"] for m in r.json()["models"]}
    assert windows == {50_000}


def test_compare_models_overflow_flagged(client, tmp_path):
    # A long conversation against gpt-4's small 8k window overflows.
    big = {"role": "human", "content": "word " * 20_000}
    r = _compare(client, tmp_path, {"messages": [big]}, models=["gpt-4"])
    m = r.json()["models"][0]
    assert m["fits"] is False
    assert m["overflow_tokens"] > 0
    assert m["free_tokens"] == 0


def test_compare_models_dedupes_and_requires_source(client, tmp_path):
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hi"}],
    }, models=["gpt-4o", "gpt-4o", "gpt-4"])
    models = [m["model"] for m in r.json()["models"]]
    assert sorted(models) == ["gpt-4", "gpt-4o"]


def test_compare_models_missing_source_400(client):
    r = client.post("/api/compare_models", json={"models": ["gpt-4o"]})
    assert r.status_code == 400


def test_compare_models_validates_messages(client, tmp_path):
    r = _compare(client, tmp_path, {"messages": [{"role": "ai", "content": 123}]})
    assert r.status_code == 400
    assert "message[0]" in r.json()["detail"]


def test_compare_models_baseline_defaults_to_lightest(client, tmp_path):
    # No baseline requested => the lightest (first, since sorted) model is the
    # baseline, so its delta is 0 and every other delta is non-negative.
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hello world from the agent " * 20}],
    }, models=["gpt-4o", "gpt-4"])
    body = r.json()
    assert body["baseline_model"] == body["models"][0]["model"]
    assert body["baseline_used_tokens"] == body["models"][0]["used_tokens"]
    assert body["models"][0]["is_baseline"] is True
    assert body["models"][0]["delta_vs_baseline"] == 0
    for m in body["models"]:
        assert m["delta_vs_baseline"] >= 0
        # delta is exactly used minus the baseline's used count.
        assert m["delta_vs_baseline"] == m["used_tokens"] - body["baseline_used_tokens"]


def test_compare_models_explicit_baseline_signs_deltas(client, tmp_path):
    # Pinning the baseline to a heavier model makes more-efficient models report
    # a negative delta_vs_baseline (they spend fewer tokens on the same text).
    # Use CJK text, where o200k (gpt-4o) is markedly more efficient than cl100k
    # (gpt-4). Clean English ASCII tokenizes near-identically across the two, so a
    # divergent script is needed to actually exercise the delta sign.
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "你好世界这是一个测试 " * 20}],
    }, models=["gpt-4o", "gpt-4"], baseline="gpt-4")
    by_model = {m["model"]: m for m in r.json()["models"]}
    assert r.json()["baseline_model"] == "gpt-4"
    assert by_model["gpt-4"]["is_baseline"] is True
    assert by_model["gpt-4"]["delta_vs_baseline"] == 0
    # cl100k (gpt-4) spends more tokens than o200k (gpt-4o) on the same CJK text,
    # so gpt-4o reads as a negative delta against the gpt-4 baseline.
    assert by_model["gpt-4o"]["delta_vs_baseline"] < 0
    assert by_model["gpt-4o"]["pct_vs_baseline"] < 0


def test_compare_models_unknown_baseline_falls_back_to_lightest(client, tmp_path):
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hi there"}],
    }, models=["gpt-4o", "gpt-4"], baseline="not-a-compared-model")
    body = r.json()
    # Unknown baseline name => fall back to the lightest compared model.
    assert body["baseline_model"] == body["models"][0]["model"]
    assert body["models"][0]["is_baseline"] is True


def test_compare_models_default_lineup_flags_mixing(client, tmp_path):
    # The default lineup mixes exact (gpt/llama/qwen/mistral) with approximate
    # (claude/gemini cl100k stand-ins), so the comparison must flag itself.
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hello world from the agent"}],
    })
    body = r.json()
    assert body["comparison_mixes_approximate"] is True
    assert "claude-opus-4-8" in body["approximate_models"]
    assert "gemini-1.5-pro" in body["approximate_models"]


def test_compare_models_mixed_lineup_baseline_is_exact(client, tmp_path):
    # With no explicit baseline and a mixed lineup, the baseline must be an
    # exact-tokenizer model (not a Claude/Gemini count that cl100k undercounts).
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hello world from the agent " * 10}],
    }, models=["claude-opus-4-8", "gemini-1.5-pro", "gpt-4o"])
    body = r.json()
    baseline = next(m for m in body["models"] if m["is_baseline"])
    assert baseline["tokenizer_approximate"] is False
    assert body["baseline_model"] == baseline["model"]
    # Rows crossing the exact/approximate boundary are flagged not-comparable.
    for m in body["models"]:
        assert m["delta_comparable"] == (m["tokenizer_approximate"] == baseline["tokenizer_approximate"])
    assert any(m["delta_comparable"] is False for m in body["models"])


def test_compare_models_all_exact_no_mixing(client, tmp_path):
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hello world"}],
    }, models=["gpt-4o", "gpt-4", "llama-3.1-8b"])
    body = r.json()
    assert body["comparison_mixes_approximate"] is False
    assert body["approximate_models"] == []
    assert all(m["delta_comparable"] is True for m in body["models"])


def test_compare_models_all_approximate_falls_back_to_lightest(client, tmp_path):
    # Every model approximate => no exact baseline available; fall back to the
    # overall lightest without crashing, and don't flag mixing (no exact rows).
    r = _compare(client, tmp_path, {
        "messages": [{"role": "human", "content": "hello world from the agent"}],
    }, models=["claude-opus-4-8", "gemini-1.5-pro"])
    body = r.json()
    assert body["comparison_mixes_approximate"] is False
    assert body["baseline_model"] == body["models"][0]["model"]
    assert body["models"][0]["is_baseline"] is True
    assert all(m["delta_comparable"] is True for m in body["models"])


# --- compaction preview ----------------------------------------------------

def test_compaction_preview_requires_loaded_state(client):
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/compaction_preview", json={})
    assert r.status_code == 400


def test_compaction_preview_lists_candidates_oldest_first(client, tmp_path):
    # system + last-N kept; the middle messages are the eviction candidates,
    # listed oldest-first.
    load(client, tmp_path, {
        "model": "gpt-4o",
        "context_window_tokens": 1000,
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "human", "content": "first question here"},
            {"role": "ai", "content": "first answer here"},
            {"role": "human", "content": "second question here"},
            {"role": "ai", "content": "second answer here"},
            {"role": "human", "content": "latest question"},
            {"role": "ai", "content": "latest answer"},
        ],
    })
    r = client.post("/api/compaction_preview", json={"keep_last_n": 2, "threshold_pct": 80})
    assert r.status_code == 200
    body = r.json()
    # 7 messages, keep system (idx 0) + last 2 (idx 5,6) -> candidates 1..4.
    assert body["candidate_count"] == 4
    assert [p["index"] for p in body["plan"]] == [1, 2, 3, 4]
    assert all(p["fate"] == "summarize" for p in body["plan"])
    # cumulative_reclaimed is monotonically non-decreasing down the plan.
    reclaimed = [p["cumulative_reclaimed"] for p in body["plan"]]
    assert reclaimed == sorted(reclaimed)


def test_compaction_preview_triggered_and_recommended_set(client, tmp_path):
    # A conversation that overflows a tiny threshold: the preview should trigger
    # and recommend a prefix of the oldest candidates.
    msgs = [{"role": "system", "content": "sys"}]
    # ~100 tokens each x 8 ≈ 800 tokens, comfortably over the 500-token (50% of
    # 1000) threshold so the preview triggers with room for a recommended prefix.
    msgs += [{"role": "human", "content": "word " * 100} for _ in range(8)]
    msgs += [{"role": "ai", "content": "tail"}]
    load(client, tmp_path, {
        "model": "gpt-4o",
        "context_window_tokens": 1000,
        "messages": msgs,
    })
    r = client.post("/api/compaction_preview", json={"keep_last_n": 1, "threshold_pct": 50})
    body = r.json()
    assert body["triggered"] is True
    assert body["over_tokens"] > 0
    rec = body["recommended_drop_count"]
    assert rec is not None and rec >= 1
    # The first `rec` entries are flagged recommended; the rest are not, and the
    # rec-th entry is the first that brings usage back under the threshold.
    assert all(p["in_recommended_set"] for p in body["plan"][:rec])
    assert all(not p["in_recommended_set"] for p in body["plan"][rec:])
    assert body["plan"][rec - 1]["brings_under_threshold"] is True


def test_compaction_preview_not_triggered_when_under_threshold(client, tmp_path):
    load(client, tmp_path, {
        "model": "gpt-4o",
        "context_window_tokens": 1_000_000,
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "human", "content": "a short question"},
            {"role": "ai", "content": "a short answer"},
            {"role": "human", "content": "another"},
        ],
    })
    r = client.post("/api/compaction_preview", json={"keep_last_n": 1, "threshold_pct": 80})
    body = r.json()
    assert body["triggered"] is False
    assert body["over_tokens"] == 0
    # Already under -> recommended_drop_count is 0 (nothing needs to go).
    assert body["recommended_drop_count"] == 0


def test_compaction_preview_no_candidates_when_keep_covers_all(client, tmp_path):
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "human", "content": "hi"},
            {"role": "ai", "content": "hello"},
        ],
    })
    # keep_last_n large enough to cover every non-system message.
    r = client.post("/api/compaction_preview", json={"keep_last_n": 10})
    body = r.json()
    assert body["candidate_count"] == 0
    assert body["plan"] == []
    assert body["reclaimable_tokens"] == 0


# --- markdown export -------------------------------------------------------

def test_export_markdown_requires_loaded_state(client):
    # A fresh app with nothing loaded should 400 rather than render an empty file.
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/export_markdown", json={})
    assert r.status_code == 400


def test_export_markdown_renders_stats_and_transcript(client, tmp_path):
    load(client, tmp_path, {
        "model": "gpt-4o",
        "context_window_tokens": 1000,
        "tools": ["search"],
        "messages": [
            {"role": "system", "content": "You are a helpful agent."},
            {"role": "human", "content": "What is the capital of France?"},
            {"role": "ai", "content": "Paris."},
        ],
    })
    r = client.post("/api/export_markdown", json={})
    assert r.status_code == 200
    body = r.json()
    md = body["markdown"]
    assert body["filename"].startswith("context-gpt-4o-")
    assert body["filename"].endswith(".md")
    # Stats block + category table + transcript headings are present.
    assert md.startswith("# Context Window Transcript")
    assert "- **Model:** gpt-4o" in md
    assert "- **Context window:** 1,000 tokens" in md
    assert "## Token usage by category" in md
    assert "| System prompt |" in md
    assert "## Transcript" in md
    assert "Paris." in md
    assert "You are a helpful agent." in md


def test_export_markdown_truncates_long_messages(client, tmp_path):
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "x" * 5000}],
    })
    r = client.post("/api/export_markdown", json={"max_chars_per_message": 100})
    md = r.json()["markdown"]
    assert "truncated to 100 characters" in md
    assert "x" * 5000 not in md


def test_export_markdown_full_text_when_zero(client, tmp_path):
    long_text = "y" * 3000
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": long_text}],
    })
    r = client.post("/api/export_markdown", json={"max_chars_per_message": 0})
    md = r.json()["markdown"]
    assert long_text in md
    assert "truncated" not in md


def test_export_markdown_fence_survives_backticks_in_content(client, tmp_path):
    # A message that itself contains a ``` fence must not break out of its block.
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "ai", "content": "here is code:\n```py\nprint(1)\n```"}],
    })
    r = client.post("/api/export_markdown", json={})
    md = r.json()["markdown"]
    # The outer fence is longer than the inner ``` so the content is preserved.
    assert "````" in md
    assert "print(1)" in md


# --- gist export -----------------------------------------------------------

class _FakeResp:
    """Minimal stand-in for httpx.Response used to stub the Gist API."""
    def __init__(self, status_code, json_body):
        self.status_code = status_code
        self._json = json_body
        self.headers = {"content-type": "application/json"}
        self.reason_phrase = "OK" if status_code < 400 else "Error"

    def json(self):
        return self._json


def test_export_gist_requires_loaded_state(client, monkeypatch):
    monkeypatch.setattr(main, "GIST_TOKEN", "tok")
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/export_gist", json={})
    assert r.status_code == 400


def test_export_gist_unconfigured_returns_501(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "GIST_TOKEN", "")
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_gist", json={})
    assert r.status_code == 501
    assert "GIST_TOKEN" in r.json()["detail"]


def test_export_gist_summary_omits_message_bodies(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "GIST_TOKEN", "tok")
    captured = {}

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["url"] = url
        captured["payload"] = json
        captured["headers"] = headers
        return _FakeResp(201, {"html_url": "https://gist.github.com/abc", "id": "abc"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "SECRET-PROMPT-TEXT"}],
    })
    r = client.post("/api/export_gist", json={"mode": "summary"})
    assert r.status_code == 200
    body = r.json()
    assert body["url"] == "https://gist.github.com/abc"
    assert body["mode"] == "summary"
    # The token is sent as a Bearer header server-side, never echoed back.
    assert captured["headers"]["Authorization"] == "Bearer tok"
    # Sanitised summary must not carry the message body.
    files = captured["payload"]["files"]
    (content,) = (f["content"] for f in files.values())
    assert "SECRET-PROMPT-TEXT" not in content
    assert "Context Window Summary" in content
    assert captured["payload"]["public"] is False


def test_export_gist_full_uploads_state_json(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "GIST_TOKEN", "tok")
    captured = {}

    def fake_post(url, json=None, headers=None, timeout=None):
        captured["payload"] = json
        return _FakeResp(201, {"html_url": "https://gist.github.com/xyz", "id": "xyz"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "FULL-BODY-TEXT"}],
    })
    r = client.post("/api/export_gist", json={"mode": "full"})
    assert r.status_code == 200
    assert r.json()["filename"].endswith(".json")
    files = captured["payload"]["files"]
    (content,) = (f["content"] for f in files.values())
    # Raw state is uploaded verbatim, but the internal _loaded_path is stripped.
    assert "FULL-BODY-TEXT" in content
    assert "_loaded_path" not in content


def test_export_gist_rejects_bad_mode(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "GIST_TOKEN", "tok")
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_gist", json={"mode": "nonsense"})
    assert r.status_code == 400


def test_export_gist_surfaces_github_error(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "GIST_TOKEN", "tok")

    def fake_post(url, json=None, headers=None, timeout=None):
        return _FakeResp(422, {"message": "Validation Failed"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_gist", json={})
    assert r.status_code == 502
    assert "Validation Failed" in r.json()["detail"]


# --- notion export ---------------------------------------------------------

class _FakeNotionResp:
    """Stand-in for httpx.Response covering the Notion endpoints (which the
    upload helper calls ``.raise_for_status()`` on)."""
    def __init__(self, status_code, json_body):
        self.status_code = status_code
        self._json = json_body
        self.headers = {"content-type": "application/json"}
        self.reason_phrase = "OK" if status_code < 400 else "Error"

    def json(self):
        return self._json

    def raise_for_status(self):
        if self.status_code >= 400:
            import httpx
            raise httpx.HTTPStatusError("err", request=None, response=None)


def test_export_notion_requires_loaded_state(client, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "tok")
    monkeypatch.setattr(main, "NOTION_PARENT_PAGE_ID", "parent")
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/export_notion", json={})
    assert r.status_code == 400


def test_export_notion_unconfigured_returns_501(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "")
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_notion", json={})
    assert r.status_code == 501
    assert "NOTION_TOKEN" in r.json()["detail"]


def test_export_notion_requires_parent_page(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "tok")
    monkeypatch.setattr(main, "NOTION_PARENT_PAGE_ID", "")
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_notion", json={})
    assert r.status_code == 400
    assert "parent" in r.json()["detail"].lower()


def test_export_notion_creates_page_with_summary_table(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "tok")
    monkeypatch.setattr(main, "NOTION_PARENT_PAGE_ID", "parent-123")
    captured = {}

    def fake_post(url, json=None, headers=None, timeout=None, files=None):
        captured["url"] = url
        captured["payload"] = json
        captured["headers"] = headers
        return _FakeNotionResp(200, {"url": "https://notion.so/page-abc", "id": "abc"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hello there"}],
    })
    r = client.post("/api/export_notion", json={})
    assert r.status_code == 200
    body = r.json()
    assert body["url"] == "https://notion.so/page-abc"
    assert body["image_attached"] is False
    assert captured["url"] == "https://api.notion.com/v1/pages"
    # Token sent as Bearer header server-side, never echoed back.
    assert captured["headers"]["Authorization"] == "Bearer tok"
    assert captured["payload"]["parent"]["page_id"] == "parent-123"
    blocks = captured["payload"]["children"]
    table = [b for b in blocks if b["type"] == "table"]
    assert len(table) == 1
    rows = table[0]["table"]["children"]
    # Header row + one message row; header cells are Role/Tokens/Preview.
    header_cells = [c[0]["text"]["content"] for c in rows[0]["table_row"]["cells"]]
    assert header_cells == ["Role", "Tokens", "Preview"]
    assert rows[1]["table_row"]["cells"][0][0]["text"]["content"] == "human"


def test_export_notion_request_parent_overrides_default(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "tok")
    monkeypatch.setattr(main, "NOTION_PARENT_PAGE_ID", "default-parent")
    captured = {}

    def fake_post(url, json=None, headers=None, timeout=None, files=None):
        captured["payload"] = json
        return _FakeNotionResp(200, {"url": "https://notion.so/x", "id": "x"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_notion", json={"parent_page_id": "override-parent"})
    assert r.status_code == 200
    assert captured["payload"]["parent"]["page_id"] == "override-parent"


def test_export_notion_uploads_and_embeds_image(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "tok")
    monkeypatch.setattr(main, "NOTION_PARENT_PAGE_ID", "parent")
    calls = []

    def fake_post(url, json=None, headers=None, timeout=None, files=None):
        calls.append(url)
        if url == "https://api.notion.com/v1/file_uploads":
            return _FakeNotionResp(200, {
                "id": "fu-1",
                "upload_url": "https://api.notion.com/v1/file_uploads/fu-1/send",
            })
        if url.endswith("/send"):
            assert files is not None  # multipart upload of the PNG bytes
            return _FakeNotionResp(200, {"id": "fu-1", "status": "uploaded"})
        # page create
        fake_post.payload = json
        return _FakeNotionResp(200, {"url": "https://notion.so/p", "id": "p"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    # A 1x1 PNG as a data URL — the helper tolerates the prefix.
    png = ("data:image/png;base64,"
           "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
    r = client.post("/api/export_notion", json={"image_png_base64": png})
    assert r.status_code == 200
    assert r.json()["image_attached"] is True
    assert "https://api.notion.com/v1/file_uploads" in calls
    blocks = fake_post.payload["children"]
    img = [b for b in blocks if b["type"] == "image"]
    assert len(img) == 1
    assert img[0]["image"]["file_upload"]["id"] == "fu-1"


def test_export_notion_surfaces_api_error(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "NOTION_TOKEN", "tok")
    monkeypatch.setattr(main, "NOTION_PARENT_PAGE_ID", "parent")

    def fake_post(url, json=None, headers=None, timeout=None, files=None):
        return _FakeNotionResp(400, {"message": "body failed validation"})

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_notion", json={})
    assert r.status_code == 502
    assert "body failed validation" in r.json()["detail"]


# --- slack export ----------------------------------------------------------

class _FakeSlackResp:
    """Stand-in for httpx.Response from a Slack incoming webhook."""
    def __init__(self, status_code, text="ok"):
        self.status_code = status_code
        self.text = text


def test_export_slack_requires_loaded_state(client):
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/export_slack",
                    json={"webhook_url": "https://hooks.slack.com/services/T/B/X"})
    assert r.status_code == 400


def test_export_slack_rejects_non_slack_url(client, tmp_path):
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_slack", json={"webhook_url": "https://evil.example.com/x"})
    assert r.status_code == 400
    assert "hooks.slack.com" in r.json()["detail"]


def test_export_slack_posts_block_kit_with_top_messages(client, tmp_path, monkeypatch):
    captured = {}

    def fake_post(url, json=None, timeout=None):
        captured["url"] = url
        captured["payload"] = json
        return _FakeSlackResp(200, "ok")

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {
        "model": "qwen2.5",
        "context_window_tokens": 1000,
        "messages": [
            {"role": "system", "content": "short"},
            {"role": "tool", "tool_name": "web_search",
             "content": "a very long tool result " * 40},
            {"role": "human", "content": "hi"},
        ],
    })
    webhook = "https://hooks.slack.com/services/T000/B000/XXX"
    r = client.post("/api/export_slack", json={"webhook_url": webhook})
    assert r.status_code == 200
    assert r.json()["ok"] is True
    assert captured["url"] == webhook
    payload = captured["payload"]
    # Fallback text + a header, two sections and a context block.
    assert payload["text"].startswith(("🟢", "🟠", "🔴"))
    assert payload["blocks"][0]["type"] == "header"
    types = [b["type"] for b in payload["blocks"]]
    assert types == ["header", "section", "section", "context"]
    # The heaviest message (the long tool result) is named in the top list.
    top_text = payload["blocks"][2]["text"]["text"]
    assert "web_search" in top_text


def test_export_slack_surfaces_slack_error(client, tmp_path, monkeypatch):
    def fake_post(url, json=None, timeout=None):
        return _FakeSlackResp(404, "no_service")

    import httpx
    monkeypatch.setattr(httpx, "post", fake_post)
    load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "ai", "content": "hi"}]})
    r = client.post("/api/export_slack",
                    json={"webhook_url": "https://hooks.slack.com/services/T/B/X"})
    assert r.status_code == 502
    assert "no_service" in r.json()["detail"]


# --- message retry planner -------------------------------------------------

def test_retry_planner_no_state_returns_400(client):
    # Force-clear any state a previous test left loaded.
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/retry_planner", json={})
    assert r.status_code == 400


def test_retry_planner_minifies_pretty_json(client, tmp_path):
    # A pretty-printed JSON tool result should be rewritable via compact-json.
    pretty = json.dumps(
        {"results": [{"id": i, "name": "x" * 5} for i in range(40)]}, indent=2
    )
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [
            {"role": "human", "content": "search"},
            {"role": "tool", "tool_name": "search", "content": pretty},
        ],
    })
    r = client.post("/api/retry_planner", json={"min_tokens": 1, "top_n": 10})
    assert r.status_code == 200
    body = r.json()
    assert body["rewritable_count"] >= 1
    tool_row = next(m for m in body["messages"] if m["tool_name"] == "search")
    ids = {s["id"] for s in tool_row["suggestions"]}
    assert "compact-json" in ids
    assert tool_row["best_saved_tokens"] > 0
    assert body["total_saved_tokens"] >= tool_row["best_saved_tokens"]
    assert body["projected_used_tokens"] == body["used_tokens"] - body["total_saved_tokens"]


def test_retry_planner_dedupes_repeated_lines(client, tmp_path):
    repetitive = "\n".join(["WARN: retrying connection"] * 80)
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "tool", "tool_name": "log", "content": repetitive}],
    })
    r = client.post("/api/retry_planner", json={"min_tokens": 1})
    body = r.json()
    row = body["messages"][0]
    ids = {s["id"] for s in row["suggestions"]}
    assert "dedupe-lines" in ids


def test_retry_planner_skips_already_compact_messages(client, tmp_path):
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hello there friend"}],
    })
    r = client.post("/api/retry_planner", json={"min_tokens": 1})
    body = r.json()
    assert body["rewritable_count"] == 0
    assert body["total_saved_tokens"] == 0


def test_retry_planner_respects_min_tokens_floor(client, tmp_path):
    load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [{"role": "tool", "content": json.dumps({"a": 1}, indent=2)}],
    })
    r = client.post("/api/retry_planner", json={"min_tokens": 100000})
    body = r.json()
    assert body["analyzed_count"] == 0
    assert body["messages"] == []


# --- branch comparison ------------------------------------------------------

def _branches(client, tmp_path, state_a, state_b, **body):
    pa = tmp_path / "branch_a.json"
    pb = tmp_path / "branch_b.json"
    pa.write_text(json.dumps(state_a))
    pb.write_text(json.dumps(state_b))
    return client.post("/api/branch_compare",
                       json={"path_a": str(pa), "path_b": str(pb), **body})


def _common_prefix():
    return [
        {"role": "system", "content": "You are helpful."},
        {"role": "human", "content": "What is the capital of France?"},
    ]


def test_branch_compare_finds_fork_point(client, tmp_path):
    pre = _common_prefix()
    a = {"model": "gpt-4o", "messages": pre + [{"role": "ai", "content": "Paris."}]}
    b = {"model": "gpt-4o", "messages": pre + [
        {"role": "ai", "content": "The capital of France is Paris, a city on the Seine."}]}
    r = _branches(client, tmp_path, a, b)
    assert r.status_code == 200
    body = r.json()
    # Two shared messages, fork at index 2.
    assert body["shared_prefix_count"] == 2
    assert body["divergence_index"] == 2
    assert body["fully_shared"] is False
    assert body["a"]["divergent_message_count"] == 1
    assert body["b"]["divergent_message_count"] == 1
    # B's answer is longer, so it spends more tokens after the fork.
    assert body["divergent_token_delta"] > 0


def test_branch_compare_identical_branches(client, tmp_path):
    s = {"model": "gpt-4o", "messages": _common_prefix() + [{"role": "ai", "content": "Paris."}]}
    r = _branches(client, tmp_path, s, dict(s))
    body = r.json()
    assert body["fully_shared"] is True
    assert body["divergence_index"] == 3
    assert body["divergent_token_delta"] == 0
    assert body["a"]["divergent_tokens"] == 0


def test_branch_compare_immediate_divergence(client, tmp_path):
    a = {"model": "gpt-4o", "messages": [{"role": "human", "content": "alpha"}]}
    b = {"model": "gpt-4o", "messages": [{"role": "human", "content": "beta"}]}
    body = _branches(client, tmp_path, a, b).json()
    assert body["shared_prefix_count"] == 0
    assert body["shared_tokens"] == 0
    assert body["a"]["divergent_message_count"] == 1


def test_branch_compare_shared_tokens_counted(client, tmp_path):
    pre = _common_prefix()
    a = {"model": "gpt-4o", "messages": pre + [{"role": "ai", "content": "x"}]}
    b = {"model": "gpt-4o", "messages": pre + [{"role": "ai", "content": "y"}]}
    body = _branches(client, tmp_path, a, b).json()
    assert body["shared_tokens"] > 0
    # Shared category totals only cover the prefix (system + human), no ai turn.
    assert "ai" not in body["shared_totals_by_category"]


def test_branch_compare_content_inputs(client, tmp_path):
    pre = _common_prefix()
    a = {"model": "gpt-4o", "messages": pre + [{"role": "ai", "content": "Paris."}]}
    b = {"model": "gpt-4o", "messages": pre + [{"role": "ai", "content": "Lyon? No, Paris."}]}
    r = client.post("/api/branch_compare", json={
        "content_a": json.dumps(a), "content_b": json.dumps(b)})
    assert r.status_code == 200
    assert r.json()["divergence_index"] == 2


def test_branch_compare_requires_input(client):
    r = client.post("/api/branch_compare", json={})
    assert r.status_code == 400


# --- /api/range_compare: compare two spans of the loaded conversation --------

def _load_six(client, tmp_path):
    """Load a 6-message conversation with distinct, growing message sizes."""
    return load(client, tmp_path, {
        "model": "gpt-4o",
        "context_window_tokens": 1000,
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "human", "content": "word " * 10},
            {"role": "ai", "content": "word " * 20},
            {"role": "human", "content": "word " * 30},
            {"role": "ai", "content": "word " * 40},
            {"role": "human", "content": "word " * 50},
        ],
    })


def test_range_compare_requires_loaded_state(client):
    main._SESSIONS[main.DEFAULT_SESSION_ID] = main.Session(id=main.DEFAULT_SESSION_ID)
    r = client.post("/api/range_compare",
                    json={"a_start": 0, "a_end": 0, "b_start": 1, "b_end": 1})
    assert r.status_code == 400


def test_range_compare_basic_breakdown(client, tmp_path):
    _load_six(client, tmp_path)
    r = client.post("/api/range_compare",
                    json={"a_start": 0, "a_end": 2, "b_start": 3, "b_end": 5})
    assert r.status_code == 200
    body = r.json()
    assert body["total_messages"] == 6
    assert body["a"]["message_count"] == 3
    assert body["b"]["message_count"] == 3
    assert [m["index"] for m in body["a"]["messages"]] == [0, 1, 2]
    assert [m["index"] for m in body["b"]["messages"]] == [3, 4, 5]
    # Per-range token sums equal the sum of their messages.
    assert body["a"]["token_sum"] == sum(m["tokens"] for m in body["a"]["messages"])
    assert body["b"]["token_sum"] == sum(m["tokens"] for m in body["b"]["messages"])
    # The later span is heavier (bigger messages), so the delta is positive.
    assert body["token_delta"] == body["b"]["token_sum"] - body["a"]["token_sum"]
    assert body["token_delta"] > 0
    # Both ranges cover the whole conversation, so their sums add to used_tokens.
    assert body["a"]["token_sum"] + body["b"]["token_sum"] == body["used_tokens"]
    assert body["overlap_count"] == 0


def test_range_compare_detects_overlap(client, tmp_path):
    _load_six(client, tmp_path)
    r = client.post("/api/range_compare",
                    json={"a_start": 0, "a_end": 3, "b_start": 2, "b_end": 5})
    body = r.json()
    # Indices 2 and 3 are shared between the two spans.
    assert body["overlap_count"] == 2


def test_range_compare_clamps_and_swaps_bounds(client, tmp_path):
    _load_six(client, tmp_path)
    # Inverted A (end < start) and an out-of-range B end get normalized.
    r = client.post("/api/range_compare",
                    json={"a_start": 4, "a_end": 1, "b_start": 5, "b_end": 99})
    assert r.status_code == 200
    body = r.json()
    assert (body["a"]["start"], body["a"]["end"]) == (1, 4)
    assert (body["b"]["start"], body["b"]["end"]) == (5, 5)


def test_range_compare_category_delta(client, tmp_path):
    _load_six(client, tmp_path)
    # Range A is the lone system message; Range B is a human turn.
    r = client.post("/api/range_compare",
                    json={"a_start": 0, "a_end": 0, "b_start": 1, "b_end": 1})
    body = r.json()
    assert body["a"]["totals_by_category"] == {"system": body["a"]["token_sum"]}
    assert "human" in body["b"]["totals_by_category"]
    # delta_by_category spans the union of both ranges' categories.
    assert set(body["delta_by_category"]) == {"system", "human"}
    assert body["delta_by_category"]["system"] == -body["a"]["token_sum"]


# --- multi-session isolation ----------------------------------------------

def _state_with(model, n_words):
    return {"model": model,
            "messages": [{"role": "human", "content": "word " * n_words}]}


def test_two_sessions_do_not_clobber(client, tmp_path):
    """Loading different files under two session ids keeps each drill-down isolated."""
    fa = tmp_path / "a.json"
    fb = tmp_path / "b.json"
    fa.write_text(json.dumps(_state_with("gpt-4o", 10)))
    fb.write_text(json.dumps(_state_with("gpt-4o", 200)))

    ra = client.post("/api/load", json={"path": str(fa)},
                     headers={"X-Session-Id": "sess-a"})
    rb = client.post("/api/load", json={"path": str(fb)},
                     headers={"X-Session-Id": "sess-b"})
    assert ra.status_code == 200 and rb.status_code == 200
    used_a = ra.json()["used_tokens"]
    used_b = rb.json()["used_tokens"]
    assert used_b > used_a  # b is the bigger conversation

    # Each session's CSV export reflects its own loaded state, not the last load.
    ca = client.get("/api/export_csv", headers={"X-Session-Id": "sess-a"})
    cb = client.get("/api/export_csv", headers={"X-Session-Id": "sess-b"})
    assert str(used_a) in ca.text
    assert str(used_b) in cb.text
    assert ca.text != cb.text


def test_default_session_used_without_header(client, tmp_path):
    """Header-less requests share the single default session (legacy behaviour)."""
    load(client, tmp_path, _state_with("gpt-4o", 5))
    h = client.get("/api/health").json()
    assert h["session_id"] == "default"
    assert h["state_loaded"] is True


def test_create_list_delete_session(client, tmp_path):
    sid = client.post("/api/session").json()["session_id"]
    assert sid and sid != "default"
    # The new session shows up in the listing.
    listing = client.get("/api/sessions").json()
    assert any(s["session_id"] == sid for s in listing["sessions"])
    # Load into it, then delete it.
    load_resp = client.post(
        "/api/load",
        json={"path": write_state(tmp_path, _state_with("gpt-4o", 3))},
        headers={"X-Session-Id": sid},
    )
    assert load_resp.status_code == 200
    d = client.delete(f"/api/session/{sid}")
    assert d.json()["deleted"] is True
    # A drill-down against the now-deleted (auto-recreated, empty) session 400s.
    r = client.get("/api/export_csv", headers={"X-Session-Id": sid})
    assert r.status_code == 400


def test_default_session_cannot_be_deleted_only_cleared(client, tmp_path):
    load(client, tmp_path, _state_with("gpt-4o", 5))
    d = client.delete("/api/session/default")
    assert d.json() == {"deleted": False, "cleared": True, "session_id": "default"}
    # After clearing, the default session has no state.
    assert client.get("/api/health").json()["state_loaded"] is False


def test_session_via_query_param_for_streaming(client, tmp_path):
    """load_stream takes the session as a query param (EventSource can't set headers)."""
    p = write_state(tmp_path, _state_with("gpt-4o", 8))
    r = client.get("/api/load_stream", params={"path": p, "session": "stream-sess"})
    assert r.status_code == 200
    # Drill-down under the same session id sees the streamed state.
    h = client.get("/api/health", headers={"X-Session-Id": "stream-sess"}).json()
    assert h["state_loaded"] is True


# --- partial retokenization -----------------------------------------------
#
# `partial_retokenize` must always return exactly what a full re-encode would
# (the reconstruction guard enforces this), while reusing the unchanged head and
# tail tokens whenever the edit is local. These exercise both the correctness
# contract and the reuse payoff, plus the `/api/retokenize` endpoint that drives
# in-place message edits.

def _cl100k():
    """The exact cl100k tokenizer, resolved the way a gpt-4 state would."""
    return main.resolve_tokenizer("gpt-4")


def _assert_matches_full(tok, old_text, new_text):
    old_ids = list(tok.encode(old_text))
    new_ids, stats = main.partial_retokenize(old_text, old_ids, new_text, tok)
    assert new_ids == list(tok.encode(new_text)), (old_text, new_text)
    assert stats["total"] == len(new_ids)
    assert stats["reused"] + stats["retokenized"] == len(new_ids)
    return new_ids, stats


def test_partial_retok_matches_full_for_varied_edits():
    tok = _cl100k()
    base = "The quick brown fox jumps over the lazy dog near the river bank today."
    edits = [
        base,                                                   # no change
        "The quick brown fox jumps over the lazy cat near the river bank today.",
        "A quick brown fox jumps over the lazy dog near the river bank today.",
        "The quick brown fox jumps over the lazy dog near the river bank tonight.",
        "The quick brown fox jumps over the lazy dog.",         # truncation
        base + " And then it rained for hours and hours.",      # append
        "Completely different sentence with no overlap whatsoever.",
        "",                                                     # empty
    ]
    for new in edits:
        _assert_matches_full(tok, base, new)


def test_partial_retok_reuses_tokens_on_local_edit():
    tok = _cl100k()
    # A long, repetitive body so head and tail are many tokens; change one word
    # in the middle and most tokens should be carried over verbatim.
    body = ("alpha beta gamma delta epsilon zeta eta theta " * 20)
    old = body + "MIDDLE" + body
    new = body + "CENTER" + body
    new_ids, stats = _assert_matches_full(tok, old, new)
    assert not stats["fell_back"]
    # The vast majority of tokens are untouched by a single-word middle edit.
    assert stats["reused"] > 0.8 * len(new_ids)


def test_partial_retok_falls_back_cleanly_on_total_change():
    tok = _cl100k()
    new_ids, stats = main.partial_retokenize(
        "hello world", list(tok.encode("hello world")),
        "xyzzy plugh frobnicate", tok)
    assert new_ids == list(tok.encode("xyzzy plugh frobnicate"))
    # No meaningful overlap -> reported as a full re-encode.
    assert stats["fell_back"] or stats["reused"] == 0


def test_build_summary_counts_partial_retok_on_reload(client, tmp_path):
    """Editing one message between loads re-encodes only its changed span."""
    state = {"model": "gpt-4",
             "messages": [{"role": "human", "content": "word " * 200}]}
    r1 = load(client, tmp_path, state)
    assert r1.status_code == 200
    # Edit the tail of the single message and reload the same session.
    state["messages"][0]["content"] = "word " * 199 + "changed"
    r2 = load(client, tmp_path, state)
    body = r2.json()
    assert body["partial_retokenized_messages"] == 1
    assert body["partial_reused_tokens"] > 0
    # Count still matches a from-scratch encode of the edited text.
    tok = _cl100k()
    expected = len(tok.encode("word " * 199 + "changed"))
    assert body["messages"][0]["tokens"] == expected


def test_partial_retok_snapshots_isolated_across_sessions(client, tmp_path):
    """Two sessions on the same model don't share partial-retok snapshots.

    Before per-session snapshots, session A's last build seeded a process-global
    keyed only by tokenizer name; session B (same model) would then diff its first
    load against A's unrelated text — never a clean partial re-encode, and the
    reported stats leaked across clients. A first load in a fresh session must
    report no partial retokenization regardless of what another session did.
    """
    # Session A loads, edits, reloads -> seeds its own snapshot.
    state_a = {"model": "gpt-4",
               "messages": [{"role": "human", "content": "alpha " * 200}]}
    fa = tmp_path / "a.json"
    fa.write_text(json.dumps(state_a))
    client.post("/api/load", json={"path": str(fa)},
                headers={"X-Session-Id": "iso-a"})
    state_a["messages"][0]["content"] = "alpha " * 199 + "changed"
    fa.write_text(json.dumps(state_a))
    ra = client.post("/api/load", json={"path": str(fa)},
                     headers={"X-Session-Id": "iso-a"})
    assert ra.json()["partial_retokenized_messages"] == 1

    # Session B's *first* load of unrelated text must not partial-retokenize
    # against A's snapshot, and its count must still be exact.
    state_b = {"model": "gpt-4",
               "messages": [{"role": "human", "content": "beta " * 200}]}
    fb = tmp_path / "b.json"
    fb.write_text(json.dumps(state_b))
    rb = client.post("/api/load", json={"path": str(fb)},
                     headers={"X-Session-Id": "iso-b"})
    body = rb.json()
    assert body["partial_retokenized_messages"] == 0
    assert body["partial_reused_tokens"] == 0
    tok = _cl100k()
    assert body["messages"][0]["tokens"] == len(tok.encode("beta " * 200))


def test_retokenize_endpoint_updates_message_and_totals(client, tmp_path):
    base = "the quick brown fox jumps over the lazy dog. " * 20
    load(client, tmp_path, {"model": "gpt-4", "messages": [
        {"role": "human", "content": base},
        {"role": "ai", "content": "a steady reply"},
    ]})
    before = client.get("/api/message/1").json()["tokens"]
    # A single localized edit leaves a long common prefix *and* suffix, so
    # partial retokenization can reuse the surrounding ids (changing a word that
    # repeats throughout would force a full re-encode with zero reuse).
    new_text = base.replace("lazy dog", "sleepy cat", 1)
    r = client.post("/api/retokenize",
                    json={"index": 0, "new_text": new_text})
    assert r.status_code == 200
    body = r.json()
    tok = _cl100k()
    assert body["tokens"] == len(tok.encode(new_text))
    assert body["partial"] is True
    assert body["reused_tokens"] > 0
    # The downstream message's start offset shifts with the edited total.
    msgs = client.get("/api/message/1").json()
    assert msgs["tokens"] == before  # unchanged message keeps its own count
    assert msgs["start"] == body["tokens"]  # second message starts after the first


def test_retokenize_requires_loaded_state(client):
    client.delete("/api/session/default")
    r = client.post("/api/retokenize", json={"index": 0, "new_text": "x"})
    assert r.status_code == 400


def test_retokenize_index_out_of_range(client, tmp_path):
    load(client, tmp_path, {"model": "gpt-4",
                            "messages": [{"role": "human", "content": "hi"}]})
    r = client.post("/api/retokenize", json={"index": 9, "new_text": "x"})
    assert r.status_code == 404


# --- system-prompt diff (in /api/diff) -------------------------------------

def _diff(client, tmp_path, state_a, state_b):
    return client.post("/api/diff", json={
        "path_a": write_state(tmp_path / "a", state_a),
        "path_b": write_state(tmp_path / "b", state_b),
    }).json()


def test_system_prompt_diff_present_and_word_level(client, tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    a = {"model": "gpt-4", "messages": [
        {"role": "system", "content": "Keep the report under 500 words."},
        {"role": "human", "content": "go"}]}
    b = {"model": "gpt-4", "messages": [
        {"role": "system", "content": "Keep the report under 300 words and cite sources."},
        {"role": "human", "content": "go"}]}
    spd = _diff(client, tmp_path, a, b)["system_prompt_diff"]
    assert spd["changed"] is True
    # Reassembling non-deleted segments yields B; non-inserted yields A.
    rebuilt_b = "".join(s["text"] for s in spd["segments"] if s["type"] != "delete")
    rebuilt_a = "".join(s["text"] for s in spd["segments"] if s["type"] != "insert")
    assert rebuilt_b == "Keep the report under 300 words and cite sources."
    assert rebuilt_a == "Keep the report under 500 words."
    # "500" was unchanged-context but the word itself changed, so there is an
    # insert carrying a positive token cost.
    assert spd["added_tokens"] > 0
    assert spd["net_token_delta"] == spd["tokens_b"] - spd["tokens_a"]
    assert all(s["tokens"] == 0 for s in spd["segments"] if s["type"] == "equal")


def test_system_prompt_diff_identical(client, tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    s = {"model": "gpt-4", "messages": [
        {"role": "system", "content": "You are helpful."},
        {"role": "human", "content": "hi"}]}
    spd = _diff(client, tmp_path, s, dict(s))["system_prompt_diff"]
    assert spd["changed"] is False
    assert spd["added_tokens"] == 0 and spd["removed_tokens"] == 0
    assert spd["net_token_delta"] == 0


def test_system_prompt_diff_multipart_joined(client, tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    a = {"model": "gpt-4", "messages": [
        {"role": "system", "content": "Persona."},
        {"role": "system", "content": "Tools rules."},
        {"role": "human", "content": "hi"}]}
    b = {"model": "gpt-4", "messages": [
        {"role": "human", "content": "hi"}]}
    spd = _diff(client, tmp_path, a, b)["system_prompt_diff"]
    # All of A's system text is removed; B has none.
    assert spd["tokens_b"] == 0
    assert spd["removed_tokens"] > 0
    assert spd["net_token_delta"] < 0


def test_metrics_empty_is_prometheus_text(client):
    """With no state loaded, /metrics still exposes the active-sessions gauge."""
    r = client.get("/metrics")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/plain")
    body = r.text
    assert "# HELP context_window_active_sessions" in body
    assert "# TYPE context_window_active_sessions gauge" in body
    assert "context_window_active_sessions " in body


def test_metrics_reports_loaded_session(client, tmp_path):
    """A loaded session emits total_tokens, fill_pct, and per-role message counts."""
    sid = "metrics-test"
    state = {"model": "gpt-4o", "context_window_tokens": 1000, "messages": [
        {"role": "system", "content": "You are helpful."},
        {"role": "human", "content": "hello there"},
        {"role": "ai", "content": "hi"}]}
    path = write_state(tmp_path, state)
    r = client.post("/api/load", json={"path": path}, headers={"X-Session-Id": sid})
    assert r.status_code == 200

    body = client.get("/metrics").text
    assert 'context_window_total_tokens{session="' + sid + '",model="gpt-4o"}' in body
    assert 'context_window_size_tokens{session="' + sid + '",model="gpt-4o"} 1000' in body
    assert 'context_window_fill_pct{session="' + sid + '",model="gpt-4o"}' in body
    # One message each for system / human / ai categories.
    assert 'context_window_messages{session="' + sid + '",model="gpt-4o",role="system"} 1' in body
    assert 'context_window_messages{session="' + sid + '",model="gpt-4o",role="human"} 1' in body
    assert 'context_window_messages{session="' + sid + '",model="gpt-4o",role="ai"} 1' in body


# --- File as bug (Linear / Jira ticket export) -----------------------------

def _bug_state():
    return {"model": "gpt-4o", "context_window_tokens": 1000, "messages": [
        {"role": "system", "content": "You are helpful."},
        {"role": "human", "content": "hello there how are you"},
        {"role": "ai", "content": "I am fine"}]}


def test_file_as_bug_requires_loaded_state(client):
    r = client.post("/api/file_as_bug", json={"index": 0},
                    headers={"X-Session-Id": "fb-empty"})
    assert r.status_code == 400


def test_file_as_bug_builds_title_and_body(client, tmp_path):
    load(client, tmp_path, _bug_state())
    r = client.post("/api/file_as_bug", json={"index": 1})
    assert r.status_code == 200
    body = r.json()
    # Title carries the message index, role, token count and model.
    assert "#1" in body["title"]
    assert "human" in body["title"]
    assert "gpt-4o" in body["title"]
    # Body carries the message text plus token-count and context-fill stats.
    assert "hello there how are you" in body["body"]
    assert "Tokens in this message" in body["body"]
    assert "Context fill at this point" in body["body"]


def test_file_as_bug_index_out_of_range(client, tmp_path):
    load(client, tmp_path, _bug_state())
    r = client.post("/api/file_as_bug", json={"index": 99})
    assert r.status_code == 404


def test_file_as_bug_no_tracker_configured(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "LINEAR_WORKSPACE", "")
    monkeypatch.setattr(main, "LINEAR_NEW_ISSUE_URL", "")
    monkeypatch.setattr(main, "JIRA_SITE", "")
    monkeypatch.setattr(main, "JIRA_NEW_ISSUE_URL", "")
    load(client, tmp_path, _bug_state())
    r = client.post("/api/file_as_bug", json={"index": 0})
    body = r.json()
    assert body["urls"] == {}
    assert body["configured"] == {"linear": False, "jira": False}


def test_file_as_bug_linear_and_jira_urls(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "LINEAR_WORKSPACE", "acme")
    monkeypatch.setattr(main, "LINEAR_TEAM", "ENG")
    monkeypatch.setattr(main, "LINEAR_NEW_ISSUE_URL", "")
    monkeypatch.setattr(main, "JIRA_SITE", "acme")
    monkeypatch.setattr(main, "JIRA_PROJECT_ID", "10001")
    monkeypatch.setattr(main, "JIRA_ISSUETYPE_ID", "10004")
    monkeypatch.setattr(main, "JIRA_NEW_ISSUE_URL", "")
    load(client, tmp_path, _bug_state())
    r = client.post("/api/file_as_bug", json={"index": 1})
    body = r.json()
    assert body["configured"] == {"linear": True, "jira": True}
    lin = body["urls"]["linear"]
    assert lin.startswith("https://linear.app/acme/team/ENG/new?")
    assert "title=" in lin and "description=" in lin
    jira = body["urls"]["jira"]
    assert jira.startswith(
        "https://acme.atlassian.net/secure/CreateIssueDetails!init.jspa?")
    assert "pid=10001" in jira and "issuetype=10004" in jira
    assert "summary=" in jira and "description=" in jira


# ---- Multi-viewer: per-session isolation + keep-alive --------------------------

def _two_state_files(tmp_path):
    a = tmp_path / "a.json"
    b = tmp_path / "b.json"
    a.write_text(json.dumps({"model": "gpt-4o", "context_window_tokens": 1000,
                             "messages": [{"role": "human", "content": "alpha"}]}))
    b.write_text(json.dumps({"model": "qwen2.5", "context_window_tokens": 2000,
                             "messages": [{"role": "human", "content": "beta beta"},
                                          {"role": "ai", "content": "gamma"}]}))
    return str(a), str(b)


def test_two_sessions_do_not_clobber_each_other(client, tmp_path):
    a, b = _two_state_files(tmp_path)
    ra = client.post("/api/load", json={"path": a}, headers={"X-Session-Id": "s-a"})
    rb = client.post("/api/load", json={"path": b}, headers={"X-Session-Id": "s-b"})
    assert ra.status_code == 200 and rb.status_code == 200
    assert ra.json()["model"] == "gpt-4o"
    assert rb.json()["model"] == "qwen2.5"
    # Each session sees only its own message count via per-session drill-down.
    m_a = client.get("/api/message/0", headers={"X-Session-Id": "s-a"}).json()
    m_b = client.get("/api/message/0", headers={"X-Session-Id": "s-b"}).json()
    assert "alpha" in m_a["text"]
    assert "beta" in m_b["text"]
    # Session b has a second message; session a does not.
    assert client.get("/api/message/1", headers={"X-Session-Id": "s-b"}).status_code == 200
    assert client.get("/api/message/1", headers={"X-Session-Id": "s-a"}).status_code == 404


def test_deleting_one_session_leaves_the_other_intact(client, tmp_path):
    a, b = _two_state_files(tmp_path)
    client.post("/api/load", json={"path": a}, headers={"X-Session-Id": "s-a"})
    client.post("/api/load", json={"path": b}, headers={"X-Session-Id": "s-b"})
    d = client.delete("/api/session/s-a")
    assert d.status_code == 200 and d.json()["deleted"] is True
    # b still resolves and is loaded; a is gone (recreated empty on next touch).
    assert client.get("/api/session/ping", headers={"X-Session-Id": "s-b"}).json()["state_loaded"] is True
    assert client.get("/api/message/0", headers={"X-Session-Id": "s-b"}).status_code == 200


def test_session_ping_reports_load_state_and_recreates_evicted(client, tmp_path):
    a, _ = _two_state_files(tmp_path)
    # Unknown id: ping creates it empty.
    p0 = client.get("/api/session/ping", headers={"X-Session-Id": "s-ping"})
    assert p0.status_code == 200
    assert p0.json()["state_loaded"] is False
    # After loading, ping reports state_loaded.
    client.post("/api/load", json={"path": a}, headers={"X-Session-Id": "s-ping"})
    p1 = client.get("/api/session/ping", headers={"X-Session-Id": "s-ping"})
    assert p1.json()["state_loaded"] is True and p1.json()["message_count"] == 1
    # Simulate eviction: deleting then pinging recreates an empty session, which is
    # how the frontend detects it must reload its source.
    client.delete("/api/session/s-ping")
    p2 = client.get("/api/session/ping", headers={"X-Session-Id": "s-ping"})
    assert p2.json()["state_loaded"] is False


# --- file access scope (ALLOWED_PATHS) ------------------------------------

from pathlib import Path as _Path

_PROJECT_ROOT = _Path(main.__file__).resolve().parent.parent  # context_window/


def test_default_allowlist_is_project_root_not_workspace():
    """Out of the box the loader is scoped to the context_window project dir,
    not the fable5 workspace parent (CRITIQUE_SPEC_3: least privilege)."""
    # The fixture appends tmp_path; the project root is the standing default.
    assert _PROJECT_ROOT in main._ALLOWED_PATHS
    assert _PROJECT_ROOT.parent not in main._ALLOWED_PATHS


def test_sibling_project_path_rejected_under_default_allowlist(client):
    """A path inside a sibling project (../<other>/report.json) is a 403 under
    the default allowlist — it is outside the context_window tree."""
    sibling = str(_PROJECT_ROOT.parent / "key_manager" / "report.json")
    r = client.post("/api/load", json={"path": sibling})
    assert r.status_code == 403


def test_project_local_sample_state_is_allowed(client):
    """The project's own sample_state.json resolves within the default scope.

    It loads (200) when present; a missing file is a 4xx that is *not* the 403
    scope rejection — i.e. it passed the allowlist check."""
    sample = _PROJECT_ROOT / "sample_state.json"
    r = client.post("/api/load", json={"path": str(sample)})
    if sample.exists():
        assert r.status_code == 200
    else:
        assert r.status_code != 403


def test_explicit_allowed_paths_opt_in_widens_scope(client):
    """Adding the workspace root to ALLOWED_PATHS restores the broad behaviour
    (explicit opt-in), proving the default is the only thing that narrowed."""
    workspace = _PROJECT_ROOT.parent
    main._ALLOWED_PATHS.append(workspace)
    try:
        sibling = str(workspace / "key_manager" / "report.json")
        # Now inside an allowed tree, so it is no longer a scope rejection.
        r = client.post("/api/load", json={"path": sibling})
        assert r.status_code != 403
    finally:
        main._ALLOWED_PATHS.remove(workspace)


# --- state.json schema contract (improvement 1) -------------------------------

FIXTURES = main.FIXTURE_DIR


@pytest.mark.parametrize(
    "fixture,expected_version",
    [
        # Every supported version gets a checked-in fixture that must keep loading.
        ("state-v0-unversioned.json", main.ASSUMED_SCHEMA_VERSION),
        ("state-v1.json", 1),
    ],
)
def test_every_supported_version_fixture_loads(client, fixture, expected_version):
    r = client.post("/api/load", json={"path": str(FIXTURES / fixture)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["schema_version"] == expected_version
    assert body["message_count"] > 0
    assert body["used_tokens"] > 0


def test_schema_json_is_checked_in_and_parses():
    schema = main.load_schema(1)
    assert schema is not None
    assert schema["properties"]["schema_version"]["type"] == "integer"


def test_missing_schema_version_is_read_as_v1(client, tmp_path):
    r = load(client, tmp_path, {"model": "gpt-4o", "messages": [{"role": "human", "content": "hi"}]})
    assert r.status_code == 200
    assert r.json()["schema_version"] == main.ASSUMED_SCHEMA_VERSION


def test_future_schema_version_is_refused_with_an_actionable_message(client, tmp_path):
    r = load(client, tmp_path, {
        "schema_version": main.MAX_SCHEMA_VERSION + 1,
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hi"}],
    })
    assert r.status_code == 400
    detail = r.json()["detail"]
    # Names both sides and which one to upgrade -- not a blank render.
    assert f"v{main.MAX_SCHEMA_VERSION + 1}" in detail
    assert f"v{main.MAX_SCHEMA_VERSION}" in detail
    assert "upgrade the Context Visualizer" in detail


def test_too_old_schema_version_tells_the_user_to_upgrade_the_skill(client, tmp_path, monkeypatch):
    # Simulate a viewer that has dropped v1 support.
    monkeypatch.setattr(main, "MIN_SCHEMA_VERSION", 2)
    monkeypatch.setattr(main, "MAX_SCHEMA_VERSION", 2)
    r = load(client, tmp_path, {
        "schema_version": 1,
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hi"}],
    })
    assert r.status_code == 400
    detail = r.json()["detail"]
    assert "langgraph-cv" in detail and "upgrade the skill" in detail


def test_non_numeric_schema_version_is_rejected(client, tmp_path):
    r = load(client, tmp_path, {
        "schema_version": "one",
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hi"}],
    })
    assert r.status_code == 400
    assert "schema_version" in r.json()["detail"]


def test_schema_version_check_also_guards_the_streaming_loader(client, tmp_path):
    path = write_state(tmp_path, {
        "schema_version": main.MAX_SCHEMA_VERSION + 1,
        "model": "gpt-4o",
        "messages": [{"role": "human", "content": "hi"}],
    })
    with client.stream("GET", f"/api/load_stream?path={path}") as r:
        body = r.read().decode()
    assert '"type": "error"' in body
    assert "upgrade the Context Visualizer" in body


def test_exporter_writes_the_current_schema_version(tmp_path):
    import sys

    sys.path.insert(0, str(main._PROJECT_DIR))
    import cv_export

    out = tmp_path / "exported.json"
    state = cv_export.export_state(
        [{"role": "human", "content": "hello world"}], out, model="gpt-4o",
    )
    assert state["schema_version"] == main.CURRENT_SCHEMA_VERSION
    assert main.MIN_SCHEMA_VERSION <= state["schema_version"] <= main.MAX_SCHEMA_VERSION


# --- local path confinement (improvement 2) -----------------------------------

def test_local_path_loading_is_disabled_by_default(client, tmp_path, monkeypatch):
    """The default configuration cannot read *any* file off the filesystem."""
    monkeypatch.setattr(main, "ALLOW_LOCAL_PATHS", False)
    state = {"model": "gpt-4o", "messages": [{"role": "human", "content": "hi"}]}
    inside = tmp_path / "state.json"
    inside.write_text(json.dumps(state))
    r = client.post("/api/load", json={"path": str(inside)})
    assert r.status_code == 403
    assert "Upload" in r.json()["detail"]


def test_upload_still_works_when_local_paths_are_disabled(client, monkeypatch):
    monkeypatch.setattr(main, "ALLOW_LOCAL_PATHS", False)
    state = {"model": "gpt-4o", "messages": [{"role": "human", "content": "hi"}]}
    r = client.post("/api/load_content", json={"text": json.dumps(state)})
    assert r.status_code == 200
    assert r.json()["message_count"] == 1


def test_health_advertises_whether_local_paths_are_enabled(client, monkeypatch):
    monkeypatch.setattr(main, "ALLOW_LOCAL_PATHS", False)
    assert client.get("/api/health").json()["local_paths_enabled"] is False
    monkeypatch.setattr(main, "ALLOW_LOCAL_PATHS", True)
    assert client.get("/api/health").json()["local_paths_enabled"] is True


def test_dotdot_traversal_out_of_the_root_is_refused(client, tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "secret.json"
    outside.write_text(json.dumps({"model": "x", "messages": []}))
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    escape = root / ".." / "secret.json"
    r = client.post("/api/load", json={"path": str(escape)})
    assert r.status_code == 403
    assert "not within allowed" in r.json()["detail"]


def test_absolute_path_outside_the_root_is_refused(client, tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    r = client.post("/api/load", json={"path": "/etc/passwd"})
    assert r.status_code == 403


def test_symlink_inside_the_root_pointing_out_is_refused(client, tmp_path, monkeypatch):
    """A symlink is judged by where its bytes come from, not where it sits."""
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.json"
    secret.write_text(json.dumps({"model": "x", "messages": [{"role": "human", "content": "leak"}]}))
    link = root / "innocent.json"
    link.symlink_to(secret)
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    r = client.post("/api/load", json={"path": str(link)})
    assert r.status_code == 403
    assert "not within allowed" in r.json()["detail"]


def test_symlinked_directory_inside_the_root_is_refused(client, tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.json").write_text(json.dumps({"model": "x", "messages": []}))
    (root / "away").symlink_to(outside, target_is_directory=True)
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    r = client.post("/api/load", json={"path": str(root / "away" / "secret.json")})
    assert r.status_code == 403


def test_a_symlinked_root_still_accepts_its_own_files(client, tmp_path, monkeypatch):
    """Confinement must not break when the configured root is itself a symlink."""
    real = tmp_path / "real"
    real.mkdir()
    (real / "state.json").write_text(json.dumps({
        "model": "gpt-4o", "messages": [{"role": "human", "content": "hi"}],
    }))
    link_root = tmp_path / "linked"
    link_root.symlink_to(real, target_is_directory=True)
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [link_root])
    r = client.post("/api/load", json={"path": str(link_root / "state.json")})
    assert r.status_code == 200


def test_file_inside_the_root_is_allowed(client, tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    (root / "nested").mkdir()
    p = root / "nested" / "state.json"
    p.write_text(json.dumps({"model": "gpt-4o", "messages": [{"role": "human", "content": "hi"}]}))
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    assert client.post("/api/load", json={"path": str(p)}).status_code == 200


def test_sibling_directory_prefix_is_not_treated_as_inside(client, tmp_path, monkeypatch):
    """/tmp/root-evil must not pass a prefix test against /tmp/root."""
    root = tmp_path / "root"
    root.mkdir()
    evil = tmp_path / "root-evil"
    evil.mkdir()
    (evil / "state.json").write_text(json.dumps({"model": "x", "messages": []}))
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    r = client.post("/api/load", json={"path": str(evil / "state.json")})
    assert r.status_code == 403


@pytest.mark.parametrize("endpoint", ["/api/precheck", "/api/load_stream"])
def test_every_path_endpoint_goes_through_the_same_gate(client, endpoint, monkeypatch):
    monkeypatch.setattr(main, "ALLOW_LOCAL_PATHS", False)
    r = client.get(f"{endpoint}?path=/etc/passwd")
    # load_stream reports errors in-stream; precheck as a 403.
    assert r.status_code == 403 or "disabled" in r.text


def test_diff_paths_are_confined_too(client, tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [root.resolve()])
    r = client.post("/api/diff", json={"path_a": "/etc/passwd", "path_b": "/etc/hosts"})
    assert r.status_code == 403


# --- measured vs estimated token counts (improvement 3) -----------------------

def test_counts_exact_is_true_when_every_message_carries_a_count(client, tmp_path):
    r = load(client, tmp_path, {
        "schema_version": 1,
        "model": "gpt-4o",
        "tokenizer": "tiktoken:cl100k_base",
        "counts_exact": True,
        "messages": [
            {"role": "human", "content": "hi", "token_count": 4},
            {"role": "ai", "content": "hello", "token_count": 6},
        ],
    })
    assert r.status_code == 200
    body = r.json()
    assert body["counts_exact"] is True
    assert body["used_tokens"] == 10
    assert body["export_tokenizer"] == "tiktoken:cl100k_base"
    assert all(m["estimated"] is False for m in body["messages"])


def test_one_missing_count_makes_the_whole_state_inexact(client, tmp_path):
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "messages": [
            {"role": "human", "content": "hi", "token_count": 4},
            {"role": "ai", "content": "hello"},
        ],
    })
    body = r.json()
    assert body["counts_exact"] is False
    assert body["estimated_message_count"] == 1
    assert body["messages"][1]["estimated"] is True


def test_exporter_declaring_inexact_counts_is_believed(client, tmp_path):
    """An exporter that only had a whitespace estimate says so; we don't overrule it."""
    r = load(client, tmp_path, {
        "schema_version": 1,
        "model": "some-private-model",
        "tokenizer": "whitespace-estimate",
        "counts_exact": False,
        "messages": [{"role": "human", "content": "hi", "token_count": 4}],
    })
    body = r.json()
    assert body["counts_exact"] is False
    assert body["export_tokenizer"] == "whitespace-estimate"


def test_window_size_is_read_from_the_export_not_the_model_table(client, tmp_path):
    """A deployment that shortened the window must be drawn against *its* window."""
    r = load(client, tmp_path, {
        "model": "qwen2.5",  # table says 32768
        "context_window_tokens": 8192,
        "messages": [{"role": "human", "content": "hi", "token_count": 4}],
    })
    assert r.json()["context_window_tokens"] == 8192


def test_window_falls_back_to_the_model_table_when_absent(client, tmp_path):
    r = load(client, tmp_path, {
        "model": "qwen2.5",
        "messages": [{"role": "human", "content": "hi", "token_count": 4}],
    })
    assert r.json()["context_window_tokens"] == 32_768


def test_unusable_window_value_falls_back_rather_than_dividing_by_zero(client, tmp_path):
    r = load(client, tmp_path, {
        "model": "gpt-4o",
        "context_window_tokens": 0,
        "messages": [{"role": "human", "content": "hi", "token_count": 4}],
    })
    body = r.json()
    assert body["context_window_tokens"] == 128_000
    assert body["free_tokens"] == 128_000 - body["used_tokens"]


def test_exporter_records_its_tokenizer_and_per_message_counts(tmp_path):
    import sys

    sys.path.insert(0, str(main._PROJECT_DIR))
    import cv_export

    state = cv_export.export_state(
        [{"role": "human", "content": "hello world"}, {"role": "ai", "content": "hi there"}],
        tmp_path / "s.json",
        model="gpt-4o",
    )
    assert state["tokenizer"]
    assert state["counts_exact"] is True  # tiktoken is exact for a GPT model
    assert all(isinstance(m["token_count"], int) for m in state["messages"])


def test_exported_state_round_trips_as_exact(client, tmp_path):
    import sys

    sys.path.insert(0, str(main._PROJECT_DIR))
    import cv_export

    out = tmp_path / "roundtrip.json"
    cv_export.export_state(
        [{"role": "human", "content": "hello world"}], out, model="gpt-4o",
    )
    r = client.post("/api/load", json={"path": str(out)})
    assert r.status_code == 200
    assert r.json()["counts_exact"] is True


def test_v1_fixture_is_exact_and_legacy_fixture_is_not(client):
    exact = client.post("/api/load", json={"path": str(FIXTURES / "state-v1.json")}).json()
    legacy = client.post("/api/load", json={"path": str(FIXTURES / "state-v0-unversioned.json")}).json()
    assert exact["counts_exact"] is True
    assert legacy["counts_exact"] is False
    assert legacy["estimated_message_count"] == legacy["message_count"]


# --- comparing two runs (improvement 4) ---------------------------------------

def _run(messages, model="gpt-4o", window=128_000, **extra):
    return {"model": model, "context_window_tokens": window, "messages": messages, **extra}


def _diff_runs(client, a, b):
    return client.post("/api/diff", json={
        "content_a": json.dumps(a), "content_b": json.dumps(b),
        "label_a": "A", "label_b": "B",
    })


def test_diff_returns_a_common_window_scale_for_both_bars(client):
    r = _diff_runs(client,
              _run([{"role": "human", "content": "hi"}], model="qwen2.5", window=32_768),
              _run([{"role": "human", "content": "hi"}], model="gpt-4o", window=128_000))
    assert r.status_code == 200
    assert r.json()["common_window_tokens"] == 128_000


def test_message_diff_reports_added_removed_and_changed(client):
    a = _run([
        {"role": "system", "content": "be helpful"},
        {"role": "human", "content": "question one"},
        {"role": "ai", "content": "answer one"},
    ])
    b = _run([
        {"role": "system", "content": "be helpful and terse"},  # changed
        {"role": "human", "content": "question one"},           # unchanged
        # "answer one" removed
        {"role": "ai", "content": "answer one, revised and much longer than before"},
        {"role": "human", "content": "question two"},           # added
    ])
    md = _diff_runs(client, a, b).json()["message_diff"]
    ops = [e["op"] for e in md["entries"]]
    assert "changed" in ops and "added" in ops and "equal" in ops
    assert md["counts"]["changed"] >= 1
    assert md["counts"]["added"] >= 1
    # Every entry carries both sides' counts and a signed delta.
    for e in md["entries"]:
        assert e["delta"] == (e["tokens_b"] or 0) - (e["tokens_a"] or 0)


def test_message_diff_shows_compaction_as_removals_per_category(client):
    """"What did compaction remove" must be answerable per category."""
    long_tool = {"role": "tool", "tool_name": "web_search", "content": "result. " * 200}
    a = _run([
        {"role": "system", "content": "be helpful"},
        {"role": "human", "content": "find things"},
        long_tool,
        {"role": "ai", "content": "here is what I found"},
    ])
    b = _run([
        {"role": "system", "content": "be helpful"},
        {"role": "human", "content": "find things"},
        {"role": "ai", "content": "here is what I found"},
    ])
    md = _diff_runs(client, a, b).json()["message_diff"]
    assert md["counts"]["removed"] == 1
    assert md["by_category"]["tool_result"]["removed"] > 0
    assert md["by_category"]["tool_result"]["net"] < 0
    removed = [e for e in md["entries"] if e["op"] == "removed"][0]
    assert removed["category"] == "tool_result"
    assert removed["delta"] < 0


def test_identical_runs_diff_to_nothing(client):
    a = _run([{"role": "human", "content": "same"}])
    md = _diff_runs(client, a, dict(a))["message_diff"] if False else _diff_runs(client, a, dict(a)).json()["message_diff"]
    assert md["counts"] == {"equal": 1, "added": 0, "removed": 0, "changed": 0}
    assert md["added_tokens"] == 0 and md["removed_tokens"] == 0


def test_a_continued_run_shows_its_shared_prefix_as_equal(client):
    base = [{"role": "human", "content": "one"}, {"role": "ai", "content": "two"}]
    md = _diff_runs(client, _run(base), _run(base + [{"role": "human", "content": "three"}])).json()["message_diff"]
    assert md["counts"]["equal"] == 2
    assert md["counts"]["added"] == 1
    assert md["counts"]["removed"] == 0


# --- snapshots ----------------------------------------------------------------

def test_snapshots_is_empty_for_an_export_without_them(client, tmp_path):
    load(client, tmp_path, _run([{"role": "human", "content": "hi"}]))
    body = client.get("/api/snapshots").json()
    assert body["count"] == 0 and body["snapshots"] == []


def test_summary_reports_snapshot_count(client, tmp_path):
    msgs = [{"role": "human", "content": "hi"}]
    r = load(client, tmp_path, _run(msgs, snapshots=[
        {"label": "one", "messages": msgs},
        {"label": "two", "messages": msgs},
    ]))
    assert r.json()["snapshot_count"] == 2


def test_snapshots_make_compaction_visible_as_an_event(client, tmp_path):
    big = {"role": "tool", "tool_name": "web_search", "content": "result. " * 200}
    before = [
        {"role": "system", "content": "be helpful"},
        {"role": "human", "content": "find things"},
        big,
    ]
    after = [
        {"role": "system", "content": "be helpful"},
        {"role": "human", "content": "[summary of earlier turns]"},
    ]
    load(client, tmp_path, _run(after, snapshots=[
        {"label": "before compaction", "event": "message", "messages": before},
        {"label": "after compaction", "event": "compaction", "messages": after},
    ]))
    body = client.get("/api/snapshots").json()
    assert body["count"] == 2
    first, second = body["snapshots"]
    assert first["used_delta"] == 0          # nothing to compare the first step to
    assert second["used_delta"] < 0          # the step shed tokens
    assert second["is_compaction"] is True
    assert second["delta_by_category"]["tool_result"] < 0
    assert second["message_delta"] == -1


def test_a_step_that_sheds_tokens_is_marked_compaction_even_if_unlabelled(client, tmp_path):
    msgs_big = [{"role": "human", "content": "word " * 200}]
    msgs_small = [{"role": "human", "content": "word"}]
    load(client, tmp_path, _run(msgs_small, snapshots=[
        {"messages": msgs_big},
        {"messages": msgs_small},
    ]))
    snaps = client.get("/api/snapshots").json()["snapshots"]
    assert snaps[0]["is_compaction"] is False
    assert snaps[1]["is_compaction"] is True


def test_snapshot_fixture_scrubs_through_three_steps(client):
    client.post("/api/load", json={"path": str(FIXTURES / "state-v1.json")})
    body = client.get("/api/snapshots").json()
    assert body["count"] == 3
    labels = [s["label"] for s in body["snapshots"]]
    assert labels == ["after tool result", "after compaction", "final"]
    assert body["snapshots"][1]["is_compaction"] is True


def test_reading_snapshots_does_not_disturb_the_loaded_state(client, tmp_path):
    msgs = [{"role": "human", "content": "hi"}]
    loaded = load(client, tmp_path, _run(msgs, snapshots=[
        {"messages": msgs}, {"messages": msgs + [{"role": "ai", "content": "yo"}]},
    ])).json()
    client.get("/api/snapshots")
    again = client.get("/api/message/0")
    assert again.status_code == 200
    assert client.get("/api/health").json()["message_count"] == loaded["message_count"]


def test_sibling_scan_is_off_when_local_paths_are(client, monkeypatch):
    """The scan reports other projects' filenames, so it follows the same switch."""
    monkeypatch.setattr(main, "ALLOW_LOCAL_PATHS", False)
    body = client.get("/api/sibling_runs").json()
    assert body["files"] == []
    assert body["local_paths_enabled"] is False


def test_sibling_scan_skips_directories_outside_the_root(client, tmp_path, monkeypatch):
    outside = tmp_path / "sibling"
    outside.mkdir()
    (outside / "state.json").write_text(json.dumps({"model": "x", "messages": []}))
    monkeypatch.setattr(main, "_SIBLING_SCAN", [(outside, "*.json")])
    monkeypatch.setattr(main, "_ALLOWED_PATHS", [(tmp_path / "root").resolve()])
    assert client.get("/api/sibling_runs").json()["files"] == []
