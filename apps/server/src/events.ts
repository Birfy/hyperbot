import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyReply } from "fastify";
import { issue } from "./http.js";

type EventPage<T> = { events: T[]; done?: boolean };

export function serveEvents<T extends { id: number }>(
  reply: FastifyReply, header: string | string[] | undefined, allowed: () => boolean, read: (cursor: number) => EventPage<T>,
) {
  if (Array.isArray(header)) return issue(reply, 400, "invalid_event_cursor");
  const cursor = Number(header ?? 0);
  if (!/^\d+$/.test(header ?? "0") || !Number.isSafeInteger(cursor)) return issue(reply, 400, "invalid_event_cursor");
  const abort = new AbortController();
  reply.raw.once("close", () => abort.abort());
  reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no");
  return reply.send(Readable.from(stream(cursor, abort.signal, allowed, read)));
}

async function* stream<T extends { id: number }>(
  cursor: number, signal: AbortSignal, allowed: () => boolean, read: (cursor: number) => EventPage<T>,
) {
  const deadline = Date.now() + 25_000;
  yield ": connected\n\n";
  while (!signal.aborted && allowed()) {
    const { events, done } = read(cursor);
    for (const event of events) {
      if (signal.aborted || !allowed()) return;
      cursor = event.id;
      yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
    }
    if (done || Date.now() >= deadline) return;
    if (events.length) continue;
    try {
      await sleep(120, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}
