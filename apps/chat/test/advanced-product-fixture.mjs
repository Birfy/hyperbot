import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { createChatApp } from "../dist/server.js";
import { token } from "./advanced-sdk-fixture.mjs";

export const completed = (runId, output) => ({ protocol: 1, runId, output });

export function approvalForFile(runId, name, text) {
  return { protocol: 1, runId, continuation: "product-review", tools: [{
    name: "save_text_artifact", parameters: { name, format: "markdown", text }, callId: "file", interruptId: "approval",
  }] };
}

export async function eventually(check) {
  const signal = AbortSignal.timeout(8_000);
  for (;;) {
    signal.throwIfAborted();
    const found = await check();
    if (found) return found;
    await sleep(30, undefined, { signal });
  }
}

export async function browserHarness(t, baseUrl, credential = token) {
  const accessKey = randomUUID();
  const app = createChatApp({ baseUrl, credential, accessKey });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  const tabs = [];
  t.after(async () => {
    try { for (const tab of tabs) await tab.close(); }
    finally { try { await browser.close(); } finally { await app.close(); } }
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  return async (recordingName, route, options) => {
    const recording = await recordedContext(browser, recordingName, options);
    tabs.push(recording);
    const page = await recording.context.newPage();
    page.setDefaultTimeout(9_000);
    await page.goto(address + route);
    await page.getByLabel("Access key").fill(accessKey);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.locator("#workspace").waitFor();
    return { page, context: recording.context };
  };
}

export function approvalCard(page) {
  return page.getByRole("region", { name: "Approval required" });
}

export async function send(page, text) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: /^Send/ }).click();
}
