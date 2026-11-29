import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stdin, stderr } from "node:process";
import { createInterface } from "node:readline/promises";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { readPersonalSession } from "./personal-local.mjs";
import { openPersonalBot } from "./personal-profile.mjs";

if (existsSync(".env")) process.loadEnvFile();

async function ask(action) {
  if (!stdin.isTTY || action.kind === "takeover") return undefined;
  const terminal = createInterface({ input: stdin, output: stderr });
  try {
    if (action.kind === "approval") {
      const { name, text } = action.parameters;
      if (name) stderr.write(`${name}\n`);
      stderr.write(`${text ?? JSON.stringify(action.parameters, null, 2)}\n`);
      const answer = await terminal.question("Allow once? [y/N] ");
      return { decision: /^(y|yes|\u662f)$/iu.test(answer.trim()) ? "approve" : "deny" };
    }
    const { question, options } = action.parameters;
    const choices = Array.isArray(options) ? options : [];
    stderr.write(`${question}\n${choices.map((choice, index) => `${index + 1}. ${choice}\n`).join("")}`);
    const answer = (await terminal.question("> ")).trim();
    const text = choices.length ? choices[Number(answer) - 1] ?? choices.find((choice) => choice === answer) : answer;
    return text ? { decision: "answer", text } : undefined;
  } finally {
    terminal.close();
  }
}

async function follow(client, id) {
  const deadline = AbortSignal.timeout(10 * 60_000);
  let cursor = 0;
  while (!deadline.aborted) {
    const run = await client.getRun(id);
    if (run.state === "succeeded") { console.log(run.output ?? ""); return; }
    if (["failed", "interrupted", "cancelled"].includes(run.state)) throw new Error(`${run.error ?? run.state} (${id})`);
    const actions = run.state === "waiting_user" ? await client.listActions(id) : [];
    for (const action of actions) {
      const resolution = await ask(action);
      if (!resolution) {
        stderr.write(`The task is waiting for input. When ready, use pnpm bot --resume ${id} to continue.\n`);
        process.exitCode = 2;
        return;
      }
      await client.resolveAction(action.id, resolution);
    }
    if (actions.length) continue;
    for await (const event of client.events(id, cursor, deadline)) {
      cursor = event.id;
      if (event.type === "run.state_changed" || event.type === "action.required") break;
    }
  }
  deadline.throwIfAborted();
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || (args[0] === "--resume" && args.length !== 2)) {
    throw new Error("Run pnpm bot \"Your message\", or pnpm bot --resume <task ID>.");
  }
  const address = process.env.HYPERBOT_API_URL;
  const session = address ? undefined : readPersonalSession();
  const token = session?.token || process.env.HYPERBOT_API_TOKEN || process.env.HYPERBOT_CHAT_CREDENTIAL;
  if (!token) throw new Error("First start pnpm bot:serve.");
  const client = new HyperbotClient(session?.baseUrl ?? (address || "http://127.0.0.1:8701"), token);
  const botId = session?.botId ?? (await openPersonalBot(client, process.env.HYPERBOT_BOT_ID)).id;
  let run;
  if (args[0] === "--resume") {
    run = await client.getRun(args[1]);
    if (run.botId !== botId) throw new Error("This task belongs to another Bot.");
  } else {
    let conversationId = session?.conversationId;
    if (!conversationId) {
      conversationId = (await client.createConversation(botId, undefined, { reuseExisting: true })).id;
    }
    run = await client.sendMessage(conversationId, args.join(" "), randomUUID());
  }
  await follow(client, run.id);
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
