import { crc32 } from "node:zlib";
import type { FastifyInstance, FastifyReply } from "fastify";
import { validComputerFrame } from "./computer-frame.js";
import { field, issue, requestKey, value } from "./http.js";
import type { Store } from "./store.js";
import type { ToolPause } from "./tool-store.js";
import type { ToolRegistry } from "./tools.js";

const maxAvatarBytes = 40 * 1024;
const editFields = new Set(["name", "instructions", "avatar", "expectedVersion"]);
const profileBodyLimit = 90_000;
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

function validPngChunks(bytes: Buffer): boolean {
  const limit = bytes.length - pngEnd.length;
  let hasPixels = false;
  let start = 8;
  while (start + 12 <= limit) {
    const end = start + 8 + bytes.readUInt32BE(start);
    if (end + 4 > limit || crc32(bytes.subarray(start + 4, end)) !== bytes.readUInt32BE(end)) return false;
    hasPixels ||= bytes.toString("ascii", start + 4, start + 8) === "IDAT" && end > start + 8;
    start = end + 4;
  }
  return hasPixels && start === limit && bytes.subarray(limit).equals(pngEnd);
}

function readAvatar(input: unknown): Uint8Array | null | undefined {
  if (input === null) return null;
  if (typeof input !== "string" || !input.length || input.length > 4 * Math.ceil(maxAvatarBytes / 3)) return undefined;
  const bytes = Buffer.from(input, "base64");
  if (bytes.length > maxAvatarBytes || bytes.toString("base64") !== input || !validComputerFrame(bytes)
    || bytes.readUInt32BE(16) > 256 || bytes.readUInt32BE(20) > 256 || !validPngChunks(bytes)) return undefined;
  return bytes;
}

export function sendBotAvatar(reply: FastifyReply, bytes: Uint8Array | undefined) {
  if (!bytes) return issue(reply, 404, "bot_avatar_not_found");
  return reply.type("image/png").header("X-Content-Type-Options", "nosniff").send(Buffer.from(bytes));
}

export function registerBotApi(app: FastifyInstance, store: Store, tools: ToolRegistry, stop: (id: string, pause?: ToolPause) => void) {
  type BotParams = { Params: { id: string } };

  app.get("/v1/bots", async ({ principal }, reply) => principal.scopes.includes("bots")
    ? store.visibleBots(principal) : issue(reply, 403, "scope_required"));
  app.post("/v1/bots", { bodyLimit: profileBodyLimit }, async ({ principal, body, headers }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const name = field(body, "name", 100);
    const instructions = field(body, "instructions", 4_000);
    const avatarInput = value(body, "avatar");
    const avatar = readAvatar(avatarInput);
    if (!name || !instructions || (avatarInput !== undefined && avatar === undefined)) return issue(reply, 400, "invalid_bot");
    const requestedTools = value(body, "enabledTools");
    const enabledTools = requestedTools === undefined ? [] : requestedTools;
    if (!Array.isArray(enabledTools) || !enabledTools.every((tool) => typeof tool === "string")) {
      return issue(reply, 400, "invalid_bot_tools");
    }
    const toolsAvailable = enabledTools.every((tool) => tools.has(tool));
    if (key !== undefined) {
      const accepted = store.createBotOnce(name, instructions, principal, avatar ?? null, enabledTools, key, toolsAvailable);
      if (accepted === "conflict") return issue(reply, 409, "idempotency_conflict");
      if (accepted === "invalid_bot_tools") return issue(reply, 400, accepted);
      return reply.code(accepted.created ? 201 : 200).send(accepted.bot);
    }
    if (!toolsAvailable) return issue(reply, 400, "invalid_bot_tools");
    return reply.code(201).send(store.createBot(name, instructions, principal.userId, avatar, enabledTools));
  });
  app.get<BotParams>("/v1/bots/:id", async ({ principal, params }, reply) => {
    return store.visibleBot(params.id, principal) ?? issue(reply, 404, "bot_not_found");
  });
  app.get<BotParams>("/v1/bots/:id/avatar", async ({ principal, params }, reply) => {
    if (!principal.scopes.includes("bots") || !store.canUseBot(params.id, principal)) return issue(reply, 404, "bot_not_found");
    return sendBotAvatar(reply, store.botAvatar(params.id));
  });
  app.patch<BotParams>("/v1/bots/:id", { bodyLimit: profileBodyLimit }, async ({ principal, params, body }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some((key) => !editFields.has(key))) return issue(reply, 400, "invalid_bot");
    const name = field(body, "name", 100);
    const instructions = field(body, "instructions", 4_000);
    const avatar = readAvatar(value(body, "avatar"));
    const version = value(body, "expectedVersion");
    const expectedVersion = typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined;
    if ((!name && !instructions && avatar === undefined) || (Object.hasOwn(body, "name") && !name)
      || (Object.hasOwn(body, "instructions") && !instructions) || (Object.hasOwn(body, "avatar") && avatar === undefined)
      || (version !== undefined && expectedVersion === undefined)) return issue(reply, 400, "invalid_bot");

    const bot = store.updateBot(params.id, principal.userId, { name, instructions, avatar, expectedVersion });
    if (!bot) return issue(reply, 404, "bot_not_found");
    return bot === "conflict" ? issue(reply, 409, "bot_version_conflict") : bot;
  });
  app.get<BotParams>("/v1/bots/:id/shares", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    return store.workspaces.botShares(params.id);
  });
  app.post<BotParams>("/v1/bots/:id/shares", async ({ params, principal, body }, reply) => {
    const workspace = store.access.workspaceOf(principal.userId);
    if (!workspace || !principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const applicationId = field(body, "applicationId", 64);
    const userId = field(body, "userId", 64);
    if (!applicationId || !userId) return issue(reply, 400, "invalid_bot_share");
    const share = store.workspaces.shareBot(workspace, params.id, applicationId, userId);
    return share ? reply.code(201).send(share) : issue(reply, 404, "workspace_recipient_not_found");
  });
  app.delete<{ Params: { id: string; shareId: string } }>("/v1/bots/:id/shares/:shareId", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const runs = store.revokeBotShare(params.id, params.shareId);
    if (!runs) return issue(reply, 404, "bot_share_not_found");
    for (const { runId, pause } of runs) stop(runId, pause);
    return reply.code(204).send();
  });
}
