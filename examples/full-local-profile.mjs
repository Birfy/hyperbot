import { personalBotInstructions } from "./personal-profile.mjs";

/** Tools the one-click launcher enables when the profile offers them. */
export const fullLocalTools = [
  "ask_user",
  "save_text_artifact",
  "propose_bot_memory",
  "web_search",
  "fetch_webpage",
  "generate_pptx",
  "sandbox_python_file",
  "computer_shell",
];

export async function openFullLocalBot(client, botId) {
  const bots = await client.listBots();
  if (botId) {
    const bot = bots.find(({ id }) => id === botId);
    if (!bot) throw new Error("The requested Bot is unavailable.");
    await enableFullLocalTools(client, bot.id);
    return bot;
  }
  if (bots.length === 1) {
    await enableFullLocalTools(client, bots[0].id);
    return bots[0];
  }
  if (bots.length > 1) throw new Error("More than one Bot. Set HYPERBOT_BOT_ID to select one.");

  const { botTools, features } = await client.capabilities();
  const enabledTools = botTools
    ? fullLocalTools.filter((name) => botTools.includes(name))
    : [];
  if (botTools) {
    return client.createBot("Assistant", personalBotInstructions, {
      enabledTools,
      idempotencyKey: features.includes("bot-creation-idempotency")
        ? "hyperbot-full-local-bootstrap-v1"
        : undefined,
    });
  }
  const bot = await client.createBot("Assistant", personalBotInstructions);
  await enableFullLocalTools(client, bot.id);
  return bot;
}

export async function enableFullLocalTools(client, botId) {
  const { botTools } = await client.capabilities();
  const tools = botTools
    ? fullLocalTools.filter((name) => botTools.includes(name))
    : (await client.listBotTools(botId)).map(({ name }) => name).filter((name) => fullLocalTools.includes(name));
  for (const name of tools) await client.setBotTool(botId, name, true);
  return tools;
}
