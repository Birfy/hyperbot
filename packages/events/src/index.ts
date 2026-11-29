import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";

export type EventTopic = "actions" | "runs" | "memory-capture" | `${"run" | "conversation" | "group" | "messages"}:${string}`;

export interface EventTransport {
  subscribe(topic: EventTopic, wake: () => void): () => void;
  notify(topic: EventTopic): void | Promise<void>;
}

export const eventServices = Object.freeze({ transport: pluginService<EventTransport>("event-transport") });

export const localEventTransportPlugin: HyperbotPlugin = {
  id: "local-event-transport", version: "1", provides: [eventServices.transport],
  activate(host) { host.provide(eventServices.transport, new LocalEventTransport()); },
};

class LocalEventTransport implements EventTransport {
  private readonly waiters = new Map<EventTopic, Set<() => void>>();

  subscribe(topic: EventTopic, wake: () => void): () => void {
    const waiters = this.waiters.get(topic) ?? new Set<() => void>();
    waiters.add(wake);
    this.waiters.set(topic, waiters);
    return () => {
      waiters.delete(wake);
      if (!waiters.size) this.waiters.delete(topic);
    };
  }

  notify(topic: EventTopic): void {
    this.waiters.get(topic)?.forEach((wake) => wake());
  }
}

/** Notifications only prompt a fresh read from the durable event log. */
export class EventUpdates {
  constructor(private transport: EventTransport = new LocalEventTransport()) {}

  wait(topic: EventTopic, signal: AbortSignal, timeoutMs: number, { unref = false } = {}): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let unsubscribe: (() => void) | undefined;
      let done = false;
      const wake = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        remove(unsubscribe);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      if (unref) timer.unref();
      signal.addEventListener("abort", wake, { once: true });
      try {
        unsubscribe = this.transport.subscribe(topic, wake);
        if (done) remove(unsubscribe);
      } catch {
        // The durable log will be checked again on the normal polling deadline.
      }
    });
  }

  notify(topic: EventTopic): void {
    try { void this.transport.notify(topic)?.catch(() => {}); }
    catch { /* The committed event remains available for polling. */ }
  }
}

function remove(unsubscribe: (() => void) | undefined): void {
  try { unsubscribe?.(); }
  catch { /* Transport cleanup cannot delay the reader. */ }
}
