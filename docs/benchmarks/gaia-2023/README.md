# Hyperbot GAIA 2023 validation results

## December 3 local no-computer run

The local run on December 3, 2026 scored **129/165 (78.18%)** between 16:27:30 and 17:27:23 China Standard Time. All 165 cases recorded real model calls. The runner recorded 160 successful runs, four failures, and one interruption. Offline rescoring reproduced the original case grades against the pinned GAIA validation split and official scorer. [Sanitized per-case scores](2026-12-03-no-computer-scores.csv)

| Level | Correct | Cases |
| --- | ---: | ---: |
| 1 | 45 | 53 |
| 2 | 65 | 86 |
| 3 | 19 | 26 |
| All | 129 | 165 |

This run used live `deepseek-flash` on the official DeepSeek endpoint, 12 concurrent Chromium sessions, web research and sandbox tools, and local `faster-whisper base.en` for audio transcription. The local profile granted zero computer tools and left the Agent Core iteration limit and per-case wait budget uncapped. The runtime checkout was [`202ac3d`](https://github.com/Birfy/hyperbot/commit/202ac3da49f2219535085b9912141a1cf131ea6d).

This is a local development-set result. The retrieval audit found some GAIA answer fields in retrieved material. PR #49 describes the local profile and its one-case smoke on the packaged runner. [PR #49 validation](https://github.com/Birfy/hyperbot/pull/49)

## December 1 historical baseline

The December 1, 2026 first pass scored **100/165 (60.61%)** on the official validation split. Offline rescoring reproduced all 165 case grades from the original Hyperbot Chromium receipts using the pinned official scorer.

| Level | Correct | Cases |
| --- | ---: | ---: |
| 1 | 33 | 53 |
| 2 | 50 | 86 |
| 3 | 17 | 26 |
| All | 100 | 165 |

| Run | Correct | Receipts | Measured model calls | Outcome |
| --- | ---: | ---: | ---: | --- |
| [First pass](first-pass-scores.csv) | 100 | 165 | 155 cases | 155 succeeded, 8 timed out, 2 browser harness errors |
| [Browser retry](browser-retry-scores.csv) | 1 | 2 | 2 cases | Both completed; the first-pass score stayed at 100 |

The first pass used live `deepseek-flash` at the official DeepSeek endpoint, web search, and Agent Core attachment reads. Each task had a fresh Chromium context and Hyperbot conversation. The run wait budget was 115 seconds per task. The historical records identify the profile by its capabilities. The exact Hyperbot checkout SHA and concurrency are unavailable for this run.

A separate full Chromium replay on the same dataset and scorer also scored 100/165. All 165 cases in that replay recorded model calls. It had 154 successful runs, 8 timeouts, and 3 interrupted runs.

The pinned [validation dataset revision](https://huggingface.co/datasets/gaia-benchmark/GAIA/tree/682dd723ee1e1697e00360edccf2366dc8418dd9/2023/validation) and [official scorer revision](https://huggingface.co/spaces/gaia-benchmark/leaderboard/blob/9f133d71362e77b3539f1514f31b9c101a545fec/scorer.py) were verified against the downloaded metadata and scorer digest. Use the [local runner commands](../../browser-acceptance.md#official-gaia-validation) to create a new evaluation. Future runs write the model, active tools, runtime budget, concurrency and code revision to their own provenance file.

The runner and baseline were introduced in [PR #16](https://github.com/Birfy/hyperbot/pull/16). [PR #38](https://github.com/Birfy/hyperbot/pull/38) records an offline replay of web-reader diagnostics. Compare candidate capabilities in separate evaluation directories with matching model, corpus, scorer, concurrency and wait budget.
