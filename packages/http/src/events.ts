import { Readable } from "node:stream";
import type { FastifyReply } from "fastify";
import { issue } from "./http.js";
import type { EventTopic, EventUpdates } from "@hyperbot/persistence/event-updates";

type EventPage<T> = { events: T[]; scanned?: number; done?: boolean; drain?: boolean; idlePollMs?: number };
type EventSource = { updates: EventUpdates; topic: EventTopic };

export function serveEvents<T extends { id: number }>(
  reply: FastifyReply, header: string | string[] | undefined, source: EventSource,
  allowed: () => boolean, read: (cursor: number) => EventPage<T>, canEmit?: (event: T) => boolean,
) {
  if (Array.isArray(header)) return issue(reply, 400, "invalid_event_cursor");
  const cursor = Number(header ?? 0);
  if (!/^\d+$/.test(header ?? "0") || !Number.isSafeInteger(cursor)) return issue(reply, 400, "invalid_event_cursor");
  const abort = new AbortController();
  reply.raw.once("close", () => abort.abort());
  reply.type("text/event-stream; charset=utf-8").header("X-Accel-Buffering", "no");
  return reply.send(Readable.from(stream(cursor, abort.signal, source, allowed, read, canEmit)));
}

async function* stream<T extends { id: number }>(
  cursor: number, signal: AbortSignal, { updates, topic }: EventSource,
  allowed: () => boolean, read: (cursor: number) => EventPage<T>, canEmit?: (event: T) => boolean,
) {
  const deadline = Date.now() + 25_000;
  yield ": connected\n\n";
  while (!signal.aborted && allowed()) {
    const { events, scanned, done, drain, idlePollMs = 120 } = read(cursor);
    for (const event of events) {
      if (signal.aborted || !allowed()) return;
      cursor = event.id;
      if (canEmit && !canEmit(event)) continue;
      yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
    }
    if (scanned !== undefined) cursor = Math.max(cursor, scanned);
    const remaining = deadline - Date.now();
    if (done || (remaining <= 0 && !(drain && events.length))) return;
    if (events.length) continue;
    // Reading and registering the waiter are synchronous, so a local change cannot fall between them.
    await updates.wait(topic, signal, Math.min(idlePollMs, remaining));
  }
}
