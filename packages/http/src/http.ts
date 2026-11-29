import type { FastifyReply } from "fastify";
import type { Principal } from "@hyperbot/persistence/access";

declare module "fastify" {
  interface FastifyRequest { principal: Principal }
}

export function value(body: unknown, name: string): unknown {
  return body && typeof body === "object" ? Reflect.get(body, name) : undefined;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function field(body: unknown, name: string, max: number): string | undefined {
  const text = value(body, name);
  return typeof text === "string" && text.trim() && text.length <= max ? text.trim() : undefined;
}

export function issue(reply: FastifyReply, status: number, code: string) {
  return reply.code(status).send({ error: code });
}

export function requestKey(key: unknown): key is string {
  return typeof key === "string" && /^[\x21-\x7e]{1,128}$/.test(key);
}

export function validExpectedAttempt(attempt: unknown): attempt is number | undefined {
  return attempt === undefined || (typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 0);
}
