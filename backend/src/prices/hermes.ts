/**
 * Hermes (Pyth) price stream: SSE with reconnect, idle timeout and failover to a backup source. Everything it receives
 * is validated before use: it is external data that decides liquidations.
 */
import { MARKETS } from "../shared/config.js";
import { safeError } from "../shared/process.js";
import { PriceStore, type PriceUpdate } from "./store.js";

type HermesEvent = {
  signed?: "ed25519"; // the fair oracle: binary.data[i] is the signature of parsed[i]
  binary: { encoding: "base64"; data: string[] };
  parsed: { id: string; price: { price: string; conf: string; expo: number; publish_time: number } }[];
};

export type HermesSource = { url: string; apiKey?: string; name: string };

const MAX_BUFFER = 1_000_000;
const MAX_FUTURE_SECONDS = 5;

const headers = (s: HermesSource): Record<string, string> => (s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {});
const query = (feedIds: readonly string[]) => `${feedIds.map((id) => `ids[]=${id}`).join("&")}&encoding=base64&parsed=true`;

export async function streamHermes(o: {
  sources: HermesSource[];
  feedIds: readonly string[];
  onUpdate: (u: PriceUpdate) => void;
  onStatus?: (s: string) => void;
  signal?: AbortSignal;
  idleMs?: number;
  failoverAfter?: number;
  retryPrimaryMs?: number;
}) {
  const { sources, feedIds, onUpdate, onStatus = () => {}, signal, idleMs = 15_000, failoverAfter = 3, retryPrimaryMs = 5 * 60_000 } = o;
  const allowed = new Set(feedIds);
  let retryMs = 500;
  let current = 0;
  let failures = 0;
  let onBackupSince = 0;

  while (!signal?.aborted) {
    const source = sources[current]!;
    let gotData = false;
    const connection = new AbortController();
    const onAbort = () => connection.abort();
    signal?.addEventListener("abort", onAbort);
    let idle: NodeJS.Timeout | undefined;
    const backToPrimary =
      current > 0 ? setTimeout(() => connection.abort(new Error("retrying the primary source")), Math.max(0, onBackupSince + retryPrimaryMs - Date.now())) : undefined;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => connection.abort(new Error(`no Hermes data in ${idleMs} ms`)), idleMs);
    };
    try {
      touch();
      const res = await fetch(`${source.url}/v2/updates/price/stream?${query(feedIds)}`, { headers: headers(source), signal: connection.signal });
      if (!res.ok || !res.body) throw new Error(`Hermes (${source.name}) answered ${res.status}`);
      onStatus(`connected to ${source.name}`);
      retryMs = 500;
      let buffer = "";
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        touch();
        if (!gotData) {
          gotData = true;
          failures = 0;
        }
        buffer += chunk;
        if (buffer.length > MAX_BUFFER) throw new Error("Hermes message too large");
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const data = buffer
            .slice(0, end)
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .join("");
          buffer = buffer.slice(end + 2);
          if (!data) continue;
          try {
            handleEvent(JSON.parse(data) as HermesEvent, allowed, onUpdate);
          } catch {
            onStatus("invalid Hermes message, ignored");
          }
        }
      }
      onStatus("stream closed by Hermes");
    } catch (e) {
      if (signal?.aborted) return;
      onStatus(`error: ${connection.signal.reason instanceof Error ? connection.signal.reason.message : safeError(e)}`);
    } finally {
      clearTimeout(idle);
      clearTimeout(backToPrimary);
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) return;
    if (current > 0 && Date.now() - onBackupSince >= retryPrimaryMs) {
      current = 0;
      failures = 0;
      continue;
    }
    if (!gotData) failures++;
    if (failures >= failoverAfter && sources.length > 1) {
      current = (current + 1) % sources.length;
      onStatus(`${source.name} failed ${failures} times in a row: switching to ${sources[current]!.name}`);
      failures = 0;
      onBackupSince = current > 0 ? Date.now() : 0;
      retryMs = 500;
      continue;
    }
    await new Promise((r) => setTimeout(r, retryMs));
    retryMs = Math.min(retryMs * 2, 10_000);
  }
}

/** Latest price per feed by REST: an equity stream sends nothing off-hours, so a process starting at night needs this. */
export async function fetchLatest(source: HermesSource, feedIds: readonly string[], onUpdate: (u: PriceUpdate) => void) {
  const res = await fetch(`${source.url}/v2/updates/price/latest?${query(feedIds)}`, { headers: headers(source), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Hermes (${source.name}) answered ${res.status}`);
  handleEvent((await res.json()) as HermesEvent, new Set(feedIds), onUpdate);
}

/** Validates each feed of the event and drops the ones that make no sense; the rest go through. */
export function handleEvent(event: HermesEvent, allowed: Set<string>, onUpdate: (u: PriceUpdate) => void) {
  if (!Array.isArray(event?.binary?.data) || !Array.isArray(event.parsed)) throw new Error("unexpected format");
  const updateData = event.binary.data;
  if (!updateData.every((d) => typeof d === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(d))) throw new Error("invalid binary");
  const perFeed = event.signed === "ed25519";
  if (perFeed && updateData.length !== event.parsed.length) throw new Error("one signature per feed expected");
  const now = Date.now() / 1000;
  for (const [i, feed] of event.parsed.entries()) {
    const feedId = String(feed?.id ?? "").toLowerCase();
    const p = feed?.price;
    if (!allowed.has(feedId) || !p) continue;
    if (typeof p.price !== "string" || typeof p.conf !== "string" || !/^-?\d+$/.test(p.price) || !/^\d+$/.test(p.conf)) continue;
    const price = BigInt(p.price);
    if (price <= 0n) continue;
    if (!Number.isInteger(p.expo) || p.expo > 0 || p.expo < -18) continue;
    if (!Number.isInteger(p.publish_time) || p.publish_time <= 0 || p.publish_time > now + MAX_FUTURE_SECONDS) continue;
    onUpdate({ feedId, price, conf: BigInt(p.conf), expo: p.expo, publishTime: p.publish_time, updateData: perFeed ? [updateData[i]!] : updateData });
  }
}

/** In-memory price feed for a process (relayer, keepers, API, websocket). Equities on their own stream: Hermes answers
 * 403 to a whole stream if the key loses one equity feed, and that must not leave BTC/ETH without prices. */
export function createPriceFeed(o: { feedIds: readonly string[]; equityFeedIds?: readonly string[]; historySeconds?: number; onUpdate?: (u: PriceUpdate) => void; onStatus?: (s: string) => void }) {
  const url = process.env.HERMES_URL ?? "https://hermes.pyth.network";
  const sources: HermesSource[] = [{ url, apiKey: process.env.HERMES_API_KEY, name: "primary" }];
  if (process.env.HERMES_FALLBACK_URL) sources.push({ url: process.env.HERMES_FALLBACK_URL, apiKey: process.env.HERMES_FALLBACK_API_KEY, name: "fallback" });
  const store = new PriceStore(o.historySeconds);
  const controller = new AbortController();
  const add = (u: PriceUpdate) => {
    if (!store.add(u)) return;
    try {
      o.onUpdate?.(u);
    } catch (e) {
      o.onStatus?.(`error processing a price: ${safeError(e)}`);
    }
  };
  const streams = o.feedIds.length ? [streamHermes({ sources, feedIds: o.feedIds, onUpdate: add, onStatus: o.onStatus, signal: controller.signal })] : [];
  const equities = o.equityFeedIds ?? [];
  if (equities.length) {
    streams.push(streamHermes({ sources, feedIds: equities, onUpdate: add, onStatus: (s) => o.onStatus?.(`equities: ${s}`), signal: controller.signal, idleMs: 60_000 }));
    const seed = () => fetchLatest(sources[0]!, equities, add).catch((e) => o.onStatus?.(`equities: last price: ${safeError(e)}`));
    void seed();
    const timer = setInterval(seed, 60_000);
    timer.unref();
    controller.signal.addEventListener("abort", () => clearInterval(timer));
  }
  const done = Promise.all(streams).then(() => {});
  return { store, stop: () => (controller.abort(), done) };
}
export type PriceFeed = ReturnType<typeof createPriceFeed>;

/** The price feed for every market of the table (crypto on one stream, equities on another). */
export const marketPriceFeed = (o: { historySeconds?: number; onUpdate?: (u: PriceUpdate) => void; onStatus?: (s: string) => void } = {}) =>
  createPriceFeed({ feedIds: MARKETS.filter((m) => !m.equity).map((m) => m.feedId), equityFeedIds: MARKETS.filter((m) => m.equity).map((m) => m.feedId), ...o });
