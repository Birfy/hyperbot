# Errors and recovery

The API returns an HTTP status and a stable `error` code. A disabled feature returns `503 capability_unavailable` with its `feature` ID. SDK callers can read `HyperbotHttpError.status`, `.code` and `.feature`. If an HTTP failure has an unreadable body or no usable code, the SDK reports `request_failed` with the original status. An unreadable success payload or event frame is reported as `502 invalid_response`. Network errors and aborts propagate from fetch.

An accepted task can fail later. Check its `state`, `error` and, where available, `failureStage` in the run summary and events. Share the HTTP status, error code, and run ID or attempt when reporting a problem. Keep credentials, prompts, tool inputs and provider response bodies out of the report.

| Area | Where to check | How to recover |
| --- | --- | --- |
| Startup and configuration | Server, Worker, Chat or Workbench startup output names the configuration variable when a required value or URL is invalid. The API health and capabilities endpoints report service and profile availability. | Verify the API and Worker addresses, credentials and profile in [Getting started](getting-started.md). Check which service is running before retrying. |
| Sign-in and permissions | The apps distinguish an incorrect access key, an expired sign-in, a revoked or missing scope, and an unavailable resource. For SDK administration, use the specific code returned for credentials, invitations and membership. | Sign in again, reopen the resource, or ask its owner or an administrator to verify access. A resource outside the caller’s scope can appear unavailable. |
| Request validation | `invalid_json`, `unsupported_media_type`, and `request_too_large` identify failures before the route handles the request. The upload route reports `upload_too_large`. Feature routes report their own codes for invalid input. | Correct the input, format, or size. Refresh stale forms. For supported submissions, reuse the same idempotency key and payload when the response is lost. |
| Model, Worker and context | Task details and execution history show the stage and guidance for known run failures, including context and usage limits, Worker interruptions, and revoked execution access. Saved results can still be available after interruption. | Review the history and saved results first. Check Worker health, model configuration and budget. Use a smaller task or restore access to original files as appropriate. |
| Files and sandbox | Uploads and previews show access, size, and availability errors. Sandbox tools record outcomes such as `timed_out`, `invalid_packages`, `input_unavailable_or_too_large`, and `output_unavailable` in a tool receipt. | Reattach accessible files or download the original when preview is unavailable. For sandbox failures, inspect the tool receipt and adjust input, packages, or script. |
| Approvals and desktop | Approval and question requests differentiate a stale request from invalid input. Desktop controls show lease, capacity, backend, and handback failures. | Refresh the task or inbox before answering again. Open a reserved desktop from its active task and return control before resuming it. |
| Connectors and automations | Settings and Automations show account, catalog, grant, subscription, schedule, and credential-rotation errors. The webhook sender receives ingress errors such as `invalid_signature` and `webhook_event_conflict`. An accepted run can separately record an unsuccessful delivery. | Verify authorization and the destination. For an unknown subscription or tool outcome, check the remote system before repeating the operation. Retry delivery for pending saved results. |

Chat and Workbench render known codes as product guidance. Unknown HTTP errors use a status-based message and unknown run errors direct users to execution history. Provider-specific rejections can still share `execution_failed`; operators can correlate the run ID with the Worker diagnostics in [Operations](operations.md). Sandbox receipts include a `next` field for recoverable tool errors. The Bot may recover before the task ends. The automated coverage uses local provider responses and desktop fixtures for repeatability.

## Desktop file export

| Tool result code | Recovery |
| --- | --- |
| `computer_file_unavailable` | Check the exact filename and its directory under Downloads or Exports on this Bot's desktop. |
| `computer_file_rejected` | Use a completed regular file within the desktop artifact size limit. |
| `computer_export_timeout` | Check desktop state and retry the read. |
| `computer_export_failed` | Inspect controller and desktop host health before retrying. |
| `computer_backend_unavailable` | Reconnect the configured desktop backend. |

User cancellation interrupts the operation. Rebuild the Computer image from the matching release to enable file-level diagnostics.
