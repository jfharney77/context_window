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
    main.resolve_tokenizer.cache_clear()

    r = load(client, tmp_path, {
        "model": "claude-sonnet-4-6",  # no public local tokenizer -> fallback
        "messages": [{"role": "human", "content": "one two three four"}],
    })
    assert r.status_code == 200
    body = r.json()
    assert "whitespace" in body["tokenizer"]
    assert body["tokenizer_approximate"] is True
    # Whitespace tokenizer counts str.split() words: four here.
    assert body["used_tokens"] == 4

    main.resolve_tokenizer.cache_clear()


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
