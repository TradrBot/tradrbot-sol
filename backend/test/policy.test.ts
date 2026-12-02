import {
  AccountRole,
  appendTransactionMessageInstructions,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getTransactionEncoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type TransactionSigner,
} from "@solana/kit";
import { COMPUTE_BUDGET_PROGRAM_ADDRESS, getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import { getCreateAssociatedTokenIdempotentInstruction, TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import {
  findConfigPda,
  findMarketPda,
  findUserAccountPda,
  getClosePositionInstruction,
  getDepositInstruction,
  getOpenPositionInstruction,
  getRevokeAllSessionsInstruction,
  getRevokeSessionInstruction,
  getSetFeesInstruction,
  getWithdrawInstruction,
  TRADRBOT_SOLANA_PROGRAM_ADDRESS,
} from "@tradrbot/solana-client";
import { beforeAll, describe, expect, it } from "vitest";

import { MARKETS } from "../src/shared/config.js";
import { eventAuthority } from "../src/shared/events.js";
import { priceFeedAccount } from "../src/shared/pyth.js";
import { auditRelayerSpend, checkTransaction, DEFAULT_LIMITS, Rejected, type PolicyContext } from "../src/relayer/policy.js";

const BLOCKHASH = { blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 100n };

let relayer: KeyPairSigner;
let relayerNoopSigner: TransactionSigner;
let user: KeyPairSigner;
let session: KeyPairSigner;
let ctx: PolicyContext;
let market: Address;
let priceAccount: Address;
let userAccount: Address;
let userToken: Address;
let mint: Address;
let vault: Address;
let config: Address;

beforeAll(async () => {
  [relayer, user, session] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  relayerNoopSigner = createNoopSigner(relayer.address);
  const others = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  [mint, vault, userToken] = [others[0]!.address, others[1]!.address, others[2]!.address];
  [config] = await findConfigPda();
  [market] = await findMarketPda({ id: 0 });
  [userAccount] = await findUserAccountPda({ owner: user.address });
  priceAccount = await priceFeedAccount(MARKETS[0]!.feedId, 0);
  ctx = {
    relayer: relayer.address,
    programId: TRADRBOT_SOLANA_PROGRAM_ADDRESS,
    config,
    eventAuthority: await eventAuthority(),
    collateralMint: mint,
    vault,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    priceAccountOf: (m) => (m === market ? priceAccount : undefined),
    limits: DEFAULT_LIMITS,
  };
});

/** The app's side: build with `feePayer`, sign with everyone except the relayer (a no-op signer for it). */
async function wire(ixs: Instruction[], feePayer: TransactionSigner = relayerNoopSigner) {
  // Clients must set a compute unit limit: added unless the test sets the budget itself.
  const instructions = ixs.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS) ? ixs : [getSetComputeUnitLimitInstruction({ units: 200_000 }), ...ixs];
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(BLOCKHASH, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const tx = await partiallySignTransactionMessageWithSigners(message);
  return Uint8Array.from(getTransactionEncoder().encode(tx));
}

async function rejection(bytes: Uint8Array): Promise<string> {
  try {
    await checkTransaction(bytes, ctx);
  } catch (e) {
    if (e instanceof Rejected) return e.code;
    throw e;
  }
  return "accepted";
}

const relayerNoop = () => relayerNoopSigner;
const deposit = (o: Partial<{ payer: TransactionSigner; user: TransactionSigner; mint: Address }> = {}) =>
  getDepositInstruction({ payer: o.payer ?? relayerNoop(), user: o.user ?? user, config, userAccount, userToken, vault, collateralMint: o.mint ?? mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS, amount: 10_000_000n });
const open = (o: Partial<{ executor: TransactionSigner; authority: TransactionSigner; priceUpdate: Address }> = {}) =>
  getOpenPositionInstruction({
    executor: o.executor ?? relayerNoop(),
    authority: o.authority ?? session,
    config,
    market,
    userAccount,
    session: session.address,
    position: vault,
    priceUpdate: o.priceUpdate ?? priceAccount,
    user: user.address,
    isLong: true,
    margin: 1_000_000n,
    leverage: 100,
    priceLimit: 0n,
    signedAt: 1_700_000_000n,
  });
const close = (extra: { address: Address; role: AccountRole }[] = []) => {
  const ix = getClosePositionInstruction({ executor: relayerNoop(), authority: session, config, market, userAccount, session: session.address, position: vault, rentPayer: relayer.address, priceUpdate: priceAccount, priceLimit: 0n, signedAt: 1_700_000_000n });
  return { ...ix, accounts: [...ix.accounts, ...extra] };
};

describe("relayer policy: accepted", () => {
  it("a deposit paid by the relayer", async () => {
    const v = await checkTransaction(await wire([deposit()]), ctx);
    expect(v.signers).toEqual([user.address]);
    expect(v.wallets).toEqual([user.address]);
    expect(v.trade).toBeUndefined();
  });

  it("an open signed by a session key, with capped compute budget", async () => {
    const v = await checkTransaction(await wire([getSetComputeUnitLimitInstruction({ units: 200_000 }), getSetComputeUnitPriceInstruction({ microLamports: 1_000n }), open()]), ctx);
    expect(v.trade).toMatchObject({ kind: "open", market, priceAccount, signedAt: 1_700_000_000n, user: user.address, authority: session.address, isLong: true, notional: 100_000_000n });
    expect(v.maxFee).toBe(5_000n * 2n + 200n);
    // A session key signed: its `user` is not a verified signer, so no wallet limit is charged yet.
    expect(v.wallets).toEqual([]);
  });

  it("a close with its two queue slots and the relayer as rent refund", async () => {
    const slots = (await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()])).map((k) => ({ address: k.address, role: AccountRole.WRITABLE }));
    const v = await checkTransaction(await wire([close(slots)]), ctx);
    expect(v.trade?.kind).toBe("close");
  });

  it("a create-ATA paid by its owner, then a withdraw", async () => {
    const ata = getCreateAssociatedTokenIdempotentInstruction({ payer: user, ata: userToken, owner: user.address, mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS });
    const withdraw = getWithdrawInstruction({ user, config, userAccount, to: userToken, vault, collateralMint: mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS, amount: 1n });
    expect(await rejection(await wire([ata, withdraw]))).toBe("accepted");
  });
});

describe("relayer policy: adversarial", () => {
  it("wrong fee payer", async () => {
    expect(await rejection(await wire([deposit({ payer: user })], user))).toBe("WrongFeePayer");
  });

  it("a missing signature", async () => {
    expect(await rejection(await wire([deposit({ user: createNoopSigner(user.address) })]))).toBe("MissingSignature");
  });

  it("a forged signature", async () => {
    const bytes = await wire([deposit()]);
    bytes[1 + 64 + 10] = bytes[1 + 64 + 10]! ^ 0xff; // the user's signature (after the relayer's empty slot)
    expect(await rejection(bytes)).toBe("InvalidSignature");
  });

  it("an extra instruction moving the relayer's SOL", async () => {
    const steal = getTransferSolInstruction({ source: relayerNoop(), destination: user.address, amount: 1_000_000_000n });
    expect(await rejection(await wire([deposit(), steal]))).toBe("Program");
  });

  it("a foreign program", async () => {
    const foreign: Instruction = { programAddress: priceAccount, accounts: [{ address: relayer.address, role: AccountRole.WRITABLE_SIGNER }], data: new Uint8Array([1]) };
    expect(await rejection(await wire([deposit(), foreign]))).toBe("Program");
  });

  it("an admin instruction of the program", async () => {
    expect(await rejection(await wire([getSetFeesInstruction({ admin: user, config, fees: { winFeeBps: 0, lossFeeBps: 0, liqFeeBps: 0 } })]))).toBe("Instruction");
  });

  it("the relayer as the depositing user (its tokens would move)", async () => {
    expect(await rejection(await wire([deposit({ user: relayerNoop(), payer: user })]))).toBe("RelayerSlot");
  });

  it("the relayer as the withdrawing user (its balance would leave)", async () => {
    const withdraw = getWithdrawInstruction({ user: relayerNoop(), config, userAccount, to: userToken, vault, collateralMint: mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS, amount: 1n });
    expect(await rejection(await wire([deposit(), withdraw]))).toBe("RelayerSlot");
  });

  it("the relayer as the trade authority", async () => {
    expect(await rejection(await wire([deposit(), open({ authority: relayerNoop() })]))).toBe("RelayerSlot");
  });

  it("an open whose executor is not the relayer", async () => {
    expect(await rejection(await wire([open({ executor: user })]))).toBe("RelayerSlot");
  });

  it("the relayer as a remaining (queue) account", async () => {
    expect(await rejection(await wire([close([{ address: relayer.address, role: AccountRole.WRITABLE }])]))).toBe("RelayerSlot");
  });

  it("more than two queue slots", async () => {
    const slots = (await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))).map((k) => ({ address: k.address, role: AccountRole.WRITABLE }));
    expect(await rejection(await wire([close(slots)]))).toBe("Accounts");
  });

  it("the relayer paying for an ATA", async () => {
    const ata = getCreateAssociatedTokenIdempotentInstruction({ payer: relayerNoop(), ata: userToken, owner: user.address, mint, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS });
    expect(await rejection(await wire([ata, deposit()]))).toBe("RelayerSlot");
  });

  it("a deposit with another mint", async () => {
    expect(await rejection(await wire([deposit({ mint: vault })]))).toBe("Accounts");
  });

  it("a trade with a price account other than the market's", async () => {
    expect(await rejection(await wire([open({ priceUpdate: vault })]))).toBe("PriceAccount");
  });

  it("compute unit price or limit above the caps, or set twice", async () => {
    expect(await rejection(await wire([getSetComputeUnitPriceInstruction({ microLamports: 50_001n }), open()]))).toBe("ComputeBudget");
    expect(await rejection(await wire([getSetComputeUnitLimitInstruction({ units: 400_001 }), open()]))).toBe("ComputeBudget");
    const limit = getSetComputeUnitLimitInstruction({ units: 1_000 });
    expect(await rejection(await wire([limit, limit, open()]))).toBe("ComputeBudget");
  });

  it("a wallet instruction whose user is not a signer", async () => {
    const ix = deposit();
    const unsigned = { ...ix, accounts: ix.accounts.map((a) => (a.address === user.address ? { address: a.address, role: AccountRole.READONLY } : a)) };
    // Another wallet signs something of its own in the same transaction, so the transaction itself is well signed.
    const own = getRevokeSessionInstruction({ user: session, session: vault, rentPayer: relayer.address });
    expect(await rejection(await wire([own, unsigned]))).toBe("MissingSignature");
  });

  it("revoke_all_sessions (users pay it themselves)", async () => {
    expect(await rejection(await wire([getRevokeAllSessionsInstruction({ user, userAccount })]))).toBe("Instruction");
  });

  it("no compute unit limit, or a worst-case fee above the cap", async () => {
    const noLimit = await wire([getSetComputeUnitPriceInstruction({ microLamports: 1n }), deposit()]);
    expect(await rejection(noLimit)).toBe("ComputeBudget");
    const pricey = await wire([getSetComputeUnitLimitInstruction({ units: 400_000 }), getSetComputeUnitPriceInstruction({ microLamports: 50_000n }), deposit()]);
    ctx = { ...ctx, limits: { ...DEFAULT_LIMITS, maxFee: 29_999n } };
    try {
      expect(await rejection(pricey)).toBe("ComputeBudget");
    } finally {
      ctx = { ...ctx, limits: DEFAULT_LIMITS };
    }
  });

  it("event accounts other than the program's", async () => {
    const ix = deposit();
    const forged = { ...ix, accounts: ix.accounts.map((a) => (a.address === ctx.eventAuthority ? { ...a, address: vault } : a)) };
    expect(await rejection(await wire([forged]))).toBe("Accounts");
  });

  it("an oversized transaction", async () => {
    expect(await rejection(new Uint8Array(1_233))).toBe("TooLarge");
  });

  it("garbage bytes", async () => {
    expect(await rejection(new Uint8Array([1, 2, 3]))).toBe("BadRequest");
  });

  it("only compute budget, nothing for the program", async () => {
    expect(await rejection(await wire([getSetComputeUnitLimitInstruction({ units: 1_000 })]))).toBe("Signers");
  });
});

describe("relayer spend audit (simulation inner instructions)", () => {
  const system = (parsed: { type: string; info: Record<string, unknown> }) => ({ programId: SYSTEM_PROGRAM_ADDRESS, accounts: [], parsed });
  const createAccount = (lamports: bigint, source = relayer.address) => {
    const data = new Uint8Array(4 + 8 + 8 + 32);
    new DataView(data.buffer).setBigUint64(4, lamports, true);
    data.set(getAddressEncoder().encode(TRADRBOT_SOLANA_PROGRAM_ADDRESS), 20);
    return { programId: SYSTEM_PROGRAM_ADDRESS, accounts: [source, user.address], data };
  };

  it("rent within the budget (compiled and parsed forms)", () => {
    expect(auditRelayerSpend([createAccount(2_000_000n)], relayer.address, 2_000_000n)).toBe(2_000_000n);
    const parsed = system({ type: "createAccount", info: { source: relayer.address, newAccount: user.address, lamports: "1461600" } });
    expect(auditRelayerSpend([parsed], relayer.address, 1_461_600n)).toBe(1_461_600n);
  });

  it("rent over the budget", () => {
    expect(() => auditRelayerSpend([createAccount(2_000_001n)], relayer.address, 2_000_000n)).toThrow(Rejected);
  });

  it("a transfer out of the relayer counts; a refund to it doesn't", () => {
    const out = system({ type: "transfer", info: { source: relayer.address, destination: user.address, lamports: "5" } });
    const refund = system({ type: "transfer", info: { source: user.address, destination: relayer.address, lamports: "99" } });
    expect(auditRelayerSpend([out, refund], relayer.address, 5n)).toBe(5n);
    expect(() => auditRelayerSpend([out], relayer.address, 4n)).toThrow(Rejected);
  });

  it("any other system instruction on the relayer", () => {
    expect(() => auditRelayerSpend([system({ type: "assign", info: { account: relayer.address, owner: user.address } })], relayer.address, 10n ** 9n)).toThrow(Rejected);
    const assign = new Uint8Array(4 + 32);
    assign[0] = 1;
    expect(() => auditRelayerSpend([{ programId: SYSTEM_PROGRAM_ADDRESS, accounts: [relayer.address], data: assign }], relayer.address, 10n ** 9n)).toThrow(Rejected);
  });
});
