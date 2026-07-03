# Benchmarks

Three levels, cheapest first. Record results in [RESULTS.md](RESULTS.md).

## 1. Personal eval (free, run after every change)

```bash
pnpm tsx bench/run-personal.ts
```

Checks that recall finds the right memory for questions that matter to you, against your real store. Add a line to `bench/personal/questions.jsonl` whenever you notice a recall miss in daily use — that file is the regression suite that actually matters for a personal system.

## 2. LongMemEval ([arXiv 2410.10813](https://arxiv.org/abs/2410.10813))

Long-term-memory QA over haystacks of chat sessions. Download the dataset (the `oracle` variant is small — evidence sessions only; `s` is the real ~115-session haystack):

```bash
mkdir -p bench/data
# from https://huggingface.co/datasets/xiaowu0162/longmemeval
# (also mirrored via the paper's GitHub: https://github.com/xiaowu0162/LongMemEval)
curl -L -o bench/data/longmemeval_oracle.json \
  "https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_oracle"
```

Run:

```bash
# retrieval-only (no LLM during ingestion; ~2 LLM calls per question)
pnpm tsx bench/longmemeval/run.ts --data bench/data/longmemeval_oracle.json --limit 20

# full pipeline (extract→reconcile per session; ~2 LLM calls PER SESSION — use small limits)
pnpm tsx bench/longmemeval/run.ts --data bench/data/longmemeval_oracle.json --limit 10 --mode extract
```

Reference points (full LongMemEval_S, published elsewhere): FTS5-only ai-memory-mcp reports 97.8% Recall@5; Mem0 and Zep publish scores in their papers. Our numbers on `oracle` subsets are not directly comparable to full-haystack runs — compare only against our own previous versions.

Note: `--mode extract` measures the system as designed — extraction throws away chit-chat, so a QA benchmark over casual conversations penalizes it by design. Expect verbatim > extract on recall here; that gap is the price of storing 7 memories instead of 700, which is the whole point for real use. Watch the trend across versions, not the absolute number.

## 3. PREFEVAL ([arXiv 2502.09597](https://arxiv.org/abs/2502.09597))

Tests whether an agent *follows* stored preferences over long horizons — the failure mode that matters most for this system. No automated harness here yet; the manual protocol:

1. Save 5–10 preferences via `memory_save` in one session.
2. Open a fresh session (index gets injected), give the agent tasks where those preferences apply but aren't mentioned.
3. Score: preference followed / mentioned / violated.

The pinned-index design exists because PREFEVAL showed retrieval-only preference surfacing fails; this protocol validates that choice.
