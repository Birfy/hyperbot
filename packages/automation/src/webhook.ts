import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookIngress } from "@hyperbot/core";

const eventIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const windowSeconds = 300;

export function isWebhookEventId(eventId: unknown): eventId is string {
  return typeof eventId === "string" && eventIdPattern.test(eventId);
}

export const nativeWebhookIngress: WebhookIngress = {
  verify: ({ secret, body, eventId, timestamp, signature }) => verifyWebhook(secret, body, eventId, timestamp, signature),
  verifyBearer: ({ secretHash, authorization }) => {
    const match = authorization?.match(/^Bearer ([a-f0-9]{64})$/i);
    return !!match && /^[a-f0-9]{64}$/.test(secretHash)
      && timingSafeEqual(Buffer.from(bearerHash(match[1]), "hex"), Buffer.from(secretHash, "hex"));
  },
};

function bearerHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function verifyWebhook(secret: string, raw: Uint8Array, eventId: unknown, timestamp: unknown, signature: unknown,
                              nowSeconds = Math.floor(Date.now() / 1_000)): eventId is string {
  if (!isWebhookEventId(eventId)
    || typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp)
    || typeof signature !== "string" || !/^v1=[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > windowSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}\n${eventId}\n`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
}
