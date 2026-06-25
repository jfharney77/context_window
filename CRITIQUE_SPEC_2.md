# Critique & Spec 2

## Criticism

**The multi-model comparison (`/api/compare_models`) ranks models and computes "X% more tokens" deltas across tokenizers of different fidelity — exact for OpenAI/HF, approximate cl100k for Claude and Gemini — without normalizing or warning, so the feature's headline numbers measure tokenizer accuracy, not model efficiency. The default lineup guarantees this mixing on every call.**

`compare_models` re-tokenizes one fixed conversation under each model and ranks them lightest-first (`main.py:2693-2701`):

```python
results = [_summarize_for_model(messages, model, ...) for model in models]
results.sort(key=lambda r: r["used_tokens"])
```

It then anchors every delta on the lightest result (`main.py:2707-2713`):

```python
baseline = next((r for r in results if r["model"] == req.baseline), results[0])
baseline_used = baseline["used_tokens"]
for r in results:
    delta = r["used_tokens"] - baseline_used
    r["pct_vs_baseline"] = round(100 * delta / baseline_used, 1) if baseline_used else 0
```

The problem is that `used_tokens` is not measured on a common scale. `resolve_tokenizer` gives OpenAI and open-weight (Qwen/Llama/Mistral) models **exact** tokenizers, but Claude and Gemini fall back to cl100k, which the code itself documents as wrong (`main.py:268`):

```python
# cl100k is a rough stand-in (it undercounts Claude).
```

So the counts being subtracted and ranked are not comparable. Three concrete consequences:

**1. The "most efficient model" can be an artifact of undercounting.** Because the baseline defaults to the lightest model and Claude/Gemini are *undercounted*, an approximate model can win the baseline slot it doesn't deserve. Every other model's `pct_vs_baseline` is then inflated against an artificially small denominator.

**2. The deltas are apples-to-oranges.** `gpt-4o spends 12% more tokens than claude` may be entirely explained by cl100k undercounting Claude relative to o200k counting GPT exactly — the statement reads as a model property but is a tokenizer artifact.

**3. The default lineup forces the bug on every unconfigured call.** `_DEFAULT_COMPARE_MODELS` (`main.py:231-239`) mixes exact (`gpt-4o`, `gpt-4`, `llama-3.1-8b`, `qwen2.5`, `mistral-7b`) with approximate (`claude-opus-4-8`, `gemini-1.5-pro`) — so the out-of-the-box comparison is guaranteed to mix fidelities and produce a biased ranking.

The per-row `tokenizer_approximate` flag *is* returned (`main.py` `_summarize_for_model`), which proves the information needed to guard this exists — but the ranking, baseline selection, and delta math all ignore it, and the response exposes no top-level signal that a given comparison is unsafe to read directly.

The net effect: the one endpoint whose entire purpose is cross-model comparison produces numbers that are only valid when every compared model has an exact tokenizer — a precondition the default lineup violates and nothing enforces or surfaces.

---

## Spec

### Goal

Ensure cross-model comparisons are either tokenizer-fair or clearly flagged as not directly comparable, so a user never reads a tokenizer artifact as a model-efficiency result.

### Approach

Don't fabricate accuracy that isn't available locally (Claude/Gemini have no public local tokenizer). Instead: (a) prefer an **exact-tokenizer** model as the implicit baseline, (b) surface a top-level `comparison_mixes_approximate` flag plus per-row guidance, and (c) suppress/annotate deltas that cross the exact↔approximate boundary so the UI can render them as estimates rather than facts.

### Specific Changes

**1. `main.py` — baseline prefers an exact tokenizer.** In `compare_models`, when `req.baseline` is not supplied, choose `results[0]` among rows with `tokenizer_approximate == False`; fall back to the overall lightest only if every model is approximate. This keeps the denominator on a trustworthy scale whenever at least one exact model is present.

**2. `main.py` — top-level mixing warning.** Add to the response:
```python
"comparison_mixes_approximate":
    any(r["tokenizer_approximate"] for r in results)
    and any(not r["tokenizer_approximate"] for r in results),
"approximate_models": [r["model"] for r in results if r["tokenizer_approximate"]],
```

**3. `main.py` — annotate cross-fidelity deltas.** When computing each row's delta, set `r["delta_comparable"] = (r["tokenizer_approximate"] == baseline["tokenizer_approximate"])`. Rows where this is `False` are deltas that span the exact/approximate boundary and must be shown as estimates.

**4. Frontend — render the flag.** Where the comparison bars are drawn, when `comparison_mixes_approximate` is true, show a banner ("Counts for {approximate_models} are estimated with cl100k and undercount these models — deltas across the dashed line are approximate"), and render `delta_comparable == false` rows with a distinct (dashed/greyed) style. No bar should present an approximate-vs-exact percentage as a precise figure.

**5. `main.py` — optional exact path.** If `ANTHROPIC_API_KEY` / a Gemini key is configured, allow `_summarize_for_model` to call the provider `count_tokens` API for those models (cached by content hash) to produce an exact count, flipping `tokenizer_approximate` to `False`. Strictly opt-in and offline-safe (absent key → current fallback).

### Acceptance Criteria

1. `POST /api/compare_models` with the default lineup returns `comparison_mixes_approximate: true` and lists `claude-opus-4-8` and `gemini-1.5-pro` in `approximate_models`.
2. With no explicit baseline, the chosen `baseline_model` is an exact-tokenizer model (e.g. `gpt-4o`), not an approximate one, whenever any exact model is in the lineup.
3. Each row exposes `delta_comparable`; rows crossing the exact/approximate boundary are `false`.
4. A comparison consisting solely of exact-tokenizer models returns `comparison_mixes_approximate: false` and all `delta_comparable: true` (behavior otherwise unchanged).
5. New tests cover: mixed lineup sets the flag and exact baseline; all-exact lineup leaves the flag false; all-approximate lineup falls back to lightest baseline without crashing.
