import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { createContext, Script } from "node:vm";
import { chromium } from "playwright";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { gaiaCases } from "./gaia-100-cases.mjs";
import { acceptanceModel, makeAttachment, startAcceptance } from "./gaia-100-fixture.mjs";

const button = (scope, name) => scope.getByRole("button", { name, exact: typeof name === "string" });
const answerText = ".line.answer .message-text";
const filter = process.env.HYPERBOT_GAIA_CASE ? new RegExp(process.env.HYPERBOT_GAIA_CASE) : undefined;
const recordingRoot = resolve(process.env.HYPERBOT_BROWSER_RECORDINGS || "test-results/gaia-100/cases");
process.env.HYPERBOT_BROWSER_RECORDINGS = recordingRoot;
// These holds are for viewers. The test waits for DOM and network evidence separately.
const holdBeforeActionMs = 750;
const holdVerifiedStateMs = 1_800;

async function recordedClick(target) {
  await target.click({ trial: true });
  await pause(holdBeforeActionMs);
  await target.click();
}

async function send(page, input) {
  await page.getByRole("textbox", { name: "Message" }).fill(input);
  await recordedClick(button(page, /^Send/));
}

async function seeAnswer(page, entry, live, runId) {
  const locale = {
    decline: ["文件已被拒绝。", "已拒绝保存文件。"],
    code: ["已保存 solution.js。"],
    schedule: ["随访已排定。"],
    desktop: ["电脑已交还给 Bot。"],
    memory: ["偏好已保存。"],
  };
  const accepted = live && locale[entry.kind]
    ? [entry.expected, ...locale[entry.kind]]
    : [entry.expected];
  const turn = page.locator(`[data-run-anchor="${runId}"]`);
  const final = turn.locator(`${answerText}:not([data-stream-output])`);
  const failure = turn.locator('[data-state="failed"], [data-state="cancelled"], [data-state="interrupted"]');
  const outcome = await final.or(failure).first().textContent();
  const currency = live && (entry.kind === "join" || entry.id === "HB-003");
  const normalize = value => {
    const answer = value.trim().replace(/[\x60*]/g, "").replace(/\s+/g, " ");
    return currency ? answer.replace(/(?:\bGBP\s+|£\s*)(?=\d)/gi, "") : answer;
  };
  let matches = accepted.some(answer => normalize(outcome) === normalize(answer));
  if (live && entry.kind === "web" && entry.url) {
    const [answer, source] = outcome.trim().split(/\r?\n+/);
    matches ||= source?.trim() === entry.url
      && new RegExp(`(?<![\\w])${RegExp.escape(entry.answer)}(?![\\w])`, "i").test(answer);
  }
  if (live && entry.kind === "read") {
    const lines = outcome.trim().split(/\r?\n+/).map(line => normalize(line)).filter(Boolean);
    matches ||= lines.at(-1) === normalize(entry.expected);
  }
  if (live && entry.kind === "ask" && entry.steer) {
    const subject = entry.answer === "Markdown" ? /new joiners/i : /British spelling/i;
    matches ||= normalize(outcome).startsWith(`Selected: ${entry.answer}`) && subject.test(outcome);
  }
  assert(matches,
    `Expected ${JSON.stringify(entry.expected)}. Received ${JSON.stringify(outcome)}.`);
}

async function allow(page, name = "Allow once") {
  await recordedClick(button(page.getByRole("region", { name: "Approval required" }), name));
}

async function verifyCode(page, entry) {
  await button(page, `Preview ${entry.outputFile}`).click();
  const preview = page.getByRole("dialog", { name: entry.outputFile });
  const source = (await preview.locator("pre").textContent()).trim().replace(/^\x60{3}(?:javascript|js)?\s*|\s*\x60{3}$/gi, "");
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  new Script(source).runInContext(context, { timeout: 250 });
  for (const [input, expected] of entry.checks) {
    const result = new Script(`JSON.stringify(solve(${JSON.stringify(input)}))`).runInContext(context, { timeout: 250 });
    assert.deepEqual(JSON.parse(result), expected);
  }
  await pause(holdVerifiedStateMs);
  await button(preview, "Close").click();
}

function casePrompt(entry, live) {
  const intro = `[${entry.id}] ${entry.prompt}`;
  if (!live) return intro;
  const guidance = {
    read: "Use the attachment reader. Return only the answer.",
    image: "Use the attachment reader to view the image. Respond in lowercase with the requested color or colors only.",
    web: `Use web_search and include ${entry.id} verbatim as the first word of its query. Copy the matching result's answer excerpt onto the first line and its URL onto the second. Use plain text without extra explanation. If there's no source, reply only “No verified source”.`,
    mail: "Use the already connected GMAIL_FETCH_EMAILS tool to search for the order.",
    join: "Use the already connected GMAIL_FETCH_EMAILS tool and use the attachment reader for the catalog. Return only the requested line.",
    code: "Use save_text_artifact with format text, a standalone function declaration named solve, and no example calls. After approval reply only “Saved solution.js.”",
    ask: `Use ask_user with question “${entry.question}” and choices ${entry.options?.join(" and ")}. After my selection reply as “Selected: <choice>”. If I send a follow-up instruction before choosing, append it verbatim after a space, a vertical bar, and a space.`,
    decline: "Use save_text_artifact. If I decline, reply only “File was declined.”",
    memory: "Use propose_bot_memory with the exact preference above. After approval reply only “Preference saved.”",
    handoff: "Use the delegate tool to hand off to Reviewer. Begin the public draft with “Draft:”. In your instruction, ask Reviewer to start their public reply with “Review:” and give one specific suggestion tied to the draft.",
    schedule: "Use schedule_follow_up, with the exact name and instruction above. Once I approve it, reply only “Follow-up scheduled.”",
    desktop: "Use computer_request_takeover immediately. After I return control reply only “Computer returned to the Bot.”",
  }[entry.kind];
  return guidance ? intro + "\n\n" + guidance : intro;
}

function expectedOutcome(entry, model) {
  return entry.kind === "handoff" && model.mode === "live"
    ? "Operator posts a draft and Reviewer posts a specific suggestion."
    : entry.expected;
}

async function runCase(page, entry, state, model, evidence) {
  await page.goto(state.address);
  await page.getByLabel("Access key").fill(state.accessKey);
  await button(page, "Continue").click();
  if (entry.kind === "handoff") {
    await button(page, `${entry.id} review room`).click();
  } else {
    await page.getByRole("heading", { name: "Operator", level: 1, exact: true }).waitFor();
    const previous = new URL(page.url()).hash;
    await button(page, "New conversation").click();
    await page.waitForFunction(hash => location.hash !== hash, previous);
  }
  const attachment = await makeAttachment(entry, state.directory);
  if (attachment) {
    const chooser = page.waitForEvent("filechooser");
    await button(page, "Attach files").click();
    await (await chooser).setFiles([attachment]);
    await button(page, `Remove reference ${entry.file}`).waitFor();
  }
  const dispatch = page.waitForResponse(res => res.request().method() === "POST"
    && res.url().endsWith(entry.kind === "handoff" ? "/messages" : "/dispatch"));
  await send(page, casePrompt(entry, model.mode === "live"));
  const { runs } = await (await dispatch).json();
  assert.equal(runs.length, 1);
  evidence.runId = runs[0].id;

  switch (entry.kind) {
    case "code":
    case "memory":
      await allow(page);
      break;
    case "schedule":
      await recordedClick(button(page.getByRole("region", { name: "Schedule follow-up" }), "Create schedule"));
      break;
    case "decline":
      await allow(page, "Deny");
      break;
    case "ask": {
      const card = page.getByRole("region", { name: "Your answer is needed" });
      await card.getByText(new RegExp("^" + RegExp.escape(entry.question) + "[.!?]?$", "i")).waitFor();
      if (entry.steer) {
        const response = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/dispatch"));
        await send(page, entry.steer);
        const receipt = await (await response).json();
        assert.equal(receipt.runs.length, 0);
        assert.equal(receipt.steering?.runId, evidence.runId);
        evidence.steeringId = receipt.steering.id;
      }
      await recordedClick(button(card, entry.answer));
      break;
    }
    case "desktop": {
      await recordedClick(button(page.getByRole("region", { name: "Computer takeover needed" }), "Open computer and take over"));
      const panel = page.getByRole("dialog", { name: "Operator's computer" });
      await button(panel, "Take over").click();
      await panel.getByRole("img", { name: "Bot computer screen" }).waitFor();
      await page.waitForFunction(() => document.querySelector("#desktop-frame")?.naturalWidth > 0);
      await recordedClick(button(panel, "Return computer"));
      await panel.waitFor({ state: "hidden" });
      break;
    }
  }
  if (entry.kind !== "handoff") await seeAnswer(page, entry, model.mode === "live", evidence.runId);
  if (entry.kind === "decline") {
    assert.equal(await button(page, `Preview ${entry.outputFile}`).count(), 0);
    assert.equal((await state.client.listArtifacts(evidence.runId)).length, 0);
  }
  if (entry.kind === "handoff") {
    const draft = model.mode === "live" ? /^Draft:\s*.{12}/is : entry.draft;
    const review = model.mode === "live" ? /^Review:\s*.{12}/is : entry.review;
    for (const [content, author] of [[draft, "Operator"], [review, "Reviewer"]]) {
      const turn = page.locator("article").filter({ has: page.locator(answerText).filter({ hasText: content }) });
      await turn.getByText(author, { exact: true }).waitFor();
    }
  }
  await pause(holdVerifiedStateMs);
  if (entry.kind === "code") await verifyCode(page, entry);
  if (entry.kind === "memory") {
    await button(page, "Settings").click();
    const panel = page.getByRole("dialog", { name: "Operator settings" });
    await panel.getByRole("tab", { name: "Memory", exact: true }).click();
    await panel.getByText(entry.memory, { exact: true }).waitFor();
    await pause(holdVerifiedStateMs);
  }
  if (entry.kind === "schedule") {
    await button(page, "Automations").click();
    await page.getByRole("dialog", { name: "Automations" }).getByText(entry.label, { exact: true }).waitFor();
    await pause(holdVerifiedStateMs);
  }
}

test("GAIA-inspired Hyperbot browser workflows", { timeout: 2_000_000 }, async (t) => {
  const model = acceptanceModel();
  assert.equal(gaiaCases.length, 100);
  const candidates = process.env.HYPERBOT_GAIA_INCLUDE_REASONING === "1"
    ? gaiaCases : gaiaCases.filter(entry => entry.category !== "Reasoning");
  const matching = candidates.filter(entry => !filter || filter.test(entry.id));
  const selected = process.env.HYPERBOT_GAIA_QUICK === "1"
    ? matching.filter((entry, index) => matching.findIndex(other => other.kind === entry.kind) === index)
    : matching;
  assert(selected.length);
  await mkdir(recordingRoot, { recursive: true });
  await writeFile(join(recordingRoot, "case-plan.json"), JSON.stringify(selected.map(entry =>
    ({ id: entry.id, category: entry.category, level: entry.level, input: casePrompt(entry, model.mode === "live"),
      expected: expectedOutcome(entry, model), file: entry.file })), null, 2) + "\n");
  const realDesktop = selected.some(entry => entry.kind === "desktop");
  const state = await startAcceptance(t, { realDesktop, model });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  for (const entry of selected) {
    await t.test(`${entry.id} ${entry.category}`, { timeout: model.mode === "live" ? 150_000 : 30_000 }, async () => {
      const recording = await recordedContext(browser, entry.id);
      const page = await recording.context.newPage();
      page.setDefaultTimeout(model.mode === "live" ? 55_000 : 9_000);
      const pageErrors = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const start = Date.now();
      let status = "failed";
      let failure;
      const evidence = {};
      try {
        await runCase(page, entry, state, model, evidence);
        if (model.mode === "live") {
          const usage = await state.client.runUsage(evidence.runId);
          evidence.modelUsage = usage.totals;
          assert(usage.totals.calls > 0, "Expected native Agent Core model usage for this run");
          if (entry.kind === "handoff") {
            const { childRunId } = await state.client.getRun(evidence.runId);
            assert(childRunId, "Expected a separate Reviewer run");
            const reviewer = await state.client.runUsage(childRunId);
            evidence.reviewer = { runId: childRunId, usage: reviewer.totals };
            assert(reviewer.totals.calls > 0, "Expected native Agent Core model usage for the Reviewer run");
          }
        }
        assert.deepEqual(pageErrors, []);
        status = "passed";
      } catch (error) {
        failure = error.message;
        evidence.visibleAnswers = await page.locator(answerText).allTextContents().catch(() => []);
        await page.screenshot({ path: join(recording.directory, "failure.png") }).catch(() => {});
        if (evidence.runId) {
          if (model.mode === "live") {
            const usage = await state.client.runUsage(evidence.runId).catch(() => null);
            evidence.modelUsage = usage?.totals;
          }
          const run = await state.client.getRun(evidence.runId).catch(() => null);
          if (run) {
            evidence.runState = run.state;
            evidence.runError = run.error;
            evidence.runOutput = run.output;
            if (!["succeeded", "failed", "cancelled", "interrupted"].includes(run.state)) {
              await state.client.cancelRun(run.id, run.attempt).catch(() => {});
            }
          }
        }
        throw error;
      } finally {
        if (evidence.steeringId) {
          const updates = await state.client.runSteering(evidence.runId).catch(() => []);
          evidence.steering = updates.find(({ id }) => id === evidence.steeringId);
        }
        await recording.close();
        await writeFile(join(recording.directory, "result.json"),
          JSON.stringify({ id: entry.id, category: entry.category, level: entry.level, prompt: entry.prompt,
            expected: expectedOutcome(entry, model), status, elapsedMs: Date.now() - start, agent: "Jiuwen Agent Core",
            model: { mode: model.mode, name: model.name, endpoint: model.url?.origin }, desktop: entry.kind === "desktop" ? "real Linux" : undefined,
            evidence, failure }, null, 2) + "\n");
      }
    });
  }
  if (realDesktop) await state.client.sleepComputer(state.operator.id);
});
