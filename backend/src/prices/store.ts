/** A Pyth price as Hermes sends it, with the signed update (base64 chunks) the receiver program verifies. */
export type PriceUpdate = {
  feedId: string; // hex, no 0x
  price: bigint;
  conf: bigint;
  expo: number;
  publishTime: number; // seconds
  updateData: string[]; // Pyth: the VAA chunks; fair oracle: [the base64 ed25519 signature of this price]
};

/** Latest prices per feed in memory, with a few seconds of history (ticks for the chart). */
export class PriceStore {
  private readonly byFeed = new Map<string, PriceUpdate[]>();

  constructor(private readonly historySeconds = 60) {}

  /** false if the update arrived out of order and was dropped. */
  add(update: PriceUpdate): boolean {
    const list = this.byFeed.get(update.feedId) ?? [];
    const last = list.at(-1);
    if (last && update.publishTime < last.publishTime) return false;
    list.push(update);
    const cutoff = update.publishTime - this.historySeconds;
    while (list.length > 1 && list[0]!.publishTime < cutoff) list.shift();
    this.byFeed.set(update.feedId, list);
    return true;
  }

  since(feedId: string, from: number): PriceUpdate[] {
    return (this.byFeed.get(feedId) ?? []).filter((u) => u.publishTime >= from);
  }

  latest(feedId: string): PriceUpdate | undefined {
    return this.byFeed.get(feedId)?.at(-1);
  }
}
