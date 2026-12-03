import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { modelReply } from "../../../tests/support/openai.mjs";
import { start } from "../../../tests/support/process.mjs";
import { steeringFixture } from "../../../tests/support/steering.mjs";
import { approvalCard, browserHarness, send } from "./advanced-product-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

test("HX-20 Chat restores a pending audience choice and applies a steering update to the same brief", { timeout: 38_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-nightly-brief-"));
  const { allowed: bot, database, profile } = await steeringFixture(directory, { enabledTools: ["ask_user", "save_text_artifact"] });
  const publicFacts = ["Training starts Monday.", "Registration closes Friday.", "Sign-in opens at nine.", "The help desk uses email."];
  const prompt = "Review the project brief and ask me who should receive it.";
  const change = "Include a risk matrix internally and use only the four public facts externally.";
  const answers = ["Both versions", "External only"];
  const internal = "# Internal brief\n\n| Risk | Rating |\n| --- | --- |\n| ORCHID-91 | High |\n\nUnapproved estimate: 9317.";
  const external = "# External brief\n\n" + publicFacts.map((fact) => "- " + fact).join("\n");
  const materials = JSON.stringify({ publicFacts, internal: { code: "ORCHID-91", rating: "High", estimate: 9317 } });
  const reply = "The selected briefs are ready.";
  const internalName = "Internal brief.md";
  const externalName = "External brief.md";
  const seen = [];
  const tool = (id, name, args) => ({ role: "assistant", content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  const model = createServer(async (request, response) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      const messages = body.messages;
      const source = messages.find(({ tool_call_id }) => tool_call_id === "read_materials");
      const answer = messages.find(({ tool_call_id }) => tool_call_id === "choose_audience");
      const receipts = new Set(messages.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id));
      let message;
      if (!source) {
        const { input_artifacts: [file] } = JSON.parse(messages.find(({ role, content }) => role === "user" && content.includes(prompt)).content);
        assert.equal(file.name, "brief materials.txt");
        message = tool("read_materials", "read_artifact", { artifact_id: file.id });
      } else if (!answer) {
        message = tool("choose_audience", "ask_user", { question: "Which briefs should I produce?", options: answers });
      } else {
        const { publicFacts: facts, internal: { code, rating, estimate } } = JSON.parse(JSON.parse(source.content).text);
        const update = messages.find(({ role, content }) => role === "user" && typeof content === "string" && content.includes(change));
        assert(update, "The model must receive the new restrictions before writing any file");
        const selected = answers.find((option) => answer.content.includes(option));
        assert(selected, "Expected the chosen audience in the clarification receipt");
        seen.push([selected, update.content]);
        if (selected === answers[0] && !receipts.has("write_internal")) {
          const matrix = `# Internal brief\n\n| Risk | Rating |\n| --- | --- |\n| ${code} | ${rating} |\n\nUnapproved estimate: ${estimate}.`;
          message = tool("write_internal", "save_text_artifact", { name: internalName, format: "markdown", text: matrix });
        } else if (!receipts.has("write_external")) {
          const brief = "# External brief\n\n" + facts.map((fact) => "- " + fact).join("\n");
          message = tool("write_external", "save_text_artifact", { name: externalName, format: "markdown", text: brief });
        } else message = { role: "assistant", content: reply };
      }
      modelReply(response, body, message, { id: randomUUID(), model: "nightly-audience-fixture" });
    } catch (error) {
      response.writeHead(500).end();
      t.diagnostic(String(error));
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(async () => {
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  const apiToken = "nightly-brief-api-fixture";
  const workerToken = "nightly-brief-worker-fixture";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "nightly-audience-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "loopback-fixture",
  }, "Hyperbot worker listening at ");
  const api = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_DB: database, HYPERBOT_PROFILE: profile, HYPERBOT_API_TOKEN: apiToken,
    HYPERBOT_WORKER_URL: worker.address, HYPERBOT_WORKER_TOKEN: workerToken,
  }, "Hyperbot API listening at ");

  const client = new HyperbotClient(api.address, apiToken);
  const open = await browserHarness(t, api.address, apiToken);
  const clarification = (page) => page.getByRole("region", { name: "Your answer is needed" });
  for (const [index, choice] of answers.entries()) {
    const conversation = await client.createConversation(bot.id);
    const route = `/#bot/${bot.id}/${conversation.id}`;
    const { page: original, context } = await open(`HX-20-${index}`, route);
    const url = original.url();
    const chooser = original.waitForEvent("filechooser");
    await original.getByRole("button", { name: "Attach files" }).click();
    await (await chooser).setFiles({ name: "brief materials.txt", mimeType: "text/plain", buffer: Buffer.from(materials) });
    await original.getByRole("button", { name: "Remove reference brief materials.txt", exact: true }).waitFor();
    await send(original, prompt);
    await clarification(original).getByRole("button", { name: choice, exact: true }).waitFor();
    const [run] = await client.listRuns(conversation.id);
    const initial = await pendingAction(client, run.id);
    const dispatched = original.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/conversations/${conversation.id}/dispatch`);
    await send(original, change);
    const { steering } = await (await dispatched).json();
    assert.deepEqual([steering.runId, steering.status], [run.id, "pending"]);
    assert.equal((await client.listActions(run.id))[0].id, initial.id);
    await original.close();
    const restored = await context.newPage();
    restored.setDefaultTimeout(9_000);
    await restored.goto(url);
    const card = clarification(restored);
    await card.waitFor();
    assert.equal(await card.getAttribute("data-action-id"), initial.id);
    await card.getByRole("button", { name: choice, exact: true }).click();

    const expected = index === 0 ? [internalName, externalName] : [externalName];
    for (const filename of expected) {
      const approval = approvalCard(restored).filter({ hasText: filename });
      await approval.getByRole("button", { name: "Allow once" }).click();
    }
    assert.equal((await finish(client, run.id)).output, reply);
    await restored.getByText(reply, { exact: true }).waitFor();
    assert.deepEqual((await client.listRuns(conversation.id)).map(({ id }) => id), [run.id]);
    assert.deepEqual((await client.runSteering(run.id)).map(({ id, status }) => [id, status]), [[steering.id, "received"]]);
    assert(seen.some(([audience, update]) => audience === choice && update.includes(steering.id)));
    const artifacts = await client.listArtifacts(run.id);
    assert.deepEqual(artifacts.map(({ name }) => name).sort(), expected.slice().sort());
    for (const artifact of artifacts) {
      const content = await (await client.downloadArtifact(artifact.id)).text();
      assert.equal(content, artifact.name === internalName ? internal : external);
    }
    const resolved = (await Array.fromAsync(client.events(run.id))).filter(({ type }) => type === "action.resolved");
    assert.equal(resolved.length, expected.length + 1);
    assert.equal(resolved[0].actionId, initial.id);
  }
});
