/**
 * Graceful stop for the Drive process. In the container Node runs as PID 1, which has no default
 * SIGTERM action, so without a handler `docker stop` waited out its grace period and then
 * SIGKILLed the process mid-upload with the database still open. On SIGTERM/SIGINT the server
 * stops accepting connections, lets in-flight requests finish, closes the database and exits 0;
 * if that takes longer than `timeoutMs` it exits 1 anyway. A second signal is ignored while the
 * first one is being handled.
 * @param {{ close(cb: (err?: Error) => void): void, closeIdleConnections?: () => void }} server
 * @param {() => Promise<void>} closeApp
 * @param {{ proc?: NodeJS.EventEmitter & { exit(code: number): void }, timeoutMs?: number, onLog?: (msg: string, fields?: object) => void }} [options]
 */
export function installShutdown(server, closeApp, { proc = process, timeoutMs = 8000, onLog = () => {} } = {}) {
  let stopping = null;
  const stop = (signal) => {
    if (stopping) return stopping;
    onLog("shutting down", { signal });
    const timer = setTimeout(() => {
      onLog("shutdown timed out", { signal });
      proc.exit(1);
    }, timeoutMs);
    timer.unref?.();
    stopping = new Promise((resolve) => {
      server.close(() => resolve());
      // Keep-alive sockets with no request in flight would otherwise hold close() open.
      server.closeIdleConnections?.();
    })
      .then(() => closeApp())
      .then(
        () => {
          clearTimeout(timer);
          proc.exit(0);
        },
        (error) => {
          clearTimeout(timer);
          onLog("shutdown failed", { err: error instanceof Error ? error.message : String(error) });
          proc.exit(1);
        },
      );
    return stopping;
  };
  for (const signal of ["SIGTERM", "SIGINT"]) proc.on(signal, () => void stop(signal));
  return stop;
}
