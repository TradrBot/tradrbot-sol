/**
 * The program's Anchor events, decoded from transaction logs. Codecs are built from the IDL (events and their struct
 * types), so a field added on-chain shows up here without code changes; the TS types below name the fields the
 * services read, and a test checks them against the IDL.
 *
 * Only `Program data:` lines logged while THIS program is the one executing count: any program can log bytes that
 * look like our events, so the invoke stack in the logs is tracked.
 */
import {
  getAddressDecoder,
  getBooleanDecoder,
  getI64Decoder,
  getStructDecoder,
  getU128Decoder,
  getU16Decoder,
  getU32Decoder,
  getU64Decoder,
  getU8Decoder,
  type Address,
  type Decoder,
} from "@solana/kit";

import idl from "../../../target/idl/tradrbot_solana.json" with { type: "json" };

export type ProgramEvents = {
  Deposited: { user: Address; amount: bigint; activationFee: bigint };
  Withdrawn: { user: Address; to: Address; amount: bigint };
  PositionOpened: { positionId: bigint; user: Address; market: number; isLong: boolean; margin: bigint; leverage: number; entryPrice: bigint; agent: boolean };
  PositionClosed: { positionId: bigint; user: Address; exitPrice: bigint; payout: bigint; loss: bigint; fee: bigint };
  PositionLiquidated: { positionId: bigint; user: Address; price: bigint; margin: bigint; fee: bigint };
  HoldFeeCharged: { positionId: bigint; amount: bigint };
  PayoutQueued: { index: bigint; user: Address; amount: bigint };
  QueuePaid: { index: bigint; user: Address; amount: bigint };
  SessionRegistered: { user: Address; key: Address; expiry: bigint };
  SessionRevoked: { user: Address; key: Address };
  AllSessionsRevoked: { user: Address; epoch: bigint };
  AgentKeySet: { user: Address; key: Address; isAgent: boolean };
  MarketListed: { market: number };
  MarketRetired: { market: number; frozenPrice: bigint };
  Heartbeat: { timestamp: bigint };
  RewardsPushed: { total: bigint; toPoints: bigint; lpExcess: bigint };
  RewardPaid: { round: bigint; user: Address; amount: bigint };
};
export type EventName = keyof ProgramEvents;
export type ProgramEvent = { [K in EventName]: { name: K; data: ProgramEvents[K] } }[EventName];

type IdlType = string | { array: [string, number] } | { defined: { name: string } };
type IdlField = { name: string; type: IdlType };
type Idl = {
  address: string;
  events: { name: string; discriminator: number[] }[];
  types: { name: string; type: { kind: string; fields?: IdlField[] } }[];
};

const PRIMITIVES: Record<string, () => Decoder<unknown>> = {
  pubkey: getAddressDecoder,
  bool: getBooleanDecoder,
  u8: getU8Decoder,
  u16: getU16Decoder,
  u32: getU32Decoder,
  u64: getU64Decoder,
  i64: getI64Decoder,
  u128: getU128Decoder,
};

export const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function fieldDecoder(type: IdlType): Decoder<unknown> {
  if (typeof type === "string" && PRIMITIVES[type]) return PRIMITIVES[type]();
  throw new Error(`unsupported event field type ${JSON.stringify(type)}`);
}

const program = idl as Idl;
export const idlEvents = program.events.map((e) => {
  const fields = program.types.find((t) => t.name === e.name)?.type.fields ?? [];
  return { name: e.name, discriminator: Uint8Array.from(e.discriminator), fields };
});

const decoders = idlEvents.map((e) => ({
  name: e.name,
  discriminator: e.discriminator,
  decoder: getStructDecoder(e.fields.map((f) => [camel(f.name), fieldDecoder(f.type)] as [string, Decoder<unknown>])),
}));

/** Decodes one `Program data:` payload, or undefined if it isn't one of the program's events. */
export function decodeEvent(bytes: Uint8Array): ProgramEvent | undefined {
  const d = decoders.find((x) => bytes.length >= 8 && x.discriminator.every((b, i) => bytes[i] === b));
  if (!d) return undefined;
  return { name: d.name, data: d.decoder.decode(bytes, 8) } as ProgramEvent;
}

/** Events emitted by `programId` in a transaction's logs, in order. `truncated` if the runtime cut the logs. */
export function eventsFromLogs(logs: readonly string[], programId: string): { events: ProgramEvent[]; truncated: boolean } {
  const stack: string[] = [];
  const events: ProgramEvent[] = [];
  let truncated = false;
  for (const line of logs) {
    const invoke = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (invoke) {
      stack.push(invoke[1]!);
      continue;
    }
    if (/^Program \w+ (success|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    if (line === "Log truncated") truncated = true;
    if (stack.at(-1) !== programId || !line.startsWith("Program data: ")) continue;
    const ev = decodeEvent(Buffer.from(line.slice("Program data: ".length), "base64"));
    if (ev) events.push(ev);
  }
  return { events, truncated };
}
