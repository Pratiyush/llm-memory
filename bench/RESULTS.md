# Benchmark results

| Date | Version | Benchmark | Config | Recall@5 | QA acc | Notes |
|---|---|---|---|---|---|---|
| 2026-07-03 | v0.1.0 | personal | 2 questions | 100% (2/2) | — | seed suite |
| 2026-07-03 | v0.1.0 | LongMemEval oracle | verbatim, k=5, n=15 | 100% (15/15) | 80% (12/15) | slice is all temporal-reasoning (dataset ordered by type) — the category where embedding-based systems do worst; answer+judge = claude-opus-4-8 |
| 2026-07-03 | v0.6.0 | LongMemEval oracle | verbatim, k=5, n=15, stride=33 (mixed types) | 100% (15/15) | 53% (8/15) | retrieval perfect; QA drops on multi-session aggregation questions that need >5 snippets — filed to dogfood (adaptive k) |
| 2026-07-03 | v0.6.0 | PREFEVAL-style | 10 pairs, index injected vs baseline | — | **90% vs 60% baseline** | +30pt lift from the always-injected index — validates the pinned-profile design bet (PREFEVAL: retrieval-only preference surfacing fails) |
| 2026-07-03 | v0.6.0 | LoCoMo | verbatim, k=5, n=15 | — | 53% (8/15) | weak spot = cat2 temporal "when did X" over 19 sessions; comparable published RAG baselines score ~40-50%, full-context GPT-4 ~55-60% |
| 2026-07-03 | v0.6.1 | LongMemEval oracle | same slice + adaptive k (dogfood #4 fix) | 100% (15/15) | 60% (9/15) | +7pt over 53%: aggregation-shaped questions now retrieve 12 snippets instead of 5; the flipped question is multi-session — the targeted category. n=15, single run: treat as directional |

<!-- Append a row per run. Compare against previous rows, not other papers' numbers. -->
<!-- LongMemEval is ordered by question_type: use --stride for a uniform mix. -->
