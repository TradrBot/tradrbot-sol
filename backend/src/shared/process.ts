/** Logging that never leaks keys, process lifecycle, and the external dead-man ping. */

/** One line, with keys in URLs and bearer tokens masked. RPC URLs often carry the API key in the path or query. */
export function safeError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return redact(text.split("\n")[0] ?? "");
}

export function redact(text: string): string {
  return text
    .replace(/(\/v\d+\/)[A-Za-z0-9_-]{8,}/g, "$1<redacted>")
    .replace(/([?&](?:api[-_]?key|key|token)=)[^&\s"']+/gi, "$1<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1<redacted>");
}

/** Unhandled rejections are logged (the service keeps running); uncaught exceptions exit so the supervisor restarts. */
export function installProcessHandlers(name: string, shutdown: () => Promise<void> | void) {
  process.on("unhandledRejection", (e) => console.error(`[${name}] unhandled rejection: ${safeError(e)}`));
  process.on("uncaughtException", (e) => {
    console.error(`[${name}] uncaught exception: ${safeError(e)}`);
    process.exit(1);
  });
  let closing = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      try {
        await shutdown();
      } finally {
        process.exit(0);
      }
    });
  }
}

/**
 * Pings HEALTHCHECK_PING_URL every minute while `isAlive()` holds, so an outside monitor alerts when the process dies,
 * hangs or stops doing its job. No URL, no ping.
 */
export function startDeadManPing(service: string, isAlive: () => boolean | Promise<boolean>, url = process.env.HEALTHCHECK_PING_URL) {
  if (!url) return;
  const ping = async () => {
    if (!(await Promise.resolve().then(isAlive).catch(() => false))) return;
    await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch((e) => console.error(`[${service}] health ping: ${safeError(e)}`));
  };
  void ping();
  setInterval(() => void ping(), 60_000).unref();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
