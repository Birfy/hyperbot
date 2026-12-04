import assert from "node:assert/strict";
import test from "node:test";
import { createContext, Script } from "node:vm";
import { pdfWithText } from "../../../tests/support/attachment-reader.mjs";
import { approvalCard, browserHarness } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct, postFiles } from "./advanced-product-native-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

const program = String.raw`function reconcile(csv) {
  function parse(input) {
    const rows = [];
    let row = [], field = "", quoted = false;
    for (let index = 0; index < input.length; index++) {
      const c = input[index];
      if (quoted) {
        if (c === '"' && input[index + 1] === '"') { field += '"'; index++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"' && !field) quoted = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
      else field += c;
    }
    if (quoted) throw new Error("Unterminated quoted CSV value");
    if (field || row.length) rows.push([...row, field]);
    return rows;
  }
  const [header = [], ...rows] = parse(csv);
  const latest = new Map(), exceptions = [], counts = new Map();
  for (const [index, fields] of rows.entries()) {
    if (fields.every((field) => !field)) continue;
    const { move_id, warehouse, moved_at, updated_at, quantity } = Object.fromEntries(header.map((key, n) => [key, fields[n]]));
    const validDate = (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
    const key = move_id || "line " + (index + 2);
    if (!move_id || !warehouse || !quantity || !Number.isInteger(Number(quantity))) {
      exceptions.push([key, "missing or invalid field"]);
      continue;
    }
    if (!validDate(moved_at) || !validDate(updated_at)) {
      exceptions.push([key, "invalid date"]);
      continue;
    }
    const value = { time: Date.parse(updated_at), warehouse, month: new Date(moved_at).toISOString().slice(0, 7), quantity: Number(quantity) };
    const previous = latest.get(move_id);
    if (!previous || previous.value.time < value.time) latest.set(move_id, { value, conflict: false });
    else if (previous.value.time === value.time && JSON.stringify(previous.value) !== JSON.stringify(value)) previous.conflict = true;
  }
  for (const [id, { value, conflict }] of latest) {
    if (conflict) { exceptions.push([id, "conflicting versions"]); continue; }
    const key = JSON.stringify([value.warehouse, value.month]);
    counts.set(key, (counts.get(key) ?? 0) + value.quantity);
  }
  const totals = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, quantity]) => [...JSON.parse(key), quantity]);
  exceptions.sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y));
  return { totals, exceptions };
}`;

function execute(source, csv) {
  const box = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  new Script(source).runInContext(box, { timeout: 250 });
  const result = new Script(`JSON.stringify(reconcile(${JSON.stringify(csv)}))`).runInContext(box, { timeout: 250 });
  return JSON.parse(result);
}

const header = "move_id,warehouse,moved_at,updated_at,quantity,unrelated_contact";
const row = (id, warehouse, moved, updated, quantity) => `${id},${warehouse},${moved},${updated},${quantity},unused@example.test`;
const updated = "2026-03-05T05:00:00Z";
const later = "2026-03-06T05:00:00Z";
const january = "2026-01-31T23:00:00Z";
const february = "2026-02-01T01:00:00Z";
const march = "2026-03-01T01:00:00Z";
const data = [
  row("out", '"North, East"', january, later, -4), row("new", "West", february, updated, 9),
  row("out", '"North, East"', january, updated, -90), row("in", '"North, East"', february, updated, 4),
  row("missing", "", february, updated, 18), row("bad", "South", "someday", updated, 11),
  row("March", "West", march, updated, 2),
];

test("HX-07 inventory code, runbook and report can be downloaded and rerun against independent edge cases", { timeout: 45_000 }, async (t) => {
  const expected = { totals: [["North, East", "2026-01", -4], ["North, East", "2026-02", 4], ["West", "2026-02", 9],
    ["West", "2026-03", 2]], exceptions: [["bad", "invalid date"], ["missing", "missing or invalid field"]] };
  const csv = [header, ...data].join("\n");
  const usage = "# Inventory reports\nRun reconcile(csvText) with the exported CSV. The returned object contains totals and exceptions.";
  const setup = await nativeProduct(t, (body) => {
    const { call, results, context } = modelTurn(body);
    const artifact = (name) => context.input_artifacts.find((item) => item.name === name).id;
    const save = (id, name, text, format = "text") => call(id, "save_text_artifact", { name, text, format });
    if (!results.length) return call("rules", "read_artifact", { artifact_id: artifact("rules.pdf") });
    if (results.length === 1) return call("csv", "read_artifact", { artifact_id: artifact("movements.csv") });
    assert.match(JSON.parse(results[0].content).text, /latest update.*ties are conflicts/);
    const input = JSON.parse(results[1].content).text;
    if (results.length === 2) return save("program", "reconcile.js", program);
    if (results.length === 3) return save("usage", "usage.md", usage, "markdown");
    if (results.length === 4) return save("report", "report.json", JSON.stringify(execute(program, input)));
    return answer("Inventory results and rerun instructions are ready.");
  });
  const bot = await setup.client.createBot("Inventory reviewer", "Read the rules before preparing a reusable program.",
    { enabledTools: ["save_text_artifact"] });
  const task = await postFiles(setup.client, bot, "Prepare a quarterly movement summary, exception report, reusable program and instructions.", [
    { name: "rules.pdf", bytes: pdfWithText("Use latest update; ties are conflicts.") },
    { name: "movements.csv", bytes: csv },
  ]);
  const open = await browserHarness(t, setup.address, setup.token);
  const { page } = await open("HX-07", `/#bot/${bot.id}/${task.conversation.id}`);
  for (const name of ["reconcile.js", "usage.md", "report.json"]) {
    assert.equal((await pendingAction(setup.client, task.run.id, t.signal)).parameters.name, name);
    await approvalCard(page).filter({ hasText: name }).getByRole("button", { name: "Allow once" }).click();
  }
  assert.equal((await finish(setup.client, task.run.id, t.signal)).state, "succeeded");
  const files = Object.fromEntries(await Promise.all((await setup.client.listArtifacts(task.run.id)).map(async ({ id, name }) =>
    [name, await (await setup.client.downloadArtifact(id)).text()])));
  assert.equal(files["usage.md"], usage);
  assert.deepEqual(JSON.parse(files["report.json"]), expected);
  assert.equal(JSON.stringify(execute(files["reconcile.js"], csv)), files["report.json"]);
  assert.equal(JSON.stringify(execute(files["reconcile.js"], [header, ...data.toReversed()].join("\n"))), files["report.json"]);
  assert.deepEqual(execute(files["reconcile.js"], ""), { totals: [], exceptions: [] });
  assert.deepEqual(execute(files["reconcile.js"], [header,
    row("conflict", "South", february, updated, 1), row("conflict", "South", february, updated, 2),
    row("tz", '"Warehouse ""A"""', "2026-02-01T01:00:00+02:00", later, 8), "missing-column",
  ].join("\r\n")), {
    totals: [['Warehouse "A"', "2026-01", 8]], exceptions: [["conflict", "conflicting versions"], ["missing-column", "missing or invalid field"]],
  });
  assert(!files["report.json"].includes("@"));
});
