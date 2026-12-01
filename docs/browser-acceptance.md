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
