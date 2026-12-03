import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { browserGaia, startGaiaBrowser } from "../../../tests/support/gaia-browser.mjs";
import { checkInvoice, documentation, python3Pathlib } from "../../../tests/support/gaia-fixtures.mjs";

async function openChat(t, { address, accessKey, directory }) {
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  const id = t.name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const recording = await recordedContext(browser, id, { viewport: { width: 1100, height: 900 } });
  t.after(async () => { try { await recording.close(); } finally { await browser.close(); } });
  const { context } = recording;
  const page = await context.newPage();
  await page.goto(address);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  const chat = (name) => page.getByRole("heading", { name, exact: true, level: 1 });
  async function select(name) {
    const target = page.getByRole("button", { name, exact: true });
    await target.click();
    await chat(name).waitFor();
  }
  async function send(prompt, file) {
    if (file) {
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Attach files" }).click();
      const files = [file].flat();
      await (await chooser).setFiles(files.map((item) => join(directory, item)));
      for (const item of files) await page.getByRole("button", { name: `Remove reference ${item}`, exact: true }).waitFor();
    }
    await page.getByRole("textbox", { name: "Message" }).fill(prompt);
    await page.getByRole("button", { name: /^Send/ }).click();
  }

  return { page, select, send };
}

test("Chromium GAIA implements, checks and downloads code from an uploaded specification", { timeout: 45_000 }, async (t) => {
  const setup = await startGaiaBrowser(t, { seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  await select("Code exercise");
  await send(browserGaia.code, "invoice-rules.txt");
  await page.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" }).click();
  await page.getByRole("button", { name: "Preview invoice.js" }).click();
  const preview = page.getByRole("dialog", { name: "invoice.js" });
  const source = preview.getByText(/^function totalInCents/);
  await source.waitFor();
  const previewed = await source.textContent();
  await preview.getByRole("button", { name: "Close" }).click();
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("link", { name: /invoice\.js/ }).click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), "invoice.js");
  const downloaded = await readFile(await download.path(), "utf8");
  assert.equal(downloaded, previewed);
  checkInvoice(downloaded);
});

test("Chromium GAIA web search cites the official Python documentation", { timeout: 45_000 }, async (t) => {
  const liveSearch = process.env.HYPERBOT_GAIA_LIVE_BROWSER_SEARCH === "1";
  const setup = await startGaiaBrowser(t, { liveSearch, seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  await select("Web lookup");
  await send(liveSearch ? browserGaia.webLive : browserGaia.web);
  if (liveSearch) {
    const reply = page.getByText(/^encoding\s+https:\/\/docs\.python\.org\//);
    try { await reply.waitFor({ timeout: 18_000 }); }
    catch (error) {
      t.diagnostic(JSON.stringify(await page.locator(".line.answer .message-text").allTextContents()));
      throw error;
    }
    const source = (await reply.textContent()).trim().split(/\s+/).at(-1);
    assert.match(source, python3Pathlib);
    const sourcePage = await page.context().newPage();
    await sourcePage.goto(source, { waitUntil: "domcontentloaded" });
    const signature = sourcePage.locator('[id="pathlib.Path.read_text"]');
    await signature.waitFor();
    assert.match(await signature.textContent(), /encoding/);
    await sourcePage.close();
  } else {
    await page.getByText(`encoding\n${documentation}`, { exact: true }).waitFor();
  }
});

test("Chromium GAIA web search reports a query without official matches", { timeout: 45_000 }, async (t) => {
  const { page, select, send } = await openChat(t, await startGaiaBrowser(t, { seedMailbox: false }));
  await select("Web no match");
  await send(browserGaia.webEmpty);
  await page.getByText("No matching Python documentation found.", { exact: true }).waitFor();
});

test("Chromium GAIA joins the fixture mail reference and uploaded price list", { timeout: 45_000 }, async (t) => {
  const setup = await startGaiaBrowser(t);
  const { page, select, send } = await openChat(t, setup);
  const { reference } = setup;
  await select("Mail lookup");
  await send(browserGaia.mail);
  await page.getByText(reference, { exact: true }).waitFor();

  await select("Mail and file");
  await send(browserGaia.joined, "catalog.txt");
  await page.getByText(`${reference} | GBP 90.00`, { exact: true }).waitFor();
});

test("Composio Gmail in Chromium requires a verified callback and an explicit one-shot search", { timeout: 65_000 }, async (t) => {
  const setup = await startGaiaBrowser(t, { seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  const { client, approveFixtureConnection, mailCalls } = setup;
  await select("Gmail authorization");
  await send(browserGaia.gmail);
  const card = page.getByRole("region", { name: "Gmail search request" });
  await card.getByText('from:ops@example.org subject:"Orchid order confirmed"', { exact: true }).waitFor();
  const action = (await client.listActions())[0];
  const originalChat = new URL(page.url()).hash;
  await assert.rejects(client.resolveAction(action.id, { decision: "answer", text: "forged mail" }), { status: 400 });
  await assert.rejects(client.resolveAction(action.id, { decision: "search_gmail", connectionId: crypto.randomUUID() }), { status: 404 });
  await card.getByRole("button", { name: "Review Gmail access" }).click();
  const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
  await dialog.getByRole("button", { name: "Connect Gmail" }).click();
  const consent = dialog.getByRole("link", { name: "Open Gmail authorization" });
  await consent.waitFor();
  assert.equal(await consent.getAttribute("href"), "https://example.org/mail-consent");
  assert.equal(await approveFixtureConnection({ valid: false }), 400);
  await dialog.getByRole("button", { name: "Refresh after authorizing" }).click();
  await consent.waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Search once" }).count(), 0);
  await assert.rejects(readFile(mailCalls), { code: "ENOENT" });
  assert.equal(await approveFixtureConnection(), 200);
  await dialog.getByRole("button", { name: "Refresh after authorizing" }).click();
  const search = dialog.getByRole("button", { name: "Search once" });
  await search.waitFor();
  await assert.rejects(readFile(mailCalls), { code: "ENOENT" });
  await search.click();
  await page.getByText(setup.reference, { exact: true }).waitFor();
  assert.deepEqual((await readFile(mailCalls, "utf8")).trim().split("\n").map(JSON.parse), [{
    slug: "GMAIL_FETCH_EMAILS", input: { query: 'from:ops@example.org subject:"Orchid order confirmed"', max_results: 5 },
  }]);
  const [connection] = await client.listConnections();
  assert.deepEqual(await client.listConnectionGrants(connection.id), []);
  await assert.rejects(client.resolveAction(action.id, { decision: "search_gmail", connectionId: connection.id }), { status: 409 });
  const completed = await client.waitForRun(action.runId, undefined, AbortSignal.timeout(12_000));
  assert.equal(completed.state, "succeeded", completed.error);
  await page.reload();
  await page.getByText(setup.reference, { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, originalChat);
});

test("Composio Gmail decline resumes the original conversation without reading mail", { timeout: 45_000 }, async (t) => {
  const setup = await startGaiaBrowser(t, { seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  await select("Gmail authorization");
  await send('GAIA-GMAIL. subject:"unshared mail"');
  await page.getByRole("region", { name: "Gmail search request" }).getByRole("button", { name: "Decline" }).click();
  await page.getByText("The user declined this Gmail search.", { exact: true }).waitFor();
  assert.deepEqual(await setup.client.listConnections(), []);
  await assert.rejects(readFile(setup.mailCalls), { code: "ENOENT" });
});

test("Composio Gmail reuses an existing account and reports an empty search", { timeout: 45_000 }, async (t) => {
  const setup = await startGaiaBrowser(t);
  const { page, select, send } = await openChat(t, setup);
  await select("Gmail authorization");
  await send('GAIA-GMAIL. subject:"hyperbot-no-match-fixture"');
  await page.getByRole("button", { name: "Review Gmail access" }).click();
  const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
  await dialog.getByRole("combobox", { name: "Gmail account" }).waitFor();
  assert.equal(await dialog.getByRole("link", { name: "Open Gmail authorization" }).count(), 0);
  await dialog.getByRole("button", { name: "Search once" }).click();
  await page.getByText("Gmail returned no matching messages.", { exact: true }).waitFor();
});

test("Composio Gmail blocks a one-shot approval after the simulated account is revoked", { timeout: 45_000 }, async (t) => {
  const setup = await startGaiaBrowser(t);
  const { page, select, send } = await openChat(t, setup);
  await select("Gmail authorization");
  await send(browserGaia.gmail);
  await page.getByRole("button", { name: "Review Gmail access" }).click();
  const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
  const search = dialog.getByRole("button", { name: "Search once" });
  await search.waitFor();
  const [action] = await setup.client.listActions();
  const [account] = await setup.client.listConnections();
  await setup.client.revokeConnection(account.id);
  assert.equal((await setup.client.listConnections())[0].status, "revoked");
  const response = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/actions/${action.id}` && response.request().method() === "POST");
  await search.click();
  assert.equal((await response).status(), 404);
  assert.deepEqual((await setup.client.listActions()).map(({ id }) => id), [action.id]);
  await assert.rejects(readFile(setup.mailCalls), { code: "ENOENT" });

  await page.reload();
  await page.getByRole("button", { name: "Review Gmail access" }).click();
  await dialog.getByRole("button", { name: "Connect Gmail", exact: true }).waitFor();
  assert.equal(await search.count(), 0);
});

test("HX-05 Gmail authorization resumes the original refund reconciliation and searches exactly once", { timeout: 55_000 }, async (t) => {
  const setup = await startGaiaBrowser(t, { seedMailbox: false });
  const { page, select, send } = await openChat(t, setup);
  const { client, approveFixtureConnection, mailCalls } = setup;
  await select("Refund review");
  await send("GAIA-REFUND. Reconcile the current refund batch with the finance mail. Do not send email.", "refund-batch.csv");
  const card = page.getByRole("region", { name: "Gmail search request" });
  await card.waitFor();
  const [action] = await client.listActions();
  const thread = new URL(page.url()).hash;
  await card.getByRole("button", { name: "Review Gmail access" }).click();
  const dialog = page.getByRole("dialog", { name: "Gmail through Composio" });
  await dialog.getByRole("button", { name: "Connect Gmail" }).click();
  await dialog.getByRole("link", { name: "Open Gmail authorization" }).waitFor();
  assert.equal(await approveFixtureConnection(), 200);
  assert.equal(await approveFixtureConnection(), 200);
  assert.equal((await client.listConnections()).length, 1);
  await page.reload();
  await card.getByRole("button", { name: "Review Gmail access" }).click();
  assert.equal((await client.listActions())[0].id, action.id);
  const search = dialog.getByRole("button", { name: "Search once" });
  await search.waitFor();
  await assert.rejects(readFile(mailCalls), { code: "ENOENT" });
  await search.click();
  const expected = "T2 duplicates T1 | GBP 70.00 | CSV rows 2, 3, 4 | finance-refund-thread-17";
  await page.getByText(expected, { exact: true }).waitFor();
  assert.equal((await client.waitForRun(action.runId, undefined, AbortSignal.timeout(10_000))).output, expected);
  assert.equal(new URL(page.url()).hash, thread);
  assert.deepEqual((await readFile(mailCalls, "utf8")).trim().split("\n").map(JSON.parse), [{
    slug: "GMAIL_FETCH_EMAILS", input: { query: 'from:finance@example.org subject:"refund reconciliation"', max_results: 5 },
  }]);
});


test("HX-01 approved mail, invoice credits and actual receipts reconcile North purchases in Chat", { timeout: 58_000 }, async (t) => {
  const setup = await startGaiaBrowser(t);
  const { page, select, send } = await openChat(t, setup);
  await select("Mail and invoices");
  for (const [file, expected] of [
    ["warehouse-receipts.csv", "PO-17,540,-108,0,432,0,approval-north-17|INV17|CN17|W17-A|W17-B"],
    ["warehouse-return.csv", "PO-17,540,-108,-36,396,0,approval-north-17|INV17|CN17|W17-B|W17-A|W17-R|deduction-17"],
  ]) {
    if (file === "warehouse-return.csv") await page.getByRole("button", { name: "New conversation", exact: true }).click();
    const response = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith("/dispatch"));
    await send("GAIA-PAYABLE. Reconcile November North purchases. Prepare an evidence CSV and do not pay.",
      ["purchase-invoices.pdf", file]);
    const { runs: [run] } = await (await response).json();
    await page.getByRole("region", { name: "Approval required" }).getByRole("button", { name: "Allow once" }).click();
    assert.equal((await setup.client.waitForRun(run.id, undefined, AbortSignal.timeout(12_000))).output, "Reconciliation ready for review.");
    const [report] = await setup.client.listArtifacts(run.id);
    assert.equal(await (await setup.client.downloadArtifact(report.id)).text(),
      ["order,invoice,credit,deduction,net,held,evidence", expected, "PO-18,108,0,0,0,108,INV18|no-receipt"].join("\n"));
  }
  const calls = (await readFile(setup.mailCalls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map(({ slug }) => slug), ["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_EMAILS"]);
});
