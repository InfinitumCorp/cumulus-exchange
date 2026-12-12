/**
 * Per-person limits for the paid agent calls behind the catalog search (@scalvs, @conjure).
 * The browser only blocks a second call while one is running; a signed-in person calling the
 * server functions directly could otherwise start any number of OpenClaw requests (each held up
 * to 120 s) or Conjure forecasts (each a paid swarm run). Same rule as @search
 * (server/search/search.mjs createSearchRoutes), per server instance.
 */
export type UserLimiter = {
  /** A release function when the call may start, or null when this person is over a limit. */
  acquire(user: string): (() => void) | null;
};

export const SLOW_DOWN = "Slow down: too many requests in a minute. Try again shortly.";

export function createUserLimiter({
  perMinute,
  concurrent = Infinity,
  now = Date.now,
}: {
  perMinute: number;
  concurrent?: number;
  now?: () => number;
}): UserLimiter {
  const recent = new Map<string, number[]>();
  const running = new Map<string, number>();
  return {
    acquire(user) {
      const at = now();
      const times = (recent.get(user) ?? []).filter((t) => at - t < 60_000);
      const busy = running.get(user) ?? 0;
      if (times.length >= perMinute || busy >= concurrent) {
        recent.set(user, times);
        return null;
      }
      times.push(at);
      if (recent.size > 10_000) recent.clear();
      recent.set(user, times);
      running.set(user, busy + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (running.get(user) ?? 1) - 1;
        if (left > 0) running.set(user, left);
        else running.delete(user);
      };
    },
  };
}

/** @scalvs: 6 tasks a minute and 2 at once per person. */
export const scalvsLimiter = createUserLimiter({ perMinute: 6, concurrent: 2 });
/** @conjure: 6 forecast starts a minute per person (a start returns at once; the run is polled). */
export const conjureLimiter = createUserLimiter({ perMinute: 6 });
