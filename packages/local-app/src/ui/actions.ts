import type { ActionRequest, Artifact, ArtifactPreview, ArtifactReference, RunFailureStage } from "@hyperbot/contracts";
import { desktopButton } from "./desktop.js";
import { $, ChatError, controls, h, request, segment } from "./view.js";

export function actionCard(action: ActionRequest, botName: string) {
  const options = Array.isArray(action.parameters.options) ? action.parameters.options.filter((x): x is string => typeof x === "string") : [];
  const title = action.kind === "approval" ? "请求确认" : action.kind === "takeover" ? "需要接管电脑" : "需要你的回答";
  let details = `<div class="tool-name">${h(action.toolName)}</div><pre>${h(JSON.stringify(action.parameters, null, 2))}</pre>`;
  if (action.toolName === "save_text_artifact") details = `<p class="tool-name">写入文件 · ${h(action.parameters.name)}</p><pre>${h(action.parameters.text)}</pre>`;
  if (action.toolName === "computer_export_file") details = `<p class="tool-name">从 ${h(botName)} 的电脑保存私有产物</p><pre>${h(action.parameters.path)}</pre>`;
  if (action.toolName === "computer_stage_artifact") details = `<p class="tool-name">复制附件到 ${h(botName)} 的电脑</p>
    <p>${h(action.inputArtifact?.name ?? "任务附件")}</p>`;
  if (action.toolName === "propose_bot_memory") details = `<p class="tool-name">保存为 ${h(botName)} 的私有记忆</p><pre>${h(action.parameters.text)}</pre>`;
  const body = action.kind === "approval" ? `${details}
    <div class="actions"><button class="primary" type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="approve">允许这一次</button>
    <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">拒绝</button></div>`
    : action.kind === "takeover" ? `<p>${h(action.parameters.reason)}</p>${desktopButton(action.botId, botName, action.runId, action.id)}`
      : `<p>${h(action.parameters.question)}</p>${options.length ? `<div class="actions">${options.map((text) =>
        `<button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="answer" data-answer="${h(text)}">${h(text)}</button>`).join("")}</div>`
        : `<form class="inline-form answer-form" data-id="${h(action.id)}"><input name="answer" maxlength="2000" required aria-label="回答"><button type="submit">提交回答</button></form>`}`;
  return `<section class="action-card" data-action-id="${h(action.id)}" aria-label="${title}" tabindex="-1"><h3>${title}</h3>${body}</section>`;
}

export function artifactPreviewButton(file: ArtifactReference, canPreview: boolean) {
  return canPreview && (file.mediaType === "text/plain" || file.mediaType === "text/markdown")
    ? `<button type="button" data-cmd="preview-artifact" data-id="${h(file.id)}" aria-label="${h(`预览 ${file.name}`)}">预览</button>` : "";
}

export function artifactLink(artifact: Artifact, { canPublish = false, canStartTask = false, canPreview = false } = {}) {
  return `<div class="artifact"><a href="/api/artifacts/${segment(artifact.id)}/download" download><span aria-hidden="true">↓</span> ${h(artifact.name)}</a>
    ${artifactPreviewButton(artifact, canPreview)}
    ${artifact.published ? '<span class="muted">已共享</span>' : canPublish ? `<button type="button" data-cmd="publish" data-id="${h(artifact.id)}" data-run="${h(artifact.runId)}">共享到群聊</button>` : ""}
    ${canStartTask ? `<button type="button" data-cmd="task-from-artifact" data-id="${h(artifact.id)}"
      aria-label="${h(`用 ${artifact.name} 新建任务`)}">用此文件新建任务</button>` : ""}</div>`;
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
  controls("文件预览", `<div class="sheet-body"><p data-preview-status role="status" tabindex="-1">正在读取文件…</p>
    <pre hidden></pre><div class="actions"><button type="button" data-preview-retry hidden>重试预览</button>
    <a href="${path}/download" download hidden>下载文件</a></div></div>`, dialog);
  const status = $("[data-preview-status]", dialog);
  const download = $("a", dialog);
  const retry = $<HTMLButtonElement>("[data-preview-retry]", dialog);
  if (alreadyOpen) status.focus();
  retry.onclick = () => void openArtifactPreview(id);
  dialog.addEventListener("close", cancel, { once: true });
  try {
    const response = await request(`${path}/preview`, { signal: controller.signal });
    const preview: ArtifactPreview = await response.json();
    if (!dialog.open || controller.signal.aborted) return;
    $("h2", dialog).textContent = preview.name;
    status.textContent = preview.truncated ? "仅显示文件开头，下载可查看全文。" : "";
    if (!preview.truncated && document.activeElement === status) $("button[data-close]", dialog).focus();
    status.hidden = !preview.truncated;
    const text = $("pre", dialog);
    text.textContent = preview.text;
    text.hidden = false;
    download.hidden = false;
  } catch (error) {
    if (dialog.open && !controller.signal.aborted) {
      status.textContent = error instanceof Error ? error.message : String(error);
      const retryable = !(error instanceof ChatError) || error.status === 0 || error.status === 429 || error.status >= 500;
      retry.hidden = !retryable;
      download.hidden = !(retryable || (error instanceof ChatError && error.status === 415));
    }
  } finally {
    dialog.removeEventListener("close", cancel);
    if (activePreview === controller) activePreview = undefined;
  }
}

export function failure(error: string) {
  const explanations: Record<string, string> = {
    execution_failed: "执行器返回失败。",
    execution_authorization_revoked: "执行权限已撤销。",
    worker_unavailable: "执行器暂时不可用。",
    action_expired: "等待回复超时。", tool_outcome_unknown: "工具执行结果待核对。",
    computer_backend_changed: "电脑后端已切换。请核对已有文件，再从新任务继续。",
    continuation_unavailable: "原任务的继续状态不可用。", host_restarted: "服务重启时中断。",
    memory_context_unavailable: "原任务引用的 Bot 记忆已变更，无法继续。",
    input_artifact_context_unavailable: "原任务引用的文件已失去访问权限，无法继续。",
    worker_disconnected: "执行进程中断。已交付的结果仍可查看。",
    worker_timeout: "执行超时。已交付的结果仍可查看。",
    handoff_invalid: "接力材料或目标无法使用。可在文件列表查看已保存的阶段文件。",
    handoff_bot_unavailable: "接手 Bot 已不在群聊。",
    handoff_policy_denied: "当前接力规则不允许这两个 Bot 交接。",
  };
  return explanations[error] ?? error;
}

export const failureStageName: Record<RunFailureStage, string> = {
  authorization: "校验授权",
  configuration: "检查运行配置",
  context: "准备上下文",
  execution: "执行 Agent",
  human_input: "等待用户",
  tool: "调用工具",
  handoff: "交接任务",
  worker: "连接或恢复 Worker",
};
