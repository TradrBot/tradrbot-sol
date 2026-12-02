/**
 * The program's Anchor events (`emit_cpi!`): each one is a self-CPI to the program, an inner instruction whose data is
 * Anchor's EVENT_IX_TAG, the event discriminator and its Borsh fields. Logs are not used (they can be truncated).
 * Codecs are built from the IDL, so a field added on-chain shows up here without code changes; the TS types below name
 * the fields the services read, and a test checks them against the IDL.
 *
 * Only inner instructions to THIS program whose first account is its event authority count: the program's event
 * handler requires that PDA to sign, which only the program itself can do, so nobody else can forge one in a
 * successful transaction.
 */
import {
  getAddressDecoder,
  getBase58Encoder,
  getProgramDerivedAddress,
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
import { programId } from "./config.js";

import idl from "../../../target/idl/tradrbot_solana.json" with { type: "json" };

export type ProgramEvents = {
  Deposited: { user: Address; amount: bigint; activationFee: bigint };
  Withdrawn: { user: Address; to: Address; amount: bigint };
  PositionOpened: { positionId: bigint; position: Address; user: Address; market: number; isLong: boolean; margin: bigint; leverage: number; entryPrice: bigint; liqBufferBps: number; agent: boolean };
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

/** Anchor's EVENT_IX_TAG_LE (the u64 0x1d9acb512ea545e4 = sha256("anchor:event")[..8], little-endian): what every
 * `emit_cpi!` instruction starts with. */
export const EVENT_IX_TAG = Uint8Array.from([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);

export const eventAuthority = async (program: Address = programId()) =>
  (await getProgramDerivedAddress({ programAddress: program, seeds: ["__event_authority"] }))[0];

const startsWith = (bytes: Uint8Array, prefix: Uint8Array, at = 0) => bytes.length >= at + prefix.length && prefix.every((b, i) => bytes[at + i] === b);

/** Decodes one event instruction's data, or undefined if it isn't one of the program's events. */
export function decodeEventInstruction(data: Uint8Array): ProgramEvent | undefined {
  if (!startsWith(data, EVENT_IX_TAG)) return undefined;
  const d = decoders.find((x) => startsWith(data, x.discriminator, 8));
  return d && ({ name: d.name, data: d.decoder.decode(data, 16) } as ProgramEvent);
}

/** A transaction as `getTransaction(…, { encoding: "json" })` returns it (only what event decoding reads). */
export type JsonTransaction = {
  transaction: { message: { accountKeys: readonly string[] } };
  meta: {
    innerInstructions?: readonly { index: number; instructions: readonly { programIdIndex: number; accounts: readonly number[]; data: string }[] }[] | null;
    loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] } | null;
  } | null;
};

/** The program's events in a (successful) transaction, in execution order. */
export function eventsFromTransaction(tx: JsonTransaction, program: Address, authority: Address): ProgramEvent[] {
  const loaded = tx.meta?.loadedAddresses;
  const keys = [...tx.transaction.message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  const groups = [...(tx.meta?.innerInstructions ?? [])].sort((a, b) => a.index - b.index);
  const events: ProgramEvent[] = [];
  for (const ix of groups.flatMap((g) => g.instructions)) {
    if (keys[ix.programIdIndex] !== program || keys[ix.accounts[0] ?? -1] !== authority) continue;
    const ev = decodeEventInstruction(Uint8Array.from(getBase58Encoder().encode(ix.data)));
    if (ev) events.push(ev);
  }
  return events;
}
