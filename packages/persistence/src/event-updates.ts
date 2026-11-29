export type EventTopic = "actions" | "runs" | "memory-capture" | `${"run" | "conversation" | "group" | "messages"}:${string}`;

/** In-process wakeups. The event stream still reads its rows from SQLite. */
export class EventUpdates {
  private readonly waiters = new Map<EventTopic, Set<() => void>>();

  wait(topic: EventTopic, signal: AbortSignal, timeoutMs: number, { unref = false } = {}): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = this.waiters.get(topic) ?? new Set<() => void>();
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        waiters.delete(wake);
        if (!waiters.size) this.waiters.delete(topic);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      if (unref) timer.unref();
      waiters.add(wake);
      this.waiters.set(topic, waiters);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  notify(topic: EventTopic): void {
    this.waiters.get(topic)?.forEach((wake) => wake());
  }
}
