/**
 * When the relayer must send `heartbeat`: the program opens direct closes (`escape_close`) once the executor has been
 * idle for `escape_delay`. Sent `margin` seconds before that, but at most half-way, so a short delay doesn't mean a
 * heartbeat on every check. Times in seconds.
 */
export function heartbeatPlan({ now, lastActivity, escapeDelay, margin }: { now: bigint; lastActivity: bigint; escapeDelay: bigint; margin: bigint }) {
  const opensAt = lastActivity + escapeDelay;
  const lead = margin < escapeDelay / 2n ? margin : escapeDelay / 2n;
  return { opensAt, due: now >= opensAt - lead };
}
