import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isTerminal } from "@hyperbot/contracts";
import { HyperbotClient } from "@hyperbot/sdk";

const address = process.env.HYPERBOT_API_URL ?? "http://127.0.0.1:8701";
const state = process.env.EXAMPLE_HOST_STATE ?? "host-state";

if (process.argv[2] === "provision") {
  const adminToken = process.env.HYPERBOT_API_TOKEN;
  if (!adminToken) throw new Error("Set HYPERBOT_API_TOKEN to provision the example");
  await mkdir(state, { mode: 0o700 });
  const admin = new HyperbotClient(address, adminToken);
  const owner = await admin.currentUser();
  const app = await admin.createApplication("Research host example", ["bots"]);
  const subject = await admin.createServicePrincipal("Research host service", owner.id);
  const credential = await admin.createAppCredential(app.id, subject.id);
  const client = new HyperbotClient(address, credential.token);
  const bot = await client.createBot("Research executor", "Use the supplied catalog to answer research questions.");
  await writeFile(join(state, "binding.json"), JSON.stringify({ appId: app.id, userId: subject.id, botId: bot.id }),
    { mode: 0o600, flag: "wx" });
  await writeFile(join(state, "token"), credential.token, { mode: 0o600, flag: "wx" });
  console.log(`Provisioned ${bot.id}. Start the server with the trusted host profile.`);
} else if (process.argv[2] === "run") {
  const client = new HyperbotClient(address, await readFile(join(state, "token"), "utf8"));
  const externalId = process.argv[3] ?? randomUUID();
  let cursor = Number(process.argv[4] ?? 0);
  const signal = AbortSignal.timeout(90_000);
  const { run } = await client.submitHostExecution({
    version: 1, externalId, input: "Call read_project_status and report the current project status.",
    modelRoute: "research-gateway",
    toolCatalog: { id: "project-data", version: "1" },
    context: {
      revision: "project-v3",
      history: [{ id: "turn-1", input: "Which project is active?", output: "The Atlas project is active." }],
      protectedInstructions: "Use the Atlas project status returned by the tool.",
    },
    budget: { maxModelCalls: 5 },
  }, signal);
  let result;
  for (;;) {
    let terminal = false;
    result = await client.getHostExecution(externalId);
    for await (const event of client.hostExecutionEvents(externalId, cursor, signal)) {
      cursor = event.id;
      terminal ||= event.type === "run.state_changed" && isTerminal(event.state);
      console.log(JSON.stringify({ externalId, cursor, event: event.type }));
    }
    if (terminal) result = await client.getHostExecution(externalId);
    if (isTerminal(result.run.state)) break;
  }
  console.log(JSON.stringify({ externalId, runId: run.id, state: result.run.state, output: result.run.output }));
  if (result.run.state !== "succeeded") process.exitCode = 1;
} else {
  throw new Error("Usage: node client.mjs provision | run [external-id] [cursor]");
}
