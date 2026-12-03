import { gmailSearchTool, type ActionRequest, type Artifact, type ArtifactPreview, type ArtifactReference, type RunFailureStage } from "@hyperbot/contracts";
import { desktopButton } from "./desktop.js";
import { $, ChatError, controls, errorMessage, h, readJson, request, segment, UserInputError } from "./view.js";

export function actionCard(action: ActionRequest, botName: string, { reviewGmail = false } = {}) {
  if (action.toolName === gmailSearchTool) return `<section class="action-card" data-action-id="${h(action.id)}"
    aria-label="Gmail search request" tabindex="-1"><h3>Gmail search request</h3>
    <p>${h(botName)} wants to search Gmail through Composio.</p><pre>${h(action.parameters.query)}</pre>
    <div class="actions">${reviewGmail
      ? `<button class="primary" type="button" data-cmd="gmail-search" data-id="${h(action.id)}" data-query="${h(action.parameters.query)}">Review Gmail access</button>`
      : "<p>Open this conversation in Chat to review Gmail access.</p>"}
    <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">Decline</button></div></section>`;
  const options = Array.isArray(action.parameters.options) ? action.parameters.options.filter((x): x is string => typeof x === "string") : [];
  const schedule = action.kind === "approval" && action.toolName === "schedule_follow_up";
  const title = schedule ? "Schedule follow-up" : action.kind === "approval" ? "Approval required"
    : action.kind === "takeover" ? "Computer takeover needed" : "Your answer is needed";
  let details = `<div class="tool-name">${h(action.toolName)}</div><pre>${h(JSON.stringify(action.parameters, null, 2))}</pre>`;
  if (action.toolName === "save_text_artifact") details = `<p class="tool-name">Write file · ${h(action.parameters.name)}</p><pre>${h(action.parameters.text)}</pre>`;
  if (action.toolName === "computer_export_file") details = `<p class="tool-name">From ${h(botName)} 's computer as a private artifact</p><pre>${h(action.parameters.path)}</pre>`;
  if (action.toolName === "computer_stage_artifact") details = `<p class="tool-name">Copy attachment to ${h(botName)} 's computer</p>
    <p>${h(action.inputArtifact?.name ?? "task attachment")}</p>`;
  if (action.toolName === "propose_bot_memory") details = `<p class="tool-name">Save as ${h(botName)} 's private memory</p><pre>${h(action.parameters.text)}</pre>`;
  if (schedule) {
    const { name, startAtLocal, timeZone, cadence, instruction } = action.parameters;
    details = `<p><strong>${h(name)}</strong></p><p>${h(String(startAtLocal).replace("T", " "))} · ${h(timeZone)} · ${h(cadence)}</p><pre>${h(instruction)}</pre>`;
  }
  const body = action.kind === "approval" ? `${details}
    <div class="actions"><button class="primary" type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="approve">${schedule ? "Create schedule" : "Allow once"}</button>
    <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">Deny</button></div>`
    : action.kind === "takeover" ? `<p>${h(action.parameters.reason)}</p>${desktopButton(action.botId, botName, action.runId, action.id)}`
      : `<p>${h(action.parameters.question)}</p>${options.length ? `<div class="actions">${options.map((text) =>
        `<button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="answer" data-answer="${h(text)}">${h(text)}</button>`).join("")}</div>`
        : `<form class="inline-form answer-form" data-id="${h(action.id)}"><input name="answer" maxlength="2000" required aria-label="Answer"><button type="submit">Submit answer</button></form>`}`;
  return `<section class="action-card" data-action-id="${h(action.id)}" aria-label="${title}" tabindex="-1"><h3>${title}</h3>${body}</section>`;
}

export function artifactPreviewButton(file: ArtifactReference, canPreview: boolean) {
  return canPreview && (file.mediaType === "text/plain" || file.mediaType === "text/markdown")
    ? `<button type="button" data-cmd="preview-artifact" data-id="${h(file.id)}" aria-label="${h(`Preview ${file.name}`)}">Preview</button>` : "";
}

export function artifactThumbnail(file: ArtifactReference) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.mediaType)) return "";
  const url = `/api/artifacts/${segment(file.id)}/image`;
  return `<a class="artifact-image" href="${url}" target="_blank" rel="noopener" aria-label="${h(`Open image ${file.name}`)}">
    <img src="${url}" alt="${h(file.name)}" loading="lazy" decoding="async"></a>`;
}

export async function uploadAttachments(files: File[], count: number, add: (file: Artifact) => void,
                                        { groupId, signal }: { groupId?: string; signal?: AbortSignal } = {}) {
  if (files.length + count > 8) throw new UserInputError("You can attach up to 8 files.");
  const query = groupId ? `?groupId=${segment(groupId)}` : "";
  for (const file of files) {
    if (file.size > 8 * 1024 * 1024) throw new UserInputError(`${file.name} exceeds 8 MB.`);
  }
  for (const file of files) {
    const headers = { "Idempotency-Key": crypto.randomUUID(), "X-Hyperbot-File-Name": encodeURIComponent(file.name) };
    const upload = () => request(`/api/artifacts/uploads${query}`, { method: "POST", body: file, headers, signal });
    const response = await upload().catch((error: unknown) => {
      if (!signal?.aborted && error instanceof ChatError && [0, 502, 503, 504].includes(error.status)) return upload();
      throw error;
    });
    const uploaded = await readJson<Artifact>(response, signal);
    signal?.throwIfAborted();
    add(uploaded);
  }
}

export function artifactLink(artifact: Artifact, { canPublish = false, canStartTask = false, canPreview = false } = {}) {
  return `<div class="artifact">${artifactThumbnail(artifact)}<a href="/api/artifacts/${segment(artifact.id)}/download" download><span aria-hidden="true">↓</span> ${h(artifact.name)}</a>
    ${artifactPreviewButton(artifact, canPreview)}
    ${artifact.published ? '<span class="muted">Shared</span>' : canPublish ? `<button type="button" data-cmd="publish" data-id="${h(artifact.id)}" data-run="${h(artifact.runId)}">Share with the group</button>` : ""}
    ${canStartTask ? `<button type="button" data-cmd="task-from-artifact" data-id="${h(artifact.id)}"
      aria-label="${h(`Create task with ${artifact.name}`)}">Create task with this file</button>` : ""}</div>`;
}

let activePreview: AbortController | undefined;

export async function openArtifactPreview(id: string) {
  const dialog = $<HTMLDialogElement>("#artifact-preview");
  const path = `/api/artifacts/${segment(id)}`;
  const alreadyOpen = dialog.open;
  activePreview?.abort();
  const controller = new AbortController();
  activePreview = controller;
  const cancel = () => { if (!dialog.open) controller.abort(); };
  controls("File preview", `<div class="sheet-body"><p data-preview-status role="status" tabindex="-1">Loading file…</p>
    <pre hidden></pre><div class="actions"><button type="button" data-preview-retry hidden>Retry preview</button>
    <a href="${path}/download" download hidden>Download file</a></div></div>`, dialog);
  const status = $("[data-preview-status]", dialog);
  const download = $("a", dialog);
  const retry = $<HTMLButtonElement>("[data-preview-retry]", dialog);
  if (alreadyOpen) status.focus();
  retry.onclick = () => void openArtifactPreview(id);
  dialog.addEventListener("close", cancel, { once: true });
  try {
    const response = await request(`${path}/preview`, { signal: controller.signal });
    const preview = await readJson<ArtifactPreview>(response, controller.signal);
    if (!dialog.open || controller.signal.aborted) return;
    $("h2", dialog).textContent = preview.name;
    status.textContent = preview.truncated ? "This preview shows the start of the file. Download it to read the rest." : "";
    if (!preview.truncated && document.activeElement === status) $("button[data-close]", dialog).focus();
    status.hidden = !preview.truncated;
    const text = $("pre", dialog);
    text.textContent = preview.text;
    text.hidden = false;
    download.hidden = false;
  } catch (error) {
    if (dialog.open && !controller.signal.aborted) {
      status.textContent = errorMessage(error);
      const retryable = !(error instanceof ChatError) || error.status === 0 || error.status === 429 || error.status >= 500;
      retry.hidden = !retryable;
      download.hidden = !(retryable || (error instanceof ChatError && error.status === 415));
    }
  } finally {
    dialog.removeEventListener("close", cancel);
    if (activePreview === controller) activePreview = undefined;
  }
}

const runFailures: Record<string, string> = {
  agent_context_unfit: "The current context is too large for this model. Start a new task with less history or fewer attachments.",
  agent_iteration_limit: "The Bot reached its execution limit. Check partial results and split the remaining work into smaller tasks.",
  execution_failed: "The worker reported a failure. Review the execution history and saved results before starting another run.",
  model_budget_exceeded: "This task reached a model usage limit. Check the usage and model budget before continuing.",
  execution_authorization_revoked: "Execution access was revoked. Ask the owner or an administrator to review access to the Bot and task.",
  worker_unavailable: "The worker is temporarily unavailable. Check that the Worker is running.",
  action_expired: "Timed out waiting for a reply. Start a new task and answer the request when it appears.",
  tool_outcome_unknown: "The tool’s outcome needs verification. Check the destination before repeating the action.",
  computer_backend_changed: "The desktop backend changed. Review saved files, then continue in a new task.",
  continuation_unavailable: "The original task can no longer resume. Check partial results before starting another task.",
  host_restarted: "The server restarted during execution. Check partial results before starting another task.",
  memory_context_unavailable: "A Bot memory linked to this task changed. Start a new task with the current memory.",
  input_artifact_context_unavailable: "The original files are no longer accessible. Restore access or attach fresh copies in a new task.",
  run_hooks_changed: "The task’s execution configuration changed. Review partial results and start a new task if needed.",
  worker_disconnected: "The Worker disconnected. Check saved results and Worker availability before starting another task.",
  worker_timeout: "Execution timed out. Check saved results and try a smaller task if needed.",
  handoff_invalid: "The handoff target or inputs are unavailable. Check the receiving Bot and saved files.",
  handoff_bot_unavailable: "The receiving Bot is no longer available. Check the group’s Bot list.",
  handoff_policy_denied: "The current policy does not allow this handoff. Choose a permitted recipient.",
  steering_unavailable: "The task’s ability to receive additional instructions changed. Review its latest state before continuing.",
  group_chat_unavailable: "Group chat is unavailable in this deployment. Ask an administrator to check the profile.",
  bot_handoff_unavailable: "Bot handoffs are unavailable in this deployment. Ask an administrator to check the profile.",
  app_connections_unavailable: "App connections are unavailable in this deployment. Ask an administrator to check the profile.",
};

export function failure(error: string) {
  return Object.hasOwn(runFailures, error)
    ? runFailures[error]
    : "The task ended unexpectedly. Check the execution history and saved results before starting another run.";
}

export const failureStageName: Record<RunFailureStage, string> = {
  authorization: "Check authorization",
  configuration: "Check run configuration",
  context: "Prepare context",
  execution: "Run Agent",
  human_input: "Wait for user",
  tool: "Run tool",
  handoff: "Handoff task",
  worker: "Connect or resume Worker",
};
