import { createHash } from "node:crypto";

import { address, getBase58Decoder, getU64Encoder } from "@solana/kit";
import { TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD } from "@tradrbot/solana-client";
import { describe, expect, it } from "vitest";

import { camel, EVENT_IX_TAG, eventAuthority, eventsFromTransaction, idlEvents, type JsonTransaction, type ProgramEvents } from "../src/shared/events.js";
import { describeError } from "../src/shared/program-errors.js";

const PROGRAM = address("GjUSGTPd7JG7pQ7iDWZuzkXNWTsSoLQ8NUpLeoB5iNGh");

/** The fields each consumed event type names, so a renamed/removed IDL field breaks this test, not production. */
const CONSUMED: { [K in keyof ProgramEvents]: (keyof ProgramEvents[K])[] } = {
  Deposited: ["user", "amount", "activationFee"],
  Withdrawn: ["user", "to", "amount"],
  PositionOpened: ["positionId", "position", "user", "market", "isLong", "margin", "leverage", "entryPrice", "liqBufferBps", "agent"],
  PositionClosed: ["positionId", "user", "exitPrice", "payout", "loss", "fee"],
  PositionLiquidated: ["positionId", "user", "price", "margin", "fee"],
  HoldFeeCharged: ["positionId", "amount"],
  PayoutQueued: ["index", "user", "amount"],
  QueuePaid: ["index", "user", "amount"],
  SessionRegistered: ["user", "key", "expiry"],
  SessionRevoked: ["user", "key"],
  AllSessionsRevoked: ["user", "epoch"],
  AgentKeySet: ["user", "key", "isAgent"],
  MarketListed: ["market"],
  MarketRetired: ["market", "frozenPrice"],
  Heartbeat: ["timestamp"],
  RewardsPushed: ["total", "toPoints", "lpExcess"],
  RewardPaid: ["round", "user", "amount"],
};

describe("events", () => {
  it("every field the services read exists in the IDL", () => {
    for (const [name, fields] of Object.entries(CONSUMED)) {
      const idl = idlEvents.find((e) => e.name === name);
      expect(idl, name).toBeDefined();
      expect(idl!.fields.map((f) => camel(f.name))).toEqual(expect.arrayContaining(fields as string[]));
    }
  });

  it("EVENT_IX_TAG is Anchor's EVENT_IX_TAG_LE: sha256(\"anchor:event\")[..8] read as a u64, little-endian", () => {
    expect(Buffer.from(EVENT_IX_TAG)).toEqual(Buffer.from(createHash("sha256").update("anchor:event").digest().subarray(0, 8)).reverse());
  });

  it("decodes only the program's own event instructions (signed by its event authority)", async () => {
    const authority = await eventAuthority(PROGRAM);
    const disc = idlEvents.find((e) => e.name === "HoldFeeCharged")!.discriminator;
    const data = getBase58Decoder().decode(Uint8Array.from([...EVENT_IX_TAG, ...disc, ...getU64Encoder().encode(7n), ...getU64Encoder().encode(42n)]));
    const foreign = "Fore1gnProgram1111111111111111111111111111";
    const other = "Other11111111111111111111111111111111111111";
    // keys: 0 relayer, 1 our program, 2 event authority, 3 foreign program, 4 another account (loaded via a table)
    const tx: JsonTransaction = {
      transaction: { message: { accountKeys: ["Relayer1111111111111111111111111111111111111", PROGRAM, authority, foreign] } },
      meta: {
        loadedAddresses: { writable: [], readonly: [other] },
        innerInstructions: [
          {
            index: 1,
            instructions: [
              { programIdIndex: 1, accounts: [4], data }, // our program, but not our event authority: ignored
              { programIdIndex: 3, accounts: [2], data }, // another program: ignored
            ],
          },
          { index: 0, instructions: [{ programIdIndex: 1, accounts: [2], data }] }, // genuine (and first: sorted by index)
        ],
      },
    };
    expect(eventsFromTransaction(tx, PROGRAM, authority)).toEqual([{ name: "HoldFeeCharged", data: { positionId: 7n, amount: 42n } }]);
  });

  it("names program and Anchor errors", () => {
    expect(describeError({ InstructionError: [0, { Custom: 2006 }] }).code).toBe("ConstraintSeeds");
    expect(describeError({ InstructionError: [1, { Custom: TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD }] }).code).toBe("PriceTooOld");
  });
});
