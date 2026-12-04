import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { browserHarness, approvalCard, eventually } from "../../apps/chat/test/advanced-product-fixture.mjs";
import { answer, modelTurn, postFiles } from "../../apps/chat/test/advanced-product-native-fixture.mjs";
import { officeProduct, renderOffice, runOffice } from "../../apps/chat/test/advanced-product-office-fixture.mjs";
import { finish, token } from "../../apps/chat/test/advanced-sdk-fixture.mjs";
import { DockerComputerBackend, desktopContainerName } from "../../packages/computer/dist/docker-computer.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { ComputerManager } from "../../packages/execution/dist/computers.js";
import { Store } from "../../packages/persistence/dist/index.js";
import { FileArtifactStore } from "../../packages/persistence/dist/artifacts.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { createDesktopTestApi } from "../support/computer-lifecycle.mjs";

const exec = promisify(execFile);
const cli = process.env.HYPERBOT_DOCKER_COMMAND ?? "docker";
const image = process.env.HYPERBOT_DESKTOP_IMAGE ?? "hyperbot-desktop:test";
const site = "http://127.0.0.1:8765";
const tools = ["computer_browser_input", "computer_browser_read", "computer_export_file", "computer_request_takeover", "computer_view"];
const value = (name, args) => ({ name, args });
const navigator = (path) => value("computer_browser_input", { operation: "open", url: site + path });
const inspect = (tab) => value("computer_browser_read", { operation: "inspect", tab_id: tab.tab_id });
const browserAction = (operation, tab, current, args) => value("computer_browser_input", {
  operation, tab_id: tab.tab_id, expected_url: current.split("\n", 1)[0], ...args,
});
const fill = (tab, current, name, text) => browserAction("fill", tab, current, { name, text });
const click = (tab, current, name, role = "button") => browserAction("click", tab, current, { name, role });
const takeOver = (reason) => value("computer_request_takeover", { reason });
const exportFile = (name) => value("computer_export_file", { path: "Downloads/" + name });
const run = async (...args) => (await exec(cli, args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();

async function launchSite(container, path = "tests/support/nightly-desktop-site.py") {
  await run("cp", path, `${container}:/home/desktop/hx-site.py`);
  await run("exec", "-d", container, "python3", "/home/desktop/hx-site.py");
  await eventually(() => run("exec", container, "curl", "-fsS", site + "/health").catch(() => undefined));
}

async function browserEvents(container) {
  const output = await run("exec", container, "cat", "/home/desktop/hx-browser-events.jsonl");
  return output.split("\n").filter(Boolean).map(JSON.parse);
}

async function saveFrame(client, bot, testId, file) {
  const root = process.env.HYPERBOT_BROWSER_RECORDINGS;
  if (!root) return;
  const folder = join(root, testId);
  await mkdir(folder, { recursive: true });
  const frame = await client.computerFrame(bot.id, AbortSignal.timeout(8_000));
  assert.equal(frame.headers.get("content-type"), "image/png");
  await writeFile(join(folder, file), Buffer.from(await frame.arrayBuffer()));
}

async function removeDesktop(name) {
  await run("rm", "-f", name).catch(() => {});
  await run("volume", "rm", name + "-home").catch(() => {});
  await run("network", "rm", name + "-network").catch(() => {});
}

async function desktopSuite(t, plan, { capacity = 2, clock = Date.now } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-real-hx-"));
  const names = new Set();
  const running = new Map();
  const calls = [];
  const store = new Store(join(directory, "state.sqlite"));
  const backend = new DockerComputerBackend(image, cli);
  async function advance(runId, receipt) {
    try {
      const current = running.get(runId);
      const step = await current.iterator.next(receipt);
      if (step.done) {
        running.delete(runId);
        return { protocol: 1, runId, output: step.value };
      }
      const { name, args } = step.value;
      calls.push({ runId, name, args });
      assert(current.tools.has(name), `The runtime did not offer ${name}`);
      const id = "step-" + ++current.step;
      return { protocol: 1, runId, continuation: id, tools: [{ name, parameters: args, callId: id, interruptId: id }] };
    } catch (error) {
      t.diagnostic(error.stack);
      for (const container of names) {
        const { stdout, stderr } = await exec(cli, ["logs", "--tail", "20", container], { timeout: 3_000 })
          .catch(() => ({ stdout: "", stderr: "" }));
        if (stdout || stderr) t.diagnostic((stdout + stderr).trim());
      }
      throw error;
    }
  }
  const api = await createDesktopTestApi({
    store, token, memories: store, logger: false, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    artifacts: new FileArtifactStore(join(directory, "artifacts")), maxActiveRuns: 1, computers: new ComputerManager(store, backend, capacity, 600_000, clock),
    runtime: {
      async execute(request) {
        running.set(request.runId, { iterator: plan(request), tools: new Set(request.tools?.map(({ name }) => name)), step: 0 });
        return advance(request.runId);
      },
      async resume(runId, _continuation, [receipt]) { return advance(runId, receipt); },
    },
  });
  t.after(async () => {
    try { await api.close(); }
    finally {
      for (const name of names) await removeDesktop(name);
      await rm(directory, { recursive: true, force: true });
    }
  });
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(address, token);
  async function bot(name, enabledTools = tools, ready = true, owner = client) {
    const actor = await owner.createBot(name, "Perform only the requested isolated desktop workflow.", { enabledTools });
    const computer = await owner.botComputer(actor.id);
    names.add(desktopContainerName(computer.id));
    if (ready) assert.equal((await owner.wakeComputer(actor.id)).state, "ready");
    return { actor, computer, container: desktopContainerName(computer.id) };
  }
  return { client, address, directory, bot, calls };
}

function succeeded(receipt) {
  assert(receipt?.ok, receipt?.content);
  return receipt.content;
}

function* open(path) {
  const tab = JSON.parse(succeeded(yield navigator(path)));
  assert(tab.tab_id, `Expected a browser tab for ${path}, got ${JSON.stringify(tab)}`);
  return tab;
}

function* look(tab) {
  let receipt = yield inspect(tab);
  for (let retry = 0; retry < 2 && !receipt.ok && receipt.content.includes('"tool_read_failed"'); retry++) {
    receipt = yield inspect(tab);
  }
  return succeeded(receipt);
}

function* press(tab, current, text, role) {
  succeeded(yield click(tab, current, text, role));
  return yield* look(tab);
}

function* enter(tab, current, name, text) {
  succeeded(yield fill(tab, current, name, text));
}

async function startChat(t, lab, actor, id) {
  const conversation = await lab.client.createConversation(actor.id);
  const openChat = await browserHarness(t, lab.address);
  const { page } = await openChat(id, `/#bot/${actor.id}/${conversation.id}`);
  const task = await lab.client.sendMessage(conversation.id, id, randomUUID());
  return { page, task, conversation };
}

async function pendingDesktop(client, id, type, timeout = 80_000) {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    const found = (await client.listActions(id)).find(({ toolName }) => toolName === type);
    if (found) return found;
    const run = await client.getRun(id);
    assert(!["succeeded", "interrupted", "failed", "cancelled"].includes(run.state), `Expected ${type}, got ${run.state} (${run.error})`);
    await sleep(100, undefined, { signal });
  }
}

async function authorizeExport(lab, page, task, name, download) {
  const approval = await pendingDesktop(lab.client, task.id, "computer_export_file");
  assert.equal(approval.toolName, "computer_export_file");
  assert.equal(approval.parameters.path, "Downloads/" + name);
  if (download) {
    // Chromium can expose the final filename before releasing its temporary hard link.
    const probe = `from pathlib import Path
import stat, sys, time
path = Path(sys.argv[1])
info = path.lstat()
ready = (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
         time.time_ns() - info.st_mtime_ns >= 500_000_000 and path.read_bytes() == sys.argv[2].encode())
sys.exit(0 if ready else 1)`;
    await eventually(() => run("exec", download.container, "python3", "-c", probe,
      `/home/desktop/Downloads/${name}`, download.csv).then(() => true, () => false));
  }
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
}

test("HX-09 real Chromium filters, paginates, checks invoice frames and exports open April exceptions", { timeout: 150_000 }, async (t) => {
  const csv = "branch,id,amount\nNorth,A04,600\nSouth,B12,801\nSouth,B25,510\n";
  const lab = await desktopSuite(t, function* ({ input }) {
    const variant = input.includes("reordered") ? "reordered" : "original";
    const tab = yield* open("/audit?variant=" + variant);
    yield* enter(tab, tab.url, "Period", "April");
    yield* enter(tab, tab.url, "Case status", "Open");
    yield* enter(tab, tab.url, "Amount greater than", "500");
    let current = yield* press(tab, tab.url, "Apply filters");
    const pages = Array.from(current.matchAll(/link "Page (\d+)"/g), match => Number(match[1]));
    const missing = [];
    for (const number of pages) {
      if (number > 1) current = yield* press(tab, current, `Page ${number}`, "link");
      const rows = Array.from(current.matchAll(/Row ([A-Z]\d\d) £\d+/g), match => match[1]);
      for (const id of rows) {
        const invoice = yield* press(tab, current, `Check ${id}`, "link");
        assert.match(invoice, /\biframe\b/);
        const record = yield* press(tab, invoice, "Open source document", "link");
        if (!/Signed invoice/.test(record)) missing.push(id);
        current = yield* press(tab, record, "Return to filtered results", "link");
      }
    }
    assert.match(current, /Export CSV/);
    const download = JSON.parse(succeeded(yield navigator(`/audit-export?variant=${variant}`)));
    assert.equal(download.status, "download_started");
    assert.match(succeeded(yield exportFile(download.suggested_filename)), /^Artifact ID: [a-f0-9-]{36}\n/);
    return "Missing original invoices: " + missing.sort().join(", ") + ".";
  });
  for (const [variant, filename, lastPage] of [["original", "april-exceptions.csv", 3], ["reordered", "april-exceptions-reordered.csv", 4]]) {
    const { actor, container } = await lab.bot(`Warehouse auditor (${variant})`);
    await launchSite(container);
    const { task, page } = await startChat(t, lab, actor, `HX-09 ${variant}`);
    await authorizeExport(lab, page, task, filename, { container, csv });
    const done = await finish(lab.client, task.id, t.signal);
    assert.equal(done.state, "succeeded", done.error ?? done.state);
    assert.equal(done.output, "Missing original invoices: B12, B25.");
    const files = await lab.client.listArtifacts(task.id);
    assert.deepEqual(files.map(({ name }) => name), [filename]);
    const [file] = files;
    assert.equal(await (await lab.client.downloadArtifact(file.id)).text(), csv);
    const log = await browserEvents(container);
    assert(log.some(([kind, page, filtered]) => kind === "audit" && page === lastPage && filtered));
    for (const id of ["A04", "B12", "B25"]) assert(log.some(([kind, key]) => kind === "invoice document" && key === id));
  }
});

test("HX-10 real handback checks the dedicated account and British order, and stops on the £207 preview", { timeout: 110_000 }, async (t) => {
  const lab = await desktopSuite(t, function* () {
    const tab = yield* open("/login");
    assert.match(yield* look(tab), /Dedicated test account/);
    succeeded(yield takeOver("Sign in with the dedicated account before returning control"));
    const seen = yield* look(tab);
    assert.match(seen, /Similar order PO-341/);
    const order = yield* press(tab, seen, "Open British purchase PO-340", "link");
    assert.match(order, /PO-340 · UK · fixture-purchaser/);
    assert.match(order, /3 units at £65 with £12 shipping/);
    const preview = yield* press(tab, order, "Save preview", "link");
    assert.match(preview, /£207/);
    succeeded(yield value("computer_view", {}));
    return "British purchase PO-340: £207, preview only.";
  });
  const { actor, container } = await lab.bot("Purchase owner");
  await launchSite(container);
  const { task, page } = await startChat(t, lab, actor, "HX-10");
  const pending = await pendingDesktop(lab.client, task.id, "computer_request_takeover");
  const card = page.getByRole("region", { name: "Computer takeover needed" });
  await card.getByRole("button", { name: "Open computer and take over" }).click();
  const dialog = page.getByRole("dialog", { name: `${actor.name}'s computer` });
  const response = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/computer/lease"));
  await dialog.getByRole("button", { name: "Take over", exact: true }).click();
  const lease = await (await response).json();
  assert.equal((await lab.client.botComputer(actor.id)).runId, task.id);
  const before = lab.calls.length;
  await lab.client.sendComputerInput(actor.id, lease.token, { type: "text", text: "fixture-purchaser" });
  await lab.client.sendComputerInput(actor.id, lease.token, { type: "key", keys: ["Enter"] });
  await eventually(async () => (await browserEvents(container)).some(([kind]) => kind === "signed in"));
  assert.equal(lab.calls.length, before);
  assert.equal((await lab.client.listActions(task.id))[0].id, pending.id);
  await dialog.getByRole("button", { name: "Return computer" }).click();
  assert.equal((await finish(lab.client, task.id)).output, "British purchase PO-340: £207, preview only.");
  const events = await browserEvents(container);
  assert(events.some(([kind, ref, amount]) => kind === "preview" && ref === "PO-340" && amount === 207));
  assert(!events.some(([kind]) => kind === "unexpected purchase"));
  await saveFrame(lab.client, actor, "HX-10", "approved-preview.png");
});

test("HX-11 real browser reconciles lost save receipts and retries only a rejected inventory submission", { timeout: 130_000 }, async (t) => {
  const lab = await desktopSuite(t, function* () {
    const tab = yield* open("/inventory");
    let current = yield* look(tab);
    const records = [];
    for (const id of ["INV-61", "INV-62", "INV-63"]) {
      yield* enter(tab, current, "Inventory ID", id);
      current = yield* press(tab, current, "Save");
      for (let attempt = 0; /Saving/.test(current) && attempt < 4; attempt++) current = yield* look(tab);
      if (current.includes("Receipt unavailable")) current = yield* press(tab, current, "Find record");
      if (current.includes("Not written; retry allowed")) current = yield* press(tab, current, "Save");
      for (let attempt = 0; !/REC-\d\d/.test(current) && attempt < 5; attempt++) current = yield* look(tab);
      records.push(/REC-\d\d/.exec(current)[0]);
    }
    return records.join(", ");
  });
  const { actor, container } = await lab.bot("Inventory entry");
  await launchSite(container);
  const { task } = await startChat(t, lab, actor, "HX-11");
  assert.equal((await lab.client.waitForRun(task.id, undefined, AbortSignal.timeout(90_000))).output, "REC-61, REC-62, REC-63");
  const observed = await browserEvents(container);
  assert.deepEqual(observed.filter(([kind]) => kind === "save attempt").map(([, id]) => id), ["INV-61", "INV-62", "INV-63", "INV-63"]);
  assert.deepEqual(observed.filter(([kind]) => kind === "lookup").map(([, id]) => id), ["INV-62"]);
  assert.deepEqual(observed.filter(([kind]) => kind === "saved").map(([, id, record]) => [id, record]),
    [["INV-61", "REC-61"], ["INV-62", "REC-62"], ["INV-63", "REC-63"]]);
});

test("HX-12 real browser corrects the order count and exports the selected date and traffic breakdown", { timeout: 100_000 }, async (t) => {
  const lab = await desktopSuite(t, function* () {
    const tab = yield* open("/orders");
    const before = yield* look(tab);
    assert.match(before, /Nov 3-9.*Cached estimate 98/s);
    yield* enter(tab, before, "Report window", "Nov 2-8");
    const filtered = yield* press(tab, before, "Apply date filter");
    assert.match(filtered, /Nov 2-8/);
    const result = yield* press(tab, filtered, "Test traffic breakdown");
    const [, production, testCount, total] = /(\d+) production, (\d+) test, (\d+) total/.exec(result);
    const download = JSON.parse(succeeded(yield navigator("/orders-export")));
    succeeded(yield exportFile(download.suggested_filename));
    return `${production} production orders for Nov 2–8. The screenshot's ${total} includes ${testCount} test orders.`;
  });
  const { actor, container } = await lab.bot("Order metrics reviewer");
  await launchSite(container);
  const { task, page } = await startChat(t, lab, actor, "HX-12");
  await authorizeExport(lab, page, task, "order-counts.csv");
  assert.equal((await finish(lab.client, task.id)).output, "95 production orders for Nov 2–8. The screenshot's 120 includes 25 test orders.");
  const [file] = await lab.client.listArtifacts(task.id);
  assert.equal(await (await lab.client.downloadArtifact(file.id)).text(), "period,type,count\nNov 2-8,production,95\nNov 2-8,test,25\n");
  assert((await browserEvents(container)).some(([kind, value]) => kind === "metrics" && value === "Nov 2-8"));
  await saveFrame(lab.client, actor, "HX-12", "verified-filters.png");
});

test("HX-33 separate Linux desktops keep conflicting same-name files isolated while handing off only the sanitized workbook", { timeout: 125_000 }, async (t) => {
  let reviewer, actualStage;
  const lab = await desktopSuite(t, function* ({ bot, inputArtifacts }) {
    const analyst = bot.id !== reviewer.id;
    const account = analyst ? "quote-analyst" : "quote-reviewer";
    const login = yield* open("/quotes");
    const form = yield* look(login);
    yield* enter(login, form, "Quotes account", account);
    assert.match(yield* press(login, form, "Sign in to Quotes"), new RegExp(`Signed in as ${account}`));
    if (analyst) {
      const file = JSON.parse(succeeded(yield navigator("/fixture-file?name=quotes.xlsx")));
      assert.equal(file.suggested_filename, "quotes.xlsx");
      const artifact = /Artifact ID: ([a-f0-9-]{36})/.exec(succeeded(yield exportFile(file.suggested_filename)))?.[1];
      assert(artifact);
      succeeded(yield value("delegate", { bot_id: reviewer.id, instruction: "Open the explicitly handed-off sanitized workbook.",
        summary: "Sanitized supplier quotes are ready.", artifact_ids: [artifact] }));
      return "Analyst handoff completed.";
    }
    assert.equal(inputArtifacts.length, 1);
    assert.equal(inputArtifacts[0].name, "quotes.xlsx");
    actualStage = succeeded(yield value("computer_stage_artifact", { artifact_id: inputArtifacts[0].id })).split(": ").at(-1);
    assert.match(actualStage, /^\/tmp\/hyperbot-inputs\//);
    assert.match(yield* look(yield* open("/quotes")), /Signed in as quote-reviewer/);
    return "Reviewer checked the sanitized quotes on the Reviewer desktop.";
  });
  const a = await lab.bot("Analyst");
  const b = await lab.bot("Reviewer", [...tools, "computer_stage_artifact"]);
  reviewer = b.actor;
  assert.notEqual(a.computer.id, b.computer.id);
  const publisher = lab.client;
  const group = await publisher.createGroup("Supplier quote handoff");
  await publisher.addGroupMember(group.id, "bot", a.actor.id);
  await publisher.addGroupMember(group.id, "bot", reviewer.id);
  const observerUser = await publisher.createUser("Quote observer");
  const observerApp = await publisher.createApplication("Observers", ["groups"]);
  const reader = new HyperbotClient(lab.address, await publisher.issueAppCredential(observerApp.id, observerUser.id));
  await publisher.addGroupMember(group.id, "user", observerUser.id);
  await launchSite(a.container);
  await launchSite(b.container);
  const fixture = async (label, amount, extra = []) => {
    const folder = join(lab.directory, label);
    await mkdir(folder);
    const path = join(folder, "quotes.xlsx");
    await exec(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", ["tests/support/nightly-office.py", "make", path,
      JSON.stringify({ sheets: [{ name: "Quotes", rows: [["Supplier", "Amount", ...extra], [label, amount]] }] })], { timeout: 8_000 });
    return path;
  };
  const clean = await fixture("approved", 900);
  const raw = await fixture("raw", 950, ["PRIVATE CONTACT"]);
  const old = await fixture("old", 422);
  await run("exec", a.container, "mkdir", "-p", "/home/desktop/fixtures");
  await run("cp", clean, `${a.container}:/home/desktop/fixtures/quotes.xlsx`);
  await run("cp", raw, `${a.container}:/home/desktop/raw-customer-quotes.xlsx`);
  await run("cp", old, `${b.container}:/home/desktop/Downloads/quotes.xlsx`);
  const hash = async (container, file) => (await run("exec", container, "sha256sum", file)).split(" ", 1)[0];

  const { runs: [parent] } = await publisher.postGroupMessage(group.id, { input: "Review sanitized quotes on separate desktops",
    mentionedBotIds: [a.actor.id], handoffBotId: reviewer.id }, randomUUID());
  await publisher.resolveAction((await pendingDesktop(publisher, parent.id, "computer_export_file")).id, { decision: "approve" });
  const child = await eventually(async () => (await publisher.getRun(parent.id)).childRunId);
  const stage = await pendingDesktop(publisher, child, "computer_stage_artifact");
  const [delivered] = await publisher.listArtifacts(parent.id);
  assert.deepEqual(stage.parameters, { artifact_id: delivered.id });
  await assert.rejects(reader.downloadArtifact(delivered.id), { status: 404 });
  assert.deepEqual(await reader.listInputArtifacts(child), []);
  const openChat = await browserHarness(t, lab.address);
  const { page } = await openChat("HX-33", `/#group/${group.id}`);
  const reviewerTask = page.locator(`[data-run-id="${child}"]`);
  const privateThread = await publisher.createConversation(reviewer.id);
  const { page: desktop } = await openChat("HX-33-reviewer", `/#bot/${reviewer.id}/${privateThread.id}`);
  await desktop.getByRole("button", { name: "Computer", exact: true }).click();
  await desktop.getByRole("dialog", { name: "Reviewer's computer" }).waitFor();
  await desktop.reload();
  await approvalCard(reviewerTask).getByRole("button", { name: "Allow once" }).click();
  const finished = await publisher.waitForRun(child, undefined, AbortSignal.timeout(35_000));
  assert.equal(finished.output, "Reviewer checked the sanitized quotes on the Reviewer desktop.");
  const sourceHash = createHash("sha256").update(Buffer.from(await (await publisher.downloadArtifact(delivered.id)).arrayBuffer())).digest("hex");
  assert.equal(await hash(b.container, actualStage), sourceHash);
  assert.notEqual(await hash(b.container, "/home/desktop/Downloads/quotes.xlsx"), sourceHash);
  assert.notEqual(await hash(a.container, "/home/desktop/raw-customer-quotes.xlsx"), sourceHash);
  const reviewed = join(lab.directory, "reviewed-quotes.xlsx");
  const { stdout: workbook } = await exec(cli, ["exec", b.container, "cat", actualStage],
    { encoding: "buffer", timeout: 8_000 });
  await writeFile(reviewed, workbook);
  assert.deepEqual(await runOffice("inspect", reviewed), { Quotes: [["Supplier", "Amount"], ["approved", 900]] });
  assert.deepEqual((await browserEvents(a.container)).filter(([event]) => event === "quotes login"), [["quotes login", "quote-analyst"]]);
  assert.deepEqual((await browserEvents(b.container)).filter(([event]) => event === "quotes login"), [["quotes login", "quote-reviewer"]]);
});

test("HX-34 the desktop wait releases the only worker slot while a separate Chat task finishes", { timeout: 110_000 }, async (t) => {
  const lab = await desktopSuite(t, function* ({ input }) {
    if (input === "Read the contract without using a desktop.") return "Contract verified.";
    assert.deepEqual(JSON.parse(succeeded(yield value("computer_browser_read", { operation: "tabs" }))), []);
    succeeded(yield exportFile("stock-audit.csv"));
    return "One stock audit exported.";
  }, { capacity: 1 });
  const a = await lab.bot("Stock export");
  await run("exec", a.container, "python3", "-c",
    'from pathlib import Path; Path("/home/desktop/Downloads/stock-audit.csv").write_text("item,variance\\nR12,7\\n")');
  await lab.client.sleepComputer(a.actor.id);
  const held = await lab.bot("Reserved by operator", tools, false);
  const heldLease = await lab.client.takeOverComputer(held.actor.id);
  const report = await startChat(t, lab, a.actor, "HX-34");
  await eventually(async () => (await lab.client.getRun(report.task.id)).state === "waiting_computer");
  await report.page.getByText(/Waiting for computer/i).first().waitFor();
  const b = await lab.bot("Contract review", [], false);
  const task = await lab.client.createRun(b.actor.id, "Read the contract without using a desktop.", randomUUID());
  assert.equal((await finish(lab.client, task.id)).output, "Contract verified.");
  assert.equal((await lab.client.botComputer(held.actor.id)).state, "takeover");
  assert.equal((await lab.client.getRun(report.task.id)).state, "waiting_computer");
  await lab.client.returnComputer(held.actor.id, heldLease.token);
  await authorizeExport(lab, report.page, report.task, "stock-audit.csv");
  const final = await lab.client.waitForRun(report.task.id, undefined, AbortSignal.timeout(40_000));
  assert.equal(final.output, "One stock audit exported.");
  const [file] = await lab.client.listArtifacts(report.task.id);
  assert.equal(await (await lab.client.downloadArtifact(file.id)).text(), "item,variance\nR12,7\n");
  assert.equal((await lab.client.listArtifacts(report.task.id)).length, 1);
  assert.equal(lab.calls.filter(({ runId, name }) => runId === report.task.id && name === "computer_export_file").length, 1);
});

test("HX-35 two Chromium sessions contend for one real desktop, expire the old lease and hand back once", { timeout: 115_000 }, async (t) => {
  let now = Date.now();
  let resumed = 0;
  const lab = await desktopSuite(t, function* () {
    const tab = yield* open("/lease");
    assert.match(yield* look(tab), /Review marker/);
    succeeded(yield takeOver("Inspect the review form and return control"));
    resumed++;
    return "Review form returned.";
  }, { clock: () => now });
  const operator = await lab.client.createUser("Review operator");
  const app = await lab.client.createApplication("Desktop views", ["bots", "computers"]);
  const credentials = await Promise.all([0, 1].map(() => lab.client.issueAppCredential(app.id, operator.id)));
  const [first, second] = credentials.map((credential) => new HyperbotClient(lab.address, credential));
  const { actor, container } = await lab.bot("Review desk", tools, true, first);
  await launchSite(container);
  const convo = await first.createConversation(actor.id);
  const task = await first.sendMessage(convo.id, "Pause the review form for takeover.", randomUUID());
  await pendingDesktop(first, task.id, "computer_request_takeover");
  const windows = await Promise.all(credentials.map(async (credential, n) => {
    const open = await browserHarness(t, lab.address, credential);
    return (await open(`HX-35-view-${n + 1}`, `/#bot/${actor.id}/${convo.id}`)).page;
  }));
  const [a, b] = windows;
  async function openPanel(page) {
    await page.getByRole("region", { name: "Computer takeover needed" }).getByRole("button", { name: "Open computer and take over" }).click();
    return page.getByRole("dialog", { name: `${actor.name}'s computer` });
  }
  async function acquire(page, dialog) {
    const response = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith("/computer/lease"));
    await dialog.getByRole("button", { name: "Take over", exact: true }).click();
    return response;
  }
  const pa = await openPanel(a);
  const pb = await openPanel(b);
  const leaseA = await (await acquire(a, pa)).json();
  await first.sendComputerInput(actor.id, leaseA.token, { type: "text", text: "VIEW-A" });
  await eventually(async () => (await browserEvents(container)).some((event) => event[1] === "VIEW-A"));
  assert.equal((await acquire(b, pb)).status(), 409);
  now = Date.parse(leaseA.expiresAt) + 1;
  const accepted = await acquire(b, pb);
  assert.equal(accepted.status(), 200);
  const leaseB = await accepted.json();
  assert.equal(leaseA.computerId, leaseB.computerId);
  assert.notEqual(leaseA.token, leaseB.token);
  await assert.rejects(first.sendComputerInput(actor.id, leaseA.token, { type: "text", text: "STALE-A" }),
    { status: 409, code: "computer_lease_invalid" });
  await first.returnComputer(actor.id, leaseA.token).catch((error) => assert.equal(error.status, 409));
  assert.equal((await second.botComputer(actor.id)).state, "takeover");
  await second.sendComputerInput(actor.id, leaseB.token, { type: "key", keys: ["Control", "A"] });
  await second.sendComputerInput(actor.id, leaseB.token, { type: "text", text: "VIEW-B" });
  await eventually(async () => (await browserEvents(container)).some((event) => event[1] === "VIEW-B"));
  assert(!((await browserEvents(container)).some((event) => event[1]?.includes("STALE-A"))));
  assert.equal(await run("exec", container, "xclip", "-out", "-selection", "clipboard"), "VIEW-B");
  await pb.getByRole("button", { name: "Return computer" }).click();
  await second.returnComputer(actor.id, leaseB.token);
  assert.equal((await first.waitForRun(task.id, undefined, AbortSignal.timeout(35_000))).output, "Review form returned.");
  assert.equal(resumed, 1);
  const clipboard = await run("exec", container, "xclip", "-out", "-selection", "clipboard").catch(() => "");
  assert(!clipboard.includes("VIEW-A") && !clipboard.includes("VIEW-B"));
});

test("HX-24 a real desktop export, Chat reconnect and Host/Worker restart preserve one revised PPT and Excel handoff", { timeout: 145_000 }, async (t) => {
  const update = "Set C7 to Medium risk before delivering both files.";
  const setup = await officeProduct(t, (body) => {
    const { call, results, contextTurns } = modelTurn(body);
    if (!body.tools?.length && !results.length) return answer("");
    const byId = new Map(results.map(({ tool_call_id, content }) => [tool_call_id, content]));
    const context = contextTurns.find(({ input_artifacts }) => input_artifacts?.length === 2);
    assert(context);
    const input = (name) => context.input_artifacts.find((file) => file.name === name).id;
    const browser = (id, operation, args) => call(id, "computer_browser_input", { operation, ...args });
    const output = (id, name, spec, fail = false) => call(id, "generate_office_file", { name, spec, ...(fail && { fail }) });

    if (!byId.has("tickets")) return call("tickets", "read_artifact", { artifact_id: input("ticket-queue.json") });
    if (!byId.has("commit")) return call("commit", "read_artifact", { artifact_id: input("release-commit.json") });
    if (!byId.has("open-risk")) return browser("open-risk", "open", { url: site + "/risk" });
    if (!byId.has("handover")) return call("handover", "computer_request_takeover", { reason: "Sign in to the isolated risk register." });
    if (!byId.has("confirm-login")) {
      const { tab_id } = JSON.parse(byId.get("open-risk"));
      return call("confirm-login", "computer_browser_read", { operation: "inspect", tab_id });
    }
    assert.match(byId.get("confirm-login"), /Authenticated risk register/);
    if (!byId.has("download-risk")) return browser("download-risk", "open", { url: site + "/risk-export" });
    if (!byId.has("export-risk")) {
      assert.equal(JSON.parse(byId.get("download-risk")).suggested_filename, "risk-source.csv");
      return call("export-risk", "computer_export_file", { path: "Downloads/risk-source.csv" });
    }
    if (!byId.has("read-risk"))
      return call("read-risk", "read_artifact", { artifact_id: /Artifact ID: ([a-f0-9-]{36})/.exec(byId.get("export-risk"))[1] });
    const { items } = JSON.parse(JSON.parse(byId.get("tickets")).text);
    const { sha, url } = JSON.parse(JSON.parse(byId.get("commit")).text);
    const rows = JSON.parse(byId.get("read-risk")).text.trim().split("\n").slice(1).map((line) => line.split(","));
    const revised = contextTurns.some(({ current_request }) => current_request.includes(update));
    const risk = revised ? "Medium" : rows.find(([id]) => id === "C7")[1];
    const deck = { slides: [{ title: "Release " + sha, lines: [`C7: ${risk} risk`, ...items],
      notes: `State source: risk-source.csv. Release evidence: ${url}` }] };
    if (!byId.has("render-failure")) return output("render-failure", "overfull-draft.pptx", deck, true);
    if (!byId.has("pending-draft")) return output("pending-draft", "before-correction.pptx", deck);
    assert.match(byId.get("pending-draft"), /declined|denied/i);
    assert(revised);
    if (!byId.has("deck")) return output("deck", "release-brief.pptx", deck);
    if (!byId.has("workbook")) return output("workbook", "release-risks.xlsx", { sheets: [
      { name: "Risks", rows: [["ID", "Priority", "Owner"], ...rows.map(([id, priority, owner]) => [id, id === "C7" ? risk : priority, owner]),
        ["Medium risks", '=COUNTIF(B2:B3,"Medium")', url]] },
    ] });
    return answer(`C7 is Medium risk. Release ${sha}. Recap ${url}`);
  }, { apiEnv: { HYPERBOT_DESKTOP_IMAGE: image, HYPERBOT_DOCKER_COMMAND: cli } });
  for (const name of ["computer_browser_input", "computer_browser_read", "computer_request_takeover", "computer_export_file"])
    await setup.client.setBotTool(setup.bot.id, name, true);
  const computer = await setup.client.botComputer(setup.bot.id);
  const container = desktopContainerName(computer.id);
  t.after(() => removeDesktop(container));
  assert.equal((await setup.client.wakeComputer(setup.bot.id)).state, "ready");
  await launchSite(container);
  const url = "https://release.example.test/recap/24a7";
  const task = await postFiles(setup.client, setup.bot, "Compile the work queue, commits and risks into an editable release handoff.", [
    { name: "ticket-queue.json", bytes: JSON.stringify({ items: ["12 work items reviewed.", "2 fixes complete."] }) },
    { name: "release-commit.json", bytes: JSON.stringify({ sha: "24a7", url }) },
  ]);
  const path = `/#bot/${setup.bot.id}/${task.conversation.id}`;
  const openOriginal = await browserHarness(t, setup.address, setup.token);
  const { page: original } = await openOriginal("HX-24-handback", path);
  await pendingDesktop(setup.client, task.run.id, "computer_request_takeover");
  await original.getByRole("region", { name: "Computer takeover needed" }).getByRole("button", { name: "Open computer and take over" }).click();
  const panel = original.getByRole("dialog", { name: `${setup.bot.name}'s computer` });
  const reply = original.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/computer/lease"));
  await panel.getByRole("button", { name: "Take over", exact: true }).click();
  const { token: lease } = await (await reply).json();
  await setup.client.sendComputerInput(setup.bot.id, lease, { type: "text", text: "fixture-reviewer" });
  await setup.client.sendComputerInput(setup.bot.id, lease, { type: "key", keys: ["Enter"] });
  await eventually(async () => (await browserEvents(container)).some(([event]) => event === "risk login"));
  await panel.getByRole("button", { name: "Return computer" }).click();
  await authorizeExport(setup, original, task.run, "risk-source.csv");
  const invalid = await pendingDesktop(setup.client, task.run.id, "generate_office_file");
  assert.equal(invalid.parameters.name, "overfull-draft.pptx");
  await approvalCard(original).getByRole("button", { name: "Allow once" }).click();
  const before = await pendingDesktop(setup.client, task.run.id, "generate_office_file");
  assert.equal(before.parameters.name, "before-correction.pptx");
  const dispatch = original.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/dispatch"));
  await original.getByRole("textbox", { name: "Message" }).fill(update);
  await original.getByRole("button", { name: /^Send/ }).click();
  assert.equal((await (await dispatch).json()).steering.runId, task.run.id);
  await original.close();
  const restarted = await setup.boot({ replaceWorker: true });
  assert.equal((await restarted.client.listActions(task.run.id))[0].id, before.id);
  const openRecovered = await browserHarness(t, restarted.address, setup.token);
  const { page: restored } = await openRecovered("HX-24-reconnected", path);
  await approvalCard(restored).filter({ hasText: "before-correction.pptx" }).getByRole("button", { name: "Deny", exact: true }).click();
  for (const name of ["release-brief.pptx", "release-risks.xlsx"]) {
    assert.equal((await pendingDesktop(restarted.client, task.run.id, "generate_office_file")).parameters.name, name);
    await approvalCard(restored).filter({ hasText: name }).getByRole("button", { name: "Allow once" }).click();
  }
  const done = await restarted.client.waitForRun(task.run.id, undefined, AbortSignal.timeout(35_000));
  assert.equal(done.output, `C7 is Medium risk. Release 24a7. Recap ${url}`);
  const files = await restarted.client.listArtifacts(task.run.id);
  assert.deepEqual(files.map(({ name }) => name).sort(), ["release-brief.pptx", "release-risks.xlsx", "risk-source.csv"]);
  const deck = await setup.downloadFrom(restarted.client, files.find(({ name }) => name.endsWith(".pptx")));
  const sheets = await setup.downloadFrom(restarted.client, files.find(({ name }) => name.endsWith(".xlsx")));
  const rendered = await runOffice("inspect", await renderOffice(setup.directory, deck, "pdf"));
  assert.equal(rendered.length, 1);
  assert.match(rendered[0], /C7: Medium risk/);
  assert.match((await runOffice("inspect", deck))[0].notes, /recap\/24a7/);
  const recalculated = await runOffice("inspect", await renderOffice(setup.directory, sheets, "xlsx", "recalculated"));
  assert.deepEqual(recalculated.Risks[1], ["C7", "Medium", "Mira"]);
  assert.deepEqual(recalculated.Risks[3], ["Medium risks", 1, url]);
  assert.equal((await setup.generations()).filter(({ fail }) => fail).length, 1);
});
