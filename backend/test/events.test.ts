import { getU64Encoder } from "@solana/kit";
import { TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD } from "@tradrbot/solana-client";
import { describe, expect, it } from "vitest";

import { camel, eventsFromLogs, idlEvents, type ProgramEvents } from "../src/shared/events.js";
import { describeError } from "../src/shared/program-errors.js";

const PROGRAM = "GjUSGTPd7JG7pQ7iDWZuzkXNWTsSoLQ8NUpLeoB5iNGh";

/** The fields each consumed event type names, so a renamed/removed IDL field breaks this test, not production. */
const CONSUMED: { [K in keyof ProgramEvents]: (keyof ProgramEvents[K])[] } = {
  Deposited: ["user", "amount", "activationFee"],
  Withdrawn: ["user", "to", "amount"],
  PositionOpened: ["positionId", "user", "market", "isLong", "margin", "leverage", "entryPrice", "agent"],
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

  it("decodes only what this program logged (invoke stack tracked)", () => {
    const disc = idlEvents.find((e) => e.name === "HoldFeeCharged")!.discriminator;
    const payload = Buffer.from([...disc, ...getU64Encoder().encode(7n), ...getU64Encoder().encode(42n)]).toString("base64");
    const foreign = "Fore1gnProgram1111111111111111111111111111";
    const logs = [
      `Program ${PROGRAM} invoke [1]`,
      `Program data: ${payload}`,
      `Program ${foreign} invoke [2]`,
      `Program data: ${payload}`, // forged by a CPI'd program: ignored
      `Program ${foreign} success`,
      `Program ${PROGRAM} success`,
      `Program ${foreign} invoke [1]`,
      `Program data: ${payload}`, // another top-level program: ignored
      `Program ${foreign} success`,
    ];
    const { events } = eventsFromLogs(logs, PROGRAM);
    expect(events).toEqual([{ name: "HoldFeeCharged", data: { positionId: 7n, amount: 42n } }]);
  });

  it("names program and Anchor errors", () => {
    expect(describeError({ InstructionError: [0, { Custom: 2006 }] }).code).toBe("ConstraintSeeds");
    expect(describeError({ InstructionError: [1, { Custom: TRADRBOT_SOLANA_ERROR__PRICE_TOO_OLD }] }).code).toBe("PriceTooOld");
  });
});
