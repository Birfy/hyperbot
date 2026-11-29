import type { ScheduleDispatch, SchedulePoller, ScheduleRunner } from "@hyperbot/core";
import { withDeadline } from "@hyperbot/runtime";

interface PollingOptions {
  source: SchedulePoller;
  clock(): number;
  shutdown: AbortSignal;
  interval: number;
  dispatch(id: string, now: number, activeSince: number): void;
  report(error: unknown): void;
}

export function startSchedulePolling({ source, clock, shutdown, interval, dispatch, report }: PollingOptions): () => void {
  const activeSince = clock();
  const controller = new AbortController();
  const stopping = AbortSignal.any([shutdown, controller.signal]);
  let polling = false;
  function tick() {
    if (stopping.aborted || polling) return;
    polling = true;
    const signal = AbortSignal.any([stopping, AbortSignal.timeout(5_000)]);
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return source.due(clock(), signal);
    });
    const release = () => { polling = false; };
    // Keep one underlying poll even if an adapter takes longer to acknowledge cancellation.
    void pending.then(release, release);
    void withDeadline(pending, signal).then((candidates) => {
      if (signal.aborted) return;
      if (!Array.isArray(candidates)) throw new Error("Schedule poller must return an array");
      const now = clock();
      const ids = new Set<string>();
      for (const candidate of candidates.slice(0, 1000)) {
        if (typeof candidate?.id !== "string" || !candidate.id || candidate.id.length > 64 || ids.has(candidate.id)) continue;
        ids.add(candidate.id);
        dispatch(candidate.id, now, activeSince);
        if (ids.size === 100) break;
      }
    }).catch((error: unknown) => {
      if (!stopping.aborted) report(error);
    });
  }
  tick();
  const timer = setInterval(tick, interval).unref();
  return () => {
    controller.abort();
    clearInterval(timer);
  };
}

export function createScheduleRunner(source: SchedulePoller, dispatch: ScheduleDispatch): ScheduleRunner {
  return ({ clock = Date.now, interval = 1_000, wake, report }) => {
    const shutdown = new AbortController();
    let stop: (() => void) | undefined;
    return {
      start() {
        if (shutdown.signal.aborted || stop) return;
        stop = startSchedulePolling({ source, clock, interval, shutdown: shutdown.signal, report,
          dispatch(id, now, activeSince) { if (dispatch(id, now, activeSince)) wake(); },
        });
      },
      stop() { shutdown.abort(); stop?.(); },
    };
  };
}
