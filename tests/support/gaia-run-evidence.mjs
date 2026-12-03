import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const terminal = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const researchTools = new Set(["web_search", "fetch_webpage"]);
const unavailable = new Set(["unavailable", "invalid_url", "missing_credentials"]);

export function officialAttemptDirectory(root, attempt = "1") {
  const number = Number(attempt);
  if (!/^[1-9][0-9]*$/.test(attempt) || !Number.isSafeInteger(number)) {
    throw new Error("HYPERBOT_GAIA_OFFICIAL_ATTEMPT must be a positive integer");
  }
  return number === 1 ? root : join(root, "attempts", attempt);
}

export async function lockOfficialAttempt(directory) {
  await mkdir(join(directory, "outcomes"), { recursive: true, mode: 0o700 });
  const lock = join(directory, ".running");
  await mkdir(lock).catch(error => {
    if (error.code === "EEXIST") throw new Error("This GAIA attempt is already running");
    throw error;
  });
  return () => rm(lock, { recursive: true });
}

export async function pendingOfficialCases(entries, directory, resume) {
  const pending = [];
  for (const entry of entries) {
    const receipt = await stat(join(directory, "outcomes", `${entry.id}.json`), { throwIfNoEntry: false });
    if (!receipt) pending.push(entry);
    else if (!resume) throw new Error("GAIA attempt already has case receipts; use resume or start a separate attempt");
  }
  return pending;
}

export async function awaitOfficialRun(client, id, signal, { computer = false, fileGrants = [], onApproval } = {}) {
  try {
    while (true) {
      signal?.throwIfAborted();
      const run = await client.getRun(id, signal);
      if (terminal.has(run.state)) return run;
      if (!computer && run.state === "waiting_computer") throw new Error(run.state);
      if (run.state === "waiting_user") {
        if (!computer && !fileGrants.length) throw new Error(run.state);
        const pending = (await client.listActions(id)).find(action => action.status === "pending");
        if (!pending || pending.runId !== id || pending.kind !== "approval") throw new Error(run.state);
        const stage = computer && pending.toolName === "computer_stage_artifact"
          && pending.inputArtifact?.id && pending.inputArtifact.id === pending.parameters.artifact_id;
        const file = fileGrants.includes(pending.toolName) && (pending.toolName === "sandbox_python_file"
          || (computer && pending.toolName === "computer_export_file"));
        if (!stage && !file) throw new Error(run.state);
        await client.resolveAction(pending.id, { decision: "approve" });
        onApproval?.({ id: pending.id, tool: pending.toolName });
      }
      await sleep(500, undefined, { signal });
    }
  } catch (error) {
    if (signal?.aborted) throw new Error(signal.reason?.name === "TimeoutError" ? "run_deadline" : "run_cancelled", { cause: error });
    throw error;
  }
}

const webReaders = new Set(["fetch_webpage", "web_fetch", "computer_fetch_url"]);
const readStatuses = new Set(["ok", "empty", "http_error", "unavailable", "invalid_url", "unsupported_type",
  "passage_not_found", "redirect_limit", "retrieval_budget_exhausted"]);

function readOutcome(receipt) {
  if (receipt.status !== "complete") return "tool_incomplete";
  if (receipt.name === "web_fetch") {
    const header = /^Fetched https?:\/\/[^\r\n]+ \(HTTP ([1-5]\d{2})\)(?:\r?\n|$)/u.exec(receipt.content);
    if (header) return header[1].startsWith("2") ? "http_2xx" : "http_non_2xx";
  }
  try {
    const value = JSON.parse(receipt.content);
    if (readStatuses.has(value?.status)) return value.status;
  } catch { /* Older providers can return plain text. */ }
  return "unclassified";
}

// A batch read has one tool receipt but a separate retrieval outcome for every requested URL.
function* pageReceipts(receipts) {
  for (const receipt of receipts) {
    if (receipt.name === "fetch_webpage" && receipt.status === "complete" && receipt.content?.startsWith("Artifact ID: ")) {
      try {
        const { pages } = JSON.parse(receipt.content.slice(receipt.content.indexOf("\n") + 1));
        if (Array.isArray(pages) && pages.length && pages.every(page => readStatuses.has(page?.status))) {
          for (const page of pages) yield { ...receipt, content: JSON.stringify(page) };
          continue;
        }
      } catch { /* A truncated receipt still counts as a call with an unknown outcome. */ }
    }
    yield receipt;
  }
}

export function evidenceOutcomes(result, receipts) {
  const research = { new: 0, repeated: 0, empty: 0, unavailable: 0, budgetExhausted: 0 };
  const webReads = {};
  const failed = { failed: 0, denied: 0, unknown: 0 };
  for (const receipt of pageReceipts(receipts)) {
    if (webReaders.has(receipt.name)) {
      const counts = webReads[receipt.name] ??= {};
      const outcome = readOutcome(receipt);
      counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
    if (Object.hasOwn(failed, receipt.status)) failed[receipt.status]++;
    if (receipt.status !== "complete" || !researchTools.has(receipt.name)) continue;
    let data;
    try { data = JSON.parse(receipt.content); } catch { continue; }
    if (!data || typeof data !== "object") continue;
    if (data.status === "retrieval_budget_exhausted") research.budgetExhausted++;
    else if (unavailable.has(data.status)) research.unavailable++;
    else if (data.status === "empty") research.empty++;
    else if (data.status === "ok") {
      const progress = receipt.name === "fetch_webpage"
        ? (data.reused === true ? 0 : 1)
        : data.research?.newSources;
      if (progress === 0) research.repeated++;
      else if (Number.isSafeInteger(progress) && progress > 0) research.new += progress;
    }
  }
  return {
    research,
    webReads,
    toolFailures: failed,
    delivery: result.state === "succeeded" ? (result.browserVerified ? "verified" : "unverified") : "not_reached",
  };
}
