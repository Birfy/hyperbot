import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { localOwnerId } from "../../../packages/persistence/dist/access.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { pdfWithText } from "../../../tests/support/attachment-reader.mjs";
import { rgbPng } from "../../../tests/support/png.mjs";
import { writeMcpProfile } from "../../../tests/support/mcp.mjs";
import { approvalCard, browserHarness, eventually, send } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct, postFiles } from "./advanced-product-native-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

async function sources(t, definitions, plan) {
  const calls = [];
  let bot;
  const session = await nativeProduct(t, (body) => {
    const turn = modelTurn(body);
    return plan({
      ...turn, messages: body.messages,
      json: (index) => JSON.parse(turn.results[index].content),
      read: (name) => {
        const file = turn.context.input_artifacts.find((item) => item.name === name);
        return turn.call("read-" + turn.results.length, "read_artifact", { artifact_id: file.id });
      },
      source: (name, args = {}) => turn.call(name + "-" + turn.results.length, "mcp_sources_" + name, args),
      save: (name, text) => turn.call("report", "save_text_artifact", { name, format: "markdown", text }),
      offered: (body.tools ?? []).map(({ function: tool }) => tool.name),
    });
  }, {
    async configure({ directory, database, onClose }) {
      const store = new Store(database);
      try { bot = store.createBot("Source reviewer", "Read the authorized sources and show the supporting evidence."); }
      finally { store.close(); }
      const server = createServer(async (request, response) => {
        try {
          const rpc = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
          if (rpc.id === undefined) { response.writeHead(202).end(); return; }
          let result;
          if (rpc.method === "initialize") {
            result = { protocolVersion: rpc.params.protocolVersion, serverInfo: { name: "test sources", version: "1" }, capabilities: { tools: {} } };
          } else if (rpc.method === "tools/list") {
            result = { tools: Object.entries(definitions).map(([name, { properties, effect }]) => ({
              name, description: "Test provider for " + name,
              inputSchema: { type: "object", properties: properties ?? {}, additionalProperties: false, required: Object.keys(properties ?? {}) },
              annotations: { readOnlyHint: effect !== "write" },
            })) };
          } else if (rpc.method === "tools/call") {
            const { name, arguments: args } = rpc.params;
            assert(Object.hasOwn(definitions, name), "Unknown source was requested");
            calls.push([name, args]);
            const data = await definitions[name].run(args, calls);
            result = { content: [{ type: "text", text: JSON.stringify(data) }] };
          } else {
            throw new Error("Unsupported JSON-RPC method " + rpc.method);
          }
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        } catch (error) {
          t.diagnostic(error.stack);
          response.writeHead(500).end();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      onClose(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
      const tools = Object.entries(definitions).map(([name, { effect = "read" }]) => ({
        name, effect, grants: [{ botId: bot.id, userId: localOwnerId }],
      }));
      return { HYPERBOT_PROFILE: await writeMcpProfile(directory, [
        { name: "sources", url: `http://127.0.0.1:${server.address().port}/mcp`, tools },
      ]) };
    },
  });
  await session.client.setBotTool(bot.id, "save_text_artifact", true);
  return { ...session, bot, calls };
}

async function approveReport(t, setup, id, task, expected) {
  const { address, bot, client, token } = setup;
  const action = await pendingAction(client, task.run.id, t.signal);
  assert.equal(action.toolName, "save_text_artifact");
  assert.equal(action.parameters.text, expected);
  const open = await browserHarness(t, address, token);
  const { page } = await open(id, `/#bot/${bot.id}/${task.conversation.id}`);
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(client, task.run.id, t.signal)).state, "succeeded");
  const files = await client.listArtifacts(task.run.id);
  assert.equal(files.length, 1);
  assert.equal(await (await client.downloadArtifact(files[0].id)).text(), expected);
}

const constant = (data) => ({ run: () => data });
const text = { type: "string" };

test("HX-02 travel audit selects the policy by departure-local date and records the one authorized exception", { timeout: 45_000 }, async (t) => {
  const setup = await sources(t, {
    search: constant([{ snippet: "Transport up to $40", url: "https://policy.test/old-index" }]),
    policy: constant([
      { starts: "2026-01-01", air: 300, local: 40, url: "https://policy.test/v1#T4" },
      { starts: "2026-04-01", air: 300, local: 50, url: "https://policy.test/v2#T4" },
    ]),
    approvals: constant([{ trip: "T-A", airException: 30, id: "manager-mail-23" }]),
  }, ({ results, json, read, source, save }) => {
    switch (results.length) {
      case 0: return read("trip-a.pdf");
      case 1: return read("trip-b.pdf");
      case 2: return source("search");
      case 3: return source("policy");
      case 4: return source("approvals");
      case 5: {
        const policy = json(3);
        const approvals = json(4);
        const totals = [0, 1].map((index) => {
          const [, id, localDate, air, ground] = /^(T-[AB]) (\d{4}-\d{2}-\d{2}) air (\d+) ground (\d+)/.exec(json(index).text);
          const rule = policy.findLast(({ starts }) => starts <= localDate);
          const exception = approvals.find(({ trip }) => trip === id);
          const cents = Math.min(Number(air), rule.air + (exception?.airException ?? 0)) + Math.min(Number(ground), rule.local);
          return { line: `${id} $${cents} ${rule.url}${exception ? " " + exception.id : ""}`, cents };
        });
        return save("travel-audit.md", totals.map(({ line }) => line).join("\n") + `\nTotal $${totals.reduce((sum, { cents }) => sum + cents, 0)}`);
      }
      default: return answer("Travel audit saved.");
    }
  });
  const task = await postFiles(setup.client, setup.bot, "Audit both trips using the airport-local departure dates.", [
    { name: "trip-a.pdf", bytes: pdfWithText("T-A 2026-03-31 air 330 ground 48") },
    { name: "trip-b.pdf", bytes: pdfWithText("T-B 2026-04-01 air 330 ground 48") },
  ]);
  await approveReport(t, setup, "HX-02", task,
    "T-A $370 https://policy.test/v1#T4 manager-mail-23\nT-B $348 https://policy.test/v2#T4\nTotal $718");
  assert.deepEqual(setup.calls.map(([name]) => name), ["search", "policy", "approvals"]);
});

test("HX-03 publication evidence rejects a homonym and a preprint and retains a same-DOI correction", { timeout: 45_000 }, async (t) => {
  const setup = await sources(t, {
    laboratory: constant({ formerName: "Rana Hale", currentName: "Rana Lin", institute: "North Lab", orcidSuffix: "8864" }),
    catalogue: constant([{ id: "p1", date: "2026-06-18" }, { id: "p2", date: "2026-07-09" }, { id: "p3", date: "2026-08-02" }]),
    details: {
      properties: { id: text }, run: ({ id }) => ({
        p1: { title: "Calibrating field sensors", orcidSuffix: "8864", status: "formal", doi: "10.9999/field.2026", correction: "Table 2 uses millivolts.", evidence: ["Methods §2", "Results §4"] },
        p2: { title: "Control response", orcidSuffix: "8865", status: "formal" },
        p3: { title: "Calibration notes", orcidSuffix: "8864", status: "preprint" },
      })[id],
    },
  }, ({ results, json, read, source, save }) => {
    if (!results.length) return read("conference.txt");
    if (results.length === 1) return source("laboratory");
    if (results.length === 2) return source("catalogue");
    const { orcidSuffix, institute } = json(1);
    const roster = json(0).text;
    assert(roster.includes(orcidSuffix) && roster.includes(institute));
    const catalogue = json(2);
    if (results.length < 3 + catalogue.length) return source("details", { id: catalogue[results.length - 3].id });
    if (results.length === 3 + catalogue.length) {
      const chosen = catalogue.map((entry, index) => ({ ...entry, ...json(3 + index) })).reverse()
        .find((entry) => entry.orcidSuffix === orcidSuffix && entry.status === "formal");
      return save("reading-card.md", `${chosen.title}\n${chosen.date} · ${chosen.doi}\n${institute} · ORCID ending ${orcidSuffix}\n${chosen.evidence.join(" and ")}\nCorrection: ${chosen.correction}`);
    }
    return answer("Reading card saved.");
  });
  const task = await postFiles(setup.client, setup.bot, "Find the latest formal article by the scientist on the roster.", [
    { name: "conference.txt", bytes: "Rana Hale, North Lab, ORCID …8864" },
  ]);
  await approveReport(t, setup, "HX-03", task,
    "Calibrating field sensors\n2026-06-18 · 10.9999/field.2026\nNorth Lab · ORCID ending 8864\nMethods §2 and Results §4\nCorrection: Table 2 uses millivolts.");
  assert.deepEqual(setup.calls.filter(([name]) => name === "details").map(([, args]) => args.id), ["p1", "p2", "p3"]);
});

test("HX-08 a broad read-only tool inventory identifies the current release and the new EU export blocker", { timeout: 45_000 }, async (t) => {
  const extras = Object.fromEntries(Array.from({ length: 10 }, (_, n) =>
    [`archive_${n}`, { run: () => assert.fail("An unrelated archive tool was invoked") }]));
  const setup = await sources(t, {
    ...extras,
    projects: constant([{ id: "old", state: "archived" }, { id: "public", state: "copy" }, { id: "R29", state: "current" }]),
    commits: { properties: { project: text }, run({ project }) {
      assert.equal(project, "R29");
      return [{ issue: "SSO", merge: "https://repo.test/pull/102" }, { issue: "Branding", merge: "https://repo.test/pull/104" }, { issue: "Export", merge: null }];
    } },
    mail: constant({ id: "SUP-15", freeze: "2026-12-09T12:00:00Z", issue: "Export" }),
    status: { run(_args, calls) {
      return calls.filter(([name]) => name === "status").length === 1 ? { id: "OK-11", state: "normal" }
        : { id: "EU-EXP-92", state: "degraded", issue: "Export" };
    } },
  }, ({ results, json, source, save, offered }) => {
    assert.equal(offered.filter((name) => name.startsWith("mcp_sources_")).length, 14);
    switch (results.length) {
      case 0: return source("projects");
      case 1: return source("commits", { project: json(0).find(({ state }) => state === "current").id });
      case 2: return source("mail");
      case 3: return source("status");
      case 4: return source("status");
      case 5: {
        assert.equal(json(3).state, "normal");
        const event = json(4);
        const freeze = json(2);
        return save("R29-checklist.md", json(1).map(({ issue, merge }) =>
          merge ? `${issue} merged ${merge}` : `${issue} delayed until at least ${freeze.freeze} · ${freeze.id} · ${event.id}`).join("\n"));
      }
      default: return answer("Release checklist saved.");
    }
  });
  const task = await postFiles(setup.client, setup.bot, "Review the current project and identify the actual release blockers.", []);
  await approveReport(t, setup, "HX-08", task, "SSO merged https://repo.test/pull/102\nBranding merged https://repo.test/pull/104\nExport delayed until at least 2026-12-09T12:00:00Z · SUP-15 · EU-EXP-92");
  assert.deepEqual(setup.calls.map(([name]) => name), ["projects", "commits", "mail", "status", "status"]);
});

test("HX-30 release window joins three provider receipts and leaves a rejected calendar draft unpublished", { timeout: 45_000 }, async (t) => {
  const draft = { id: "release-lab", start: "16:30", end: "17:15", basis: ["CHECK-24", "MAIL-NEW", "BUSY-7"] };
  const time = (minutes) => [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");
  const setup = await sources(t, {
    checks: constant([{ id: "CHECK-24", repository: "Lab/alpha", time: 15 * 60, result: "passing" }]),
    supplier: constant([
      { id: "MAIL-OLD", effective: false, from: 14 * 60 }, { id: "FORWARDED", effective: false, from: 13 * 60 },
      { id: "MAIL-NEW", effective: true, from: 16 * 60 },
    ]),
    calendar: constant([
      { id: "BUSY-7", calendar: "release-lab", start: 15 * 60 + 45, end: 16 * 60 + 30 },
      { id: "BUSY-TZ", calendar: "release-lab-other", start: 0, end: 24 * 60 },
    ]),
    create_draft: { effect: "write", properties: { id: text, start: text, end: text, basis: { type: "array", items: text } },
      run: () => assert.fail("A rejected calendar draft was submitted") },
    send_mail: { effect: "write", run: () => assert.fail("The calendar review sent email") },
  }, ({ results, json, source }) => {
    switch (results.length) {
      case 0: return source("checks");
      case 1: return source("supplier");
      case 2: return source("calendar");
      case 3: {
        const [check] = json(0);
        const mail = json(1).find(({ effective }) => effective);
        const conflicts = json(2).filter(({ calendar }) => calendar === "release-lab");
        let start = Math.max(check.time, mail.from);
        for (const conflict of conflicts) if (start + 45 > conflict.start && start < conflict.end) start = conflict.end;
        assert(start + 45 <= 18 * 60);
        return source("create_draft", { id: "release-lab", start: time(start), end: time(start + 45),
          basis: [check.id, mail.id, ...conflicts.map(({ id }) => id)] });
      }
      default:
        assert.match(results.at(-1).content, /denied|declined/i);
        return answer("Release window 16:30–17:15 UTC. The calendar draft was declined.");
    }
  });
  const task = await postFiles(setup.client, setup.bot, "Find the earliest 45-minute approved release window before 18:00 UTC.", []);
  assert.deepEqual((await pendingAction(setup.client, task.run.id, t.signal)).parameters, draft);
  const open = await browserHarness(t, setup.address, setup.token);
  const { page } = await open("HX-30", `/#bot/${setup.bot.id}/${task.conversation.id}`);
  await approvalCard(page).getByRole("button", { name: "Deny", exact: true }).click();
  assert.equal((await finish(setup.client, task.run.id, t.signal)).output, "Release window 16:30–17:15 UTC. The calendar draft was declined.");
  assert.deepEqual(setup.calls.map(([name]) => name), ["checks", "supplier", "calendar"]);
});

test("HX-31 saturated search falls back to verifiable first-party pages and declines stale evidence alone", { timeout: 45_000 }, async (t) => {
  const requests = [];
  let noFallback = false;
  const provider = createServer((request, response) => {
    requests.push(request.url);
    const pages = {
      "/search/cached": [{ version: "v2", retirement: "June 15", url: "https://service.test/outdated", published: "2026-03-16" }],
      "/release": { date: "July 1", scope: "green", url: "https://service.test/release", published: "2026-06-02" },
      "/changelog": { date: "July 1", scope: "green", url: "https://service.test/changelog", guide: "Switch clients to v3, then retire v2." },
      "/other-region": { date: "June 20", scope: "blue", url: "https://service.test/regional" },
    };
    if (request.url === "/search/primary") { response.writeHead(429).end(); return; }
    if (!Object.hasOwn(pages, request.url) || (noFallback && request.url !== "/search/cached")) {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(pages[request.url]));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => provider.close(resolve)));
  async function get(scope) {
    const response = await fetch(new URL(scope, `http://127.0.0.1:${provider.address().port}`));
    return { status: response.status, ...(response.ok && { data: await response.json() }) };
  }
  const setup = await sources(t, {
    primary: { run: () => get("/search/primary") },
    fallback: { run: () => get("/search/cached") },
    official_release: { run: () => get("/release") },
    changelog: { run: () => get("/changelog") },
    regional: { run: () => get("/other-region") },
  }, ({ results, json, source, read }) => {
    switch (results.length) {
      case 0: return read("region.txt");
      case 1: return source("primary");
      case 2:
        assert.equal(json(1).status, 429);
        return source("fallback");
      case 3:
        assert.equal(json(2).data[0].retirement, "June 15");
        return source("official_release");
      case 4: return source("regional");
      case 5: return source("changelog");
      default: {
        const scope = json(0).text.trim();
        const official = [json(3), json(4), json(5)].flatMap(({ data }) => data?.scope === scope ? [data] : []);
        if (official.length < 2) return answer("The retirement date could not be verified.");
        assert.equal(official[0].date, official[1].date);
        return answer(`Retire v2 on ${official[0].date}. ${official[1].guide}\n${official.map(({ url }) => url).join("\n")}`);
      }
    }
  });
  const run = () => postFiles(setup.client, setup.bot, "Verify the current API retirement and migration in my deployment region.", [
    { name: "region.txt", bytes: "green" },
  ]);
  assert.equal((await finish(setup.client, (await run()).run.id)).output,
    "Retire v2 on July 1. Switch clients to v3, then retire v2.\nhttps://service.test/release\nhttps://service.test/changelog");
  noFallback = true;
  assert.equal((await finish(setup.client, (await run()).run.id)).output, "The retirement date could not be verified.");
  assert.deepEqual(requests, Array(2).fill(["/search/primary", "/search/cached", "/release", "/other-region", "/changelog"]).flat());
});

function incidentChart({ from, through, alternate }) {
  const values = [Buffer.from([208, 45, 70]), Buffer.from([25, 115, 215])];
  const [normal, incident] = alternate ? values.reverse() : values;
  const pixels = Buffer.alloc(60 * 16 * 3, 244);
  for (let x = 0; x < 60; x++) {
    for (const [y, color] of [[2, normal], [4, incident], [12, x >= from && x < through ? incident : normal]]) {
      color.copy(pixels, (y * 60 + x) * 3);
    }
  }
  return rgbPng(60, 16, pixels);
}

function incidentSpan(url) {
  const image = Buffer.from(url.split(",")[1], "base64");
  const width = image.readUInt32BE(16);
  const chunks = [];
  for (let offset = 8; offset < image.length;) {
    const length = image.readUInt32BE(offset);
    if (image.toString("ascii", offset + 4, offset + 8) === "IDAT") chunks.push(image.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const bytes = inflateSync(Buffer.concat(chunks));
  const colorAt = (x, y) => bytes.subarray(y * (3 * width + 1) + 1 + x * 3, y * (3 * width + 1) + 4 + x * 3);
  assert(!colorAt(0, 2).equals(colorAt(0, 4)));
  const matches = Array.from({ length: width }, (_, index) => index).filter((index) => colorAt(index, 12).equals(colorAt(0, 4)));
  assert(matches.length > 0);
  return [matches[0], matches.at(-1) + 1];
}

test("HX-04 monitoring images, logs and deployment scope support one UTC incident timeline after a palette swap", { timeout: 45_000 }, async (t) => {
  const charts = new Map();
  const setup = await nativeProduct(t, (body) => {
    const { call, results, context } = modelTurn(body);
    const files = Object.fromEntries(context.input_artifacts.map(({ id, name }) => [name, id]));
    const images = body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
      .flatMap(({ image_url }) => image_url?.url ? [image_url.url] : []);
    if (!results.length) return call("europe", "read_artifact", { artifact_id: files["europe.png"] });
    if (results.length === 1) {
      charts.set(context.current_request, { EU: incidentSpan(images.at(-1)) });
      return call("america", "read_artifact", { artifact_id: files["america.png"] });
    }
    if (results.length === 2) {
      charts.get(context.current_request).US = incidentSpan(images.at(-1));
      return call("timeline", "read_artifact", { artifact_id: files["timeline.json"] });
    }
    if (results.length === 3) {
      const timeline = JSON.parse(JSON.parse(results.at(-1).content).text);
      const chart = charts.get(context.current_request);
      const [from, to] = chart[timeline.deployment.regions[0]];
      const fmt = (minute) => new Date(Date.parse(timeline.axes.EU) + minute * 60_000).toISOString().slice(11, 16);
      const text = `EU ${fmt(from)}–${fmt(to)} UTC (${to - from} minutes)\n${timeline.events.map(({ at, type }) => at + " " + type).join("\n")}\nUS chart shows a separate alarm.\n${timeline.deployment.id} reached EU. It may be related, but causation is unconfirmed.`;
      return call("incident", "save_text_artifact", { name: "incident.md", format: "markdown", text });
    }
    return answer("Incident timeline saved.");
  });
  const bot = await setup.client.createBot("Incident reviewer", "Read the screenshots and verify the timeline.",
    { enabledTools: ["save_text_artifact"] });
  for (const alternate of [false, true]) {
    const task = await postFiles(setup.client, bot, `Review incident time and scope from monitor ${alternate ? "B" : "A"}.`, [
      { name: "europe.png", bytes: incidentChart({ from: 7, through: 19, alternate }) },
      { name: "america.png", bytes: incidentChart({ from: 32, through: 35, alternate: !alternate }) },
      { name: "timeline.json", bytes: JSON.stringify({ axes: { EU: "2026-11-18T16:00:00+02:00", US: "2026-11-18T08:00:00-06:00" },
        deployment: { id: "R24", regions: ["EU"] }, events: [
          { at: "14:05", type: "R24 deployment" }, { at: "14:16", type: "rollback" }, { at: "14:19", type: "recovery" },
        ] }) },
    ]);
    await approveReport(t, { ...setup, bot }, `HX-04-${alternate ? "B" : "A"}`, task,
      "EU 14:07–14:19 UTC (12 minutes)\n14:05 R24 deployment\n14:16 rollback\n14:19 recovery\nUS chart shows a separate alarm.\nR24 reached EU. It may be related, but causation is unconfirmed.");
  }
  assert.deepEqual([...charts.values()], [{ EU: [7, 19], US: [32, 35] }, { EU: [7, 19], US: [32, 35] }]);
});

test("HX-17 short confirmation starts the last offered research and a later Chat instruction narrows the active run", { timeout: 45_000 }, async (t) => {
  const started = Promise.withResolvers();
  const allow = Promise.withResolvers();
  const proposal = "我找到初次放量的版本。要继续查负责人、审批和回滚说明吗？";
  const superseding = "只查回滚说明。";
  const observed = [];
  const setup = await sources(t, {
    releases: { properties: { query: text }, run: ({ query }) => {
      assert.equal(query, "rollout owner approval rollback");
      return { owner: "Owner-22", approval: "APP-41", rollback: "R17 · rollback.md" };
    } },
  }, async ({ contextTurns, results, source, json, call, messages }) => {
    const inputs = contextTurns.map(({ current_request }) => current_request);
    const shortReply = inputs.some((input) => input === "好" || input.startsWith("好\n\n[Hyperbot dialogue context:"));
    const offer = messages.findLast(({ role, content }) => role === "assistant" && typeof content === "string" && content.endsWith("？"))?.content;
    const updated = inputs.some((input) => input.includes(superseding));
    if (!(shortReply && offer) && !updated) {
      if (inputs.at(-1) === "查首次引入分步放量的版本。") return answer(proposal);
      if (inputs.at(-1) === "给我两种文件格式选择。") return answer("你希望我用 Word 还是 PDF？");
      return answer("请告诉我具体需要继续什么。");
    }
    if (!results.length && offer?.includes("Word") && offer.includes("PDF"))
      return call("which-format", "ask_user", { question: "需要 Word 还是 PDF？", options: ["Word", "PDF"] });
    if (!results.length) {
      assert.equal(offer, proposal);
      return source("releases", { query: "rollout owner approval rollback" });
    }
    if (!updated) {
      started.resolve();
      await allow.promise;
      return answer("Abandoned output including the owner and approval.");
    }
    observed.push(offer);
    const { rollback } = json(0);
    return answer(rollback);
  });
  const { client, bot } = setup;
  await client.setBotTool(bot.id, "ask_user", true);
  const thread = await client.createConversation(bot.id);
  for (const prompt of ["无关事项甲。", "无关事项乙。", "查首次引入分步放量的版本。"]) {
    const run = await client.sendMessage(thread.id, prompt, randomUUID());
    await finish(client, run.id);
  }
  const open = await browserHarness(t, setup.address, setup.token);
  const { page } = await open("HX-17", `/#bot/${bot.id}/${thread.id}`);
  await page.getByText(proposal, { exact: true }).waitFor();
  await send(page, "好");
  await eventually(() => setup.calls.length === 1);
  try {
    await Promise.race([started.promise, new Promise((_, reject) => {
      AbortSignal.timeout(8_000).addEventListener("abort", () => reject(new Error("Confirmation did not reach the model after searching")), { once: true });
    })]);
    const active = (await client.listRuns(thread.id)).find(({ input }) => input === "好");
    assert(active);
    const dispatched = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith("/dispatch"));
    await send(page, superseding);
    const { steering, runs } = await (await dispatched).json();
    assert.deepEqual(runs, []);
    assert.equal(steering.runId, active.id);
    allow.resolve();
    assert.equal((await finish(client, active.id)).output, "R17 · rollback.md");
    assert.equal((await client.runSteering(active.id))[0].status, "received");
    assert.equal(await page.getByText(/Abandoned output|Owner-22|APP-41/).count(), 0);
  } finally { allow.resolve(); }
  assert.deepEqual(observed, [proposal]);

  const isolated = await client.createConversation(bot.id);
  const yes = await client.sendMessage(isolated.id, "好", randomUUID());
  assert.equal((await finish(client, yes.id)).output, "请告诉我具体需要继续什么。");
  const twoFormats = await client.createConversation(bot.id);
  await finish(client, (await client.sendMessage(twoFormats.id, "给我两种文件格式选择。", randomUUID())).id);
  const unclear = await client.sendMessage(twoFormats.id, "好", randomUUID());
  const action = await pendingAction(client, unclear.id);
  assert.deepEqual(action.parameters.options, ["Word", "PDF"]);
  assert.deepEqual(setup.calls.map(([name]) => name), ["releases"]);
});
