# Benchmarks

Four suites, cheapest first. Record results in [RESULTS.md](RESULTS.md).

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
# --stride mixes question types (the dataset file is ordered by type!)
pnpm tsx bench/longmemeval/run.ts --data bench/data/longmemeval_oracle.json --stride 33 --limit 15

# full pipeline (extract→reconcile per session; ~2 LLM calls PER SESSION — use small limits)
pnpm tsx bench/longmemeval/run.ts --data bench/data/longmemeval_oracle.json --limit 10 --mode extract
```

Reference points (full LongMemEval_S, published elsewhere): FTS5-only ai-memory-mcp reports 97.8% Recall@5; Mem0 and Zep publish scores in their papers. Our numbers on `oracle` subsets are not directly comparable to full-haystack runs — compare only against our own previous versions.

Note: `--mode extract` measures the system as designed — extraction throws away chit-chat, so a QA benchmark over casual conversations penalizes it by design. Expect verbatim > extract on recall here; that gap is the price of storing 7 memories instead of 700, which is the whole point for real use. Watch the trend across versions, not the absolute number.

## 3. PREFEVAL-style preference following ([arXiv 2502.09597](https://arxiv.org/abs/2502.09597))

Automated harness for the failure mode that matters most: does the agent *follow* stored preferences when doing a task where they apply implicitly?

```bash
pnpm tsx bench/prefeval/run.ts               # 10 preference/task pairs, ~20 LLM calls
pnpm tsx bench/prefeval/run.ts --baseline    # + no-memory control (~40 calls)
```

Seeds 10 real preferences into a scratch store, renders the exact `<memory-index>` the SessionStart hook injects, gives the model tasks where one preference applies but is never mentioned, and LLM-judges adherence. The baseline run shows what happens without memory. Add pairs to `bench/prefeval/run.ts` as your real preferences accumulate.

## 4. LoCoMo ([arXiv 2402.17753](https://arxiv.org/abs/2402.17753))

Very-long-term conversational memory (multi-session two-speaker dialogues, 199 QA per sample; category 5 = unanswerable, scored by abstention).

```bash
curl -L -o bench/data/locomo10.json \
  https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json
pnpm tsx bench/locomo/run.ts --data bench/data/locomo10.json --limit 15
```
