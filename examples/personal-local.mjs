import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const personalDirectory = () => resolve(process.env.HYPERBOT_PERSONAL_DIR || "data/personal");
export const personalSessionPath = () => join(personalDirectory(), "session.json");

export function readPersonalSession() {
  let text;
  try { text = readFileSync(personalSessionPath(), "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const session = JSON.parse(text);
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(session?.baseUrl ?? "") || !/^[a-f0-9]{64}$/.test(session?.token ?? "")
      || typeof session.botId !== "string" || typeof session.conversationId !== "string") {
    throw new Error("Personal Bot session settings are invalid. Restart pnpm bot:serve.");
  }
  return session;
}

export function publishPersonalSession(session) {
  const path = personalSessionPath();
  const pending = join(personalDirectory(), `.session-${randomUUID()}`);
  try {
    writeFileSync(pending, JSON.stringify(session), { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }
}
