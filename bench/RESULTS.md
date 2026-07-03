# Benchmark results

| Date | Version | Benchmark | Config | Recall@5 | QA acc | Notes |
|---|---|---|---|---|---|---|
| 2026-07-03 | v0.1.0 | personal | 2 questions | 100% (2/2) | — | seed suite |
| 2026-07-03 | v0.1.0 | LongMemEval oracle | verbatim, k=5, n=15 | 100% (15/15) | 80% (12/15) | slice is all temporal-reasoning (dataset ordered by type) — the category where embedding-based systems do worst; answer+judge = claude-opus-4-8 |

<!-- Append a row per run. Compare against previous rows, not other papers' numbers. -->
<!-- Dataset is ordered by question_type: sample across offsets (or shuffle) for a uniform mix. -->
