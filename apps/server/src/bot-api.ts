import { crc32 } from "node:zlib";
import type { FastifyInstance, FastifyReply } from "fastify";
import { validComputerFrame } from "./computer-frame.js";
import { field, issue, value } from "./http.js";
import type { Store } from "./store.js";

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

export function registerBotApi(app: FastifyInstance, store: Store) {
  type BotParams = { Params: { id: string } };

  app.get("/v1/bots", async ({ principal }, reply) => principal.scopes.includes("bots")
    ? store.listBots(principal.userId) : issue(reply, 403, "scope_required"));
  app.post("/v1/bots", { bodyLimit: profileBodyLimit }, async ({ principal, body }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const name = field(body, "name", 100);
    const instructions = field(body, "instructions", 4_000);
    const avatarInput = value(body, "avatar");
    const avatar = readAvatar(avatarInput);
    if (!name || !instructions || (avatarInput !== undefined && avatar === undefined)) return issue(reply, 400, "invalid_bot");
    return reply.code(201).send(store.createBot(name, instructions, principal.userId, avatar));
  });
  app.get<BotParams>("/v1/bots/:id", async ({ principal, params }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
    return store.getBot(params.id);
  });
  app.get<BotParams>("/v1/bots/:id/avatar", async ({ principal, params }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(params.id, principal.userId)) return issue(reply, 404, "bot_not_found");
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
}
