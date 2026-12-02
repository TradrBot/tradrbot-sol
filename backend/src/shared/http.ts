import type { IncomingMessage, ServerResponse } from "node:http";

/** Token bucket per key (IP, signer, wallet). Keys whose bucket refilled are pruned so the map stays small. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
  ) {
    setInterval(() => this.prune(), 60_000).unref();
  }

  allow(key: string, cost = 1): boolean {
    const b = this.refill(key);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  /** Whether `cost` is available, without taking it. */
  has(key: string, cost = 1): boolean {
    return this.refill(key).tokens >= cost;
  }

  private refill(key: string) {
    const now = Date.now();
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    this.buckets.set(key, b);
    return b;
  }

  private prune() {
    const now = Date.now();
    for (const [key, b] of this.buckets) {
      if (b.tokens + ((now - b.at) / 1000) * this.perSecond >= this.burst) this.buckets.delete(key);
    }
  }
}

/** Client IP. x-forwarded-for only with TRUST_PROXY=1 (behind Caddy), else anyone could pose as any IP. */
export function clientIp(req: IncomingMessage): string {
  if (process.env.TRUST_PROXY === "1") {
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    if (first) return ipBucket(first);
  }
  return ipBucket(req.socket.remoteAddress ?? "unknown");
}

/** IPv6 is counted per /64: one user owns 2^64 addresses. IPv4 (and IPv4-mapped) as is. */
export function ipBucket(ip: string): string {
  if (!ip.includes(":") || ip === "::1" || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
  });
  res.end(body === null ? undefined : JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

/** Errors as `{ code, message }` like the rest of the API (`error` kept for the existing app). */
export const fail = (res: ServerResponse, status: number, code: string, message: string) => json(res, status, { code, message, error: message });

export async function readBody(req: IncomingMessage, max: number): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > max) throw new Error("body too large");
  }
  return body;
}

/** USDG units (6 decimals) as a decimal string. */
export function usd(v: bigint): string {
  return formatUnits(v, 6);
}

export function formatUnits(v: bigint, decimals: number): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / base}${frac ? `.${frac}` : ""}`;
}
