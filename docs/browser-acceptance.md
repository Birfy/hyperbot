# Browser acceptance

Chat's numbered Chromium scenarios cover sign-in, navigation, drafts, files and images, approvals, Bot settings and memory, groups, Composio, schedules, and webhooks. The Linux desktop job exercises real input and takeover from Chat.

After building the workspace and Chat, run:

```sh
HYPERBOT_BROWSER_RECORDINGS=test-results/chat/recorded pnpm test:chat
```

Each numbered case runs against an isolated store and can save a WebM recording, a JSON result, and a screenshot on failure. Set `HYPERBOT_BROWSER_CASE='^65-'` to run one numbered case. CI publishes Chat and desktop recordings as workflow artifacts.

## Live Composio checks

1. Configure your Composio project and launch the API and Chat. [Configuration](operations.md#configuration)
2. Open **Connected apps** once to populate the local catalog. Restart the API and reopen Chat in a new browser context. Search the cached catalog while Composio refreshes it.
3. To check Gmail, ask for a test message with a distinctive subject. Complete Google consent if requested, return to Chat and choose **Search once**. Verify the reply resumes in the original conversation.

## Official GAIA validation

The official 2023 validation set contains 165 questions. Download the authorized `2023/validation` split from [the official dataset](https://huggingface.co/datasets/gaia-benchmark/GAIA) into the private evaluation directory's `dataset` subdirectory. Save the [official scoring module](https://huggingface.co/spaces/gaia-benchmark/leaderboard/blob/main/scorer.py) as `scorer.py` in the evaluation directory. Record both upstream revisions. Keep the dataset, answer key and recordings private.

Build the server and Chat. With Python packages `pyarrow` and `numpy` available, prepare the question manifest, then run `node --test apps/chat/test/gaia-official.browser.mjs`. Set `HYPERBOT_GAIA_OFFICIAL_DIR` to the evaluation directory. The browser run requires `HYPERBOT_GAIA_MODEL_MODE=live`, `HYPERBOT_GAIA_MODEL_KEY`, and `DEEPSEEK_API_KEY` for real web search. Each task starts with a fresh conversation and browser context. Score the finished run against the answer key with the official module.

```bash
python tests/support/gaia-official.py prepare "$HYPERBOT_GAIA_OFFICIAL_DIR"
node --test apps/chat/test/gaia-official.browser.mjs
python tests/support/gaia-official.py score "$HYPERBOT_GAIA_OFFICIAL_DIR"
```

Set `HYPERBOT_GAIA_OFFICIAL_RESUME=1` to continue a run from its existing case receipts. The scorer publishes aggregate results and per-task status without including question text, answers or attachment contents.

Set `HYPERBOT_GAIA_OFFICIAL_EXTENSION=examples/web-research-plugin.mjs` to compare native webpage extraction and research progress against the default snippet search profile. Use the same live model, task filter and time budget in both runs. Save each run in a separate evaluation directory.

Use `examples/web-research-extended-plugin.mjs` to test 28 native Agent Core tool iterations with the same GAIA wall-clock deadline, model and retrieval settings. This profile leaves ordinary Bot runs on their existing Agent Core settings.

## CI coverage

Every PR runs the headless unit and SDK suite, Chromium Chat and reference app system tests, real Linux desktop tests, and an isolated Docker sandbox job. The required-check gate waits for all four jobs. CI artifacts contain JUnit reports, the Node V8 coverage report, and synthetic browser recordings.

| Capability | Deterministic coverage | End-to-end evidence |
| --- | --- | --- |
| Native search and public webpage reading | Fixture provider, denied addresses, budget, cancellation and repeated evidence | Agent Core model/tool round trip in `tests/web-search.test.mjs` |
| Isolated computation and output | Missing files, invalid input, limits, timeout and no artifact on failure | Real Docker, CSV computation, non-root and network isolation, symlink rejection in `tests/sandbox.test.mjs` |
| Attachment reading | Invalid documents, scoped artifact IDs, bounded pages and archive traversal | SDK/Agent Core PPTX, ZIP and audio-provider contract in `tests/attachment-reader.test.mjs` |
| Conversation basics and recovery | Context, memory, approval, steering, failure codes and durable state | `tests/persistent-agent.test.mjs`, `tests/agent-run-limit.test.mjs`, and the numbered Chromium scenarios |
| Groups and handoff | Routing permissions, child retries and delivery receipts | `tests/handoff.test.mjs`, `apps/chat/test/group-routing.test.mjs`, `apps/chat/test/group-team.test.mjs` and the reference Chat suite |
| CUA, Composio and automation | Lifecycle, authorization, retries and failure handling | Real Linux desktops, reference Chat, and the trusted connection and group workflows |

The feature matrix tracks behavioral coverage. The V8 report measures exercised JavaScript lines and branches. The live GAIA benchmark measures answer accuracy independently.

The dedicated `Hyperbot GAIA nightly` workflow runs the pinned 165-question validation split at 18:40 UTC and after changes to its workflow on `main`. Set repository secrets `HF_TOKEN` with approved GAIA dataset access and `HYPERBOT_GAIA_MODEL_KEY` for DeepSeek. A separate `DEEPSEEK_API_KEY` may be supplied for search. The workflow fails on missing credentials, incomplete runs, missing model usage on any question, browser harness errors, or a score below 100/165. To change the floor, set `HYPERBOT_GAIA_MIN_CORRECT`. The public workflow publishes the aggregate and the evaluation commit, profile, model, and dependency revisions. Gated questions, per-question answers, logs and recordings stay in the runner's private directory.