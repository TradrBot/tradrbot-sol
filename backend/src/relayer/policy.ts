/**
 * What the relayer agrees to co-sign. The relayer is the fee payer of transactions built by untrusted clients, and its
 * signature covers the WHOLE message: anywhere its address appears as a signer, the program sees the relayer signing.
 * So the rule is an allow-list, checked here without any RPC:
 *
 *   - wire size, version, no address lookup tables (every account is visible), at most `maxSigners` signers;
 *   - fee payer = the relayer, and the relayer is the only signer whose signature may be missing; every other
 *     signature must be present and valid;
 *   - instructions: ComputeBudget (unit limit required, price optional, each once, worst-case fee capped),
 *     create-ATA-idempotent for the collateral mint paid by its owner, and this program's user instructions (deposit,
 *     withdraw, register/revoke_session, open/close, create_user_account; never revoke_all_sessions: users pay it).
 *     Nothing else. A wallet instruction's `user` must be a verified signer.
 *   - the relayer may appear only in the slots the program designs for it: `executor` of open/close (required),
 *     `payer` of deposit/register_session, `rent_payer` (a refund) of close/revoke_session. Never as user, authority,
 *     token account owner, ATA payer, remaining account or anything else;
 *   - fixed accounts (config, event authority and program, mint, vault, token and system programs, the market's canonical
 *     price account) are the expected ones, and no instruction carries extra accounts except close's two queue slots.
 *
 * The verdict carries the lamports the relayer may legitimately spend (fees + the rent of what those instructions can
 * create); the server checks the simulation's inner instructions against it (`auditRelayerSpend`).
 */
import {
  AccountRole,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  verifySignature,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type SignatureBytes,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  ComputeBudgetInstruction,
  identifyComputeBudgetInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  AssociatedTokenInstruction,
  identifyAssociatedTokenInstruction,
  parseCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token-2022";
import {
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
  getCreateAccountInstructionDataDecoder,
  getCreateAccountWithSeedInstructionDataDecoder,
  getTransferSolInstructionDataDecoder,
  identifySystemInstruction,
} from "@solana-program/system";
import {
  TradrbotSolanaInstruction,
  getPositionSize,
  getSessionSize,
  getUserAccountSize,
  parseTradrbotSolanaInstruction,
} from "@tradrbot/solana-client";

export class Rejected extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type PolicyLimits = {
  maxTxBytes: number;
  maxSigners: number;
  maxInstructions: number;
  maxCuLimit: number;
  maxCuPrice: bigint; // micro-lamports per CU
  maxFee: bigint; // lamports: signatures + priority
};

export const DEFAULT_LIMITS: PolicyLimits = { maxTxBytes: 1232, maxSigners: 3, maxInstructions: 6, maxCuLimit: 400_000, maxCuPrice: 50_000n, maxFee: 40_000n };

export type PolicyContext = {
  relayer: Address;
  programId: Address;
  config: Address;
  /** The program's `__event_authority` PDA (emit_cpi accounts). */
  eventAuthority: Address;
  collateralMint: Address;
  vault: Address;
  tokenProgram: Address;
  /** market PDA → the canonical price account trades must use. */
  priceAccountOf: (market: Address) => Address | undefined;
  limits: PolicyLimits;
};

/**
 * The trade's terms, for the checks before posting a price. `user` is open's wallet: only charged once the trade is
 * known to be valid (the signer may be a session key, so `user` alone proves nothing).
 */
export type Trade =
  | { kind: "open"; market: Address; priceAccount: Address; signedAt: bigint; priceLimit: bigint; user: Address; authority: Address; isLong: boolean; notional: bigint }
  | { kind: "close"; market: Address; priceAccount: Address; signedAt: bigint; priceLimit: bigint; position: Address };

export type Verdict = {
  messageBytes: ReadonlyUint8Array;
  signatures: Record<Address, SignatureBytes | null>;
  /** Static account keys, for reading the simulation's inner instructions. */
  accountKeys: readonly Address[];
  /** Signers other than the relayer (wallets and session keys). */
  signers: Address[];
  /** Program instructions, by name (for limits and logs). */
  kinds: string[];
  /** Wallets acting in the transaction as verified signers (deposit/withdraw/session owners, a wallet trading itself). */
  wallets: Address[];
  /** Session PDAs this transaction registers (each may cost the relayer a session's rent). */
  sessions: Address[];
  trade?: Trade;
  /** Account sizes the relayer may pay rent for; plus `maxFee` lamports of fees. */
  rentSizes: number[];
  maxFee: bigint;
};

const QUEUE_ENTRY_SIZE = 8 + 8 + 32 + 8 + 32 + 1;
const LAMPORTS_PER_SIGNATURE = 5_000n;

/** Slots where the relayer may appear, per instruction; true = it must be there. */
const RELAYER_SLOTS: Partial<Record<TradrbotSolanaInstruction, Record<string, boolean>>> = {
  [TradrbotSolanaInstruction.Deposit]: { payer: false },
  [TradrbotSolanaInstruction.Withdraw]: {},
  [TradrbotSolanaInstruction.RegisterSession]: { payer: false },
  [TradrbotSolanaInstruction.RevokeSession]: { rentPayer: false },
  [TradrbotSolanaInstruction.CreateUserAccount]: {},
  [TradrbotSolanaInstruction.OpenPosition]: { executor: true },
  [TradrbotSolanaInstruction.ClosePosition]: { executor: true, rentPayer: false },
};

const reject = (code: string, message: string): never => {
  throw new Rejected(code, message);
};

type Meta = { address: Address; role: AccountRole };
type Ix = Instruction & { accounts: readonly Meta[]; data: ReadonlyUint8Array };

export async function checkTransaction(wire: Uint8Array, ctx: PolicyContext): Promise<Verdict> {
  const { limits } = ctx;
  if (wire.length > limits.maxTxBytes) reject("TooLarge", `transaction is ${wire.length} bytes (max ${limits.maxTxBytes})`);

  let tx, compiled, message;
  try {
    tx = getTransactionDecoder().decode(wire);
    compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (compiled.version === 0 && compiled.addressTableLookups?.length) reject("LookupTables", "address lookup tables are not accepted");
    message = decompileTransactionMessage(compiled);
  } catch (e) {
    if (e instanceof Rejected) throw e;
    return reject("BadRequest", "not a valid transaction");
  }
  if (!("blockhash" in message.lifetimeConstraint)) reject("BadRequest", "only recent-blockhash transactions are accepted");

  // ---- signers
  const signerKeys = compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts);
  if (message.feePayer.address !== ctx.relayer || signerKeys[0] !== ctx.relayer) reject("WrongFeePayer", "the fee payer must be the relayer");
  if (signerKeys.length < 2 || signerKeys.length > limits.maxSigners) reject("Signers", `expected 2..${limits.maxSigners} signers`);
  const signers = signerKeys.slice(1);
  for (const s of signers) {
    if (s === ctx.relayer) reject("Signers", "the relayer appears twice");
    const sig = tx.signatures[s];
    if (!sig) reject("MissingSignature", `missing signature of ${s}`);
    if (!(await verifySignature(await getPublicKeyFromAddress(s), sig!, tx.messageBytes))) reject("InvalidSignature", `invalid signature of ${s}`);
  }

  // ---- instructions
  const ixs = message.instructions as readonly Ix[];
  if (ixs.length === 0 || ixs.length > limits.maxInstructions) reject("Instructions", `expected 1..${limits.maxInstructions} instructions`);
  const signerSet = new Set<Address>(signers);
  const wallets = new Set<Address>();
  const rentSizes: number[] = [];
  const kinds: string[] = [];
  const sessions: Address[] = [];
  let cuLimit: bigint | undefined;
  let cuPrice: bigint | undefined;
  let trade: Trade | undefined;
  let programIxs = 0;

  for (const ix of ixs) {
    if (ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS) {
      if (ix.accounts?.length) reject("ComputeBudget", "compute budget instructions take no accounts");
      const kind = safe(() => identifyComputeBudgetInstruction(ix));
      if (kind === ComputeBudgetInstruction.SetComputeUnitLimit && cuLimit === undefined) {
        cuLimit = BigInt(parseSetComputeUnitLimitInstruction(ix).data.units);
        if (cuLimit > BigInt(limits.maxCuLimit)) reject("ComputeBudget", `compute unit limit above ${limits.maxCuLimit}`);
      } else if (kind === ComputeBudgetInstruction.SetComputeUnitPrice && cuPrice === undefined) {
        cuPrice = BigInt(parseSetComputeUnitPriceInstruction(ix).data.microLamports);
        if (cuPrice > limits.maxCuPrice) reject("ComputeBudget", `compute unit price above ${limits.maxCuPrice}`);
      } else reject("ComputeBudget", "only one SetComputeUnitLimit and one SetComputeUnitPrice are accepted");
      continue;
    }

    if (ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ADDRESS) {
      if (safe(() => identifyAssociatedTokenInstruction(ix)) !== AssociatedTokenInstruction.CreateAssociatedTokenIdempotent) reject("Instruction", "only create-ATA-idempotent is accepted");
      if (ix.accounts.length !== 6) reject("Accounts", "create-ATA takes exactly 6 accounts");
      const { accounts: a } = parseCreateAssociatedTokenIdempotentInstruction(ix as never);
      // The owner pays: the relayer funding ATAs would let anyone farm its rent by closing them.
      if (a.payer.address !== a.owner.address || !signerSet.has(a.owner.address)) reject("RelayerSlot", "the ATA's owner must sign and pay for it");
      if (a.mint.address !== ctx.collateralMint || a.tokenProgram.address !== ctx.tokenProgram || a.systemProgram.address !== SYSTEM_PROGRAM_ADDRESS) reject("Accounts", "ATA for another mint or program");
      if (ix.accounts.some((m) => m.address === ctx.relayer)) reject("RelayerSlot", "the relayer cannot appear in create-ATA");
      continue;
    }

    if (ix.programAddress !== ctx.programId) reject("Program", `program ${ix.programAddress} is not allowed`);
    if (++programIxs > 2) reject("Instructions", "at most two program instructions per transaction");
    const parsed = safe(() => parseTradrbotSolanaInstruction(ix));
    if (!parsed) return reject("Instruction", "unknown or malformed program instruction");
    const slots = RELAYER_SLOTS[parsed.instructionType];
    if (!slots) return reject("Instruction", `${TradrbotSolanaInstruction[parsed.instructionType]} is not a user instruction`);
    kinds.push(TradrbotSolanaInstruction[parsed.instructionType]);
    const named = parsed.accounts as Record<string, Meta | undefined>;
    const fixed = Object.keys(named).length;
    const extra = ix.accounts.slice(fixed);

    // Relayer only in its designed slots; required slots must be it.
    for (const [name, meta] of Object.entries(named)) {
      if (meta?.address === ctx.relayer && !(name in slots)) reject("RelayerSlot", `the relayer cannot be \`${name}\``);
    }
    for (const [name, required] of Object.entries(slots)) {
      if (required && named[name]?.address !== ctx.relayer) reject("RelayerSlot", `\`${name}\` must be the relayer`);
    }
    if (extra.some((m) => m.address === ctx.relayer)) reject("RelayerSlot", "the relayer cannot be a remaining account");
    if (named.config && named.config.address !== ctx.config) reject("Accounts", "wrong config account");
    // emit_cpi accounts (every instruction but create_user_account has them).
    if ("eventAuthority" in named && (named.eventAuthority?.address !== ctx.eventAuthority || named.program?.address !== ctx.programId)) reject("Accounts", "wrong event accounts");
    if (named.systemProgram && named.systemProgram.address !== SYSTEM_PROGRAM_ADDRESS) reject("Accounts", "wrong system program");
    // Wallet instructions: the wallet must be a (verified) signer, so nobody can act or spend limits in its name.
    const signedUser = () => {
      const user = named.user?.address;
      if (!user || !signerSet.has(user)) reject("MissingSignature", "the wallet must sign its own instruction");
      wallets.add(user!);
    };
    const checkToken = () => {
      if (named.collateralMint?.address !== ctx.collateralMint || named.vault?.address !== ctx.vault || named.tokenProgram?.address !== ctx.tokenProgram) {
        reject("Accounts", "wrong mint, vault or token program");
      }
    };

    switch (parsed.instructionType) {
      case TradrbotSolanaInstruction.Deposit:
        checkToken();
        signedUser();
        rentSizes.push(getUserAccountSize());
        break;
      case TradrbotSolanaInstruction.Withdraw:
        checkToken();
        signedUser();
        break;
      case TradrbotSolanaInstruction.RegisterSession:
        signedUser();
        sessions.push(parsed.accounts.session.address);
        rentSizes.push(getSessionSize());
        break;
      case TradrbotSolanaInstruction.RevokeSession:
        signedUser();
        break;
      case TradrbotSolanaInstruction.CreateUserAccount:
        // `payer` is never the relayer (no slot): the user funds its own empty account.
        break;
      case TradrbotSolanaInstruction.OpenPosition:
      case TradrbotSolanaInstruction.ClosePosition: {
        if (trade) reject("Instructions", "one trade per transaction");
        const isOpen = parsed.instructionType === TradrbotSolanaInstruction.OpenPosition;
        if (isOpen ? extra.length > 0 : extra.length > 2) reject("Accounts", "unexpected remaining accounts");
        if (extra.some((m) => m.role !== AccountRole.WRITABLE)) reject("Accounts", "queue slots must be writable non-signers");
        const market = parsed.accounts.market.address;
        const priceAccount = ctx.priceAccountOf(market);
        if (!priceAccount || parsed.accounts.priceUpdate.address !== priceAccount) reject("PriceAccount", "use the market's price account from GET /config");
        const base = { market, priceAccount: priceAccount!, signedAt: parsed.data.signedAt, priceLimit: parsed.data.priceLimit };
        if (parsed.instructionType === TradrbotSolanaInstruction.OpenPosition) {
          const d = parsed.data;
          const authority = parsed.accounts.authority.address;
          if (authority === d.user) wallets.add(d.user); // a wallet trading itself is verified; a session key's `user` is not yet
          trade = { kind: "open", ...base, user: d.user, authority, isLong: d.isLong, notional: d.margin * BigInt(d.leverage) };
        } else trade = { kind: "close", ...base, position: parsed.accounts.position.address };
        rentSizes.push(...(isOpen ? [getPositionSize()] : [QUEUE_ENTRY_SIZE, QUEUE_ENTRY_SIZE]));
        break;
      }
    }
  }
  if (programIxs === 0) reject("Instructions", "nothing for the program to do");
  // The relayer pays the priority fee: the limit must be explicit, and the worst case is bounded.
  if (cuLimit === undefined) return reject("ComputeBudget", "SetComputeUnitLimit is required");
  const maxFee = LAMPORTS_PER_SIGNATURE * BigInt(signerKeys.length) + ((cuPrice ?? 0n) * cuLimit + 999_999n) / 1_000_000n;
  if (maxFee > limits.maxFee) reject("ComputeBudget", `fee up to ${maxFee} lamports (max ${limits.maxFee})`);
  return {
    messageBytes: tx.messageBytes,
    signatures: tx.signatures,
    accountKeys: compiled.staticAccounts,
    signers,
    kinds,
    wallets: [...wallets],
    sessions,
    trade,
    rentSizes,
    maxFee,
  };
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * An inner instruction from the simulation. The RPC returns System instructions already parsed (`parsed`), others
 * compiled (`data`); both are handled.
 */
export type InnerInstruction = { programId: Address; accounts: readonly Address[]; data?: Uint8Array; parsed?: { type: string; info: Record<string, unknown> } };

/** What a System instruction does to the relayer: lamports it funds, a refund to it, or anything else (refused). */
function systemEffect(ix: InnerInstruction, relayer: Address): bigint | "refund" | "other" | undefined {
  if (ix.parsed) {
    const { type, info } = ix.parsed;
    if (!Object.values(info).includes(relayer)) return undefined;
    if ((type === "createAccount" || type === "createAccountWithSeed" || type === "transfer") && info.source === relayer) return BigInt(String(info.lamports));
    if (type === "transfer" && info.destination === relayer) return "refund";
    return "other";
  }
  if (!ix.accounts.includes(relayer) || !ix.data) return undefined;
  const kind = safe(() => identifySystemInstruction({ data: ix.data! }));
  const fromRelayer = ix.accounts[0] === relayer;
  if (kind === SystemInstruction.CreateAccount && fromRelayer) return getCreateAccountInstructionDataDecoder().decode(ix.data).lamports;
  if (kind === SystemInstruction.CreateAccountWithSeed && fromRelayer) return getCreateAccountWithSeedInstructionDataDecoder().decode(ix.data).amount;
  if (kind === SystemInstruction.TransferSol && fromRelayer) return getTransferSolInstructionDataDecoder().decode(ix.data).amount;
  if (kind === SystemInstruction.TransferSol && ix.accounts[1] === relayer) return "refund";
  return "other";
}

/**
 * Lamports the relayer funds in a simulated transaction, from its inner instructions: System create-account and
 * transfers whose source is the relayer (Anchor `init`, queue slots). Any other System instruction that touches the
 * relayer (assign, allocate, nonce…) is refused outright. Throws if the total exceeds `budget`.
 */
export function auditRelayerSpend(inner: readonly InnerInstruction[], relayer: Address, budget: bigint): bigint {
  let spent = 0n;
  for (const ix of inner) {
    if (ix.programId !== SYSTEM_PROGRAM_ADDRESS) continue;
    const effect = systemEffect(ix, relayer);
    if (effect === "other") reject("RelayerSpend", "a system instruction touches the relayer");
    if (typeof effect === "bigint") spent += effect;
  }
  if (spent > budget) reject("RelayerSpend", `the transaction would take ${spent} lamports from the relayer (max ${budget})`);
  return spent;
}
