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
