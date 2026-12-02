import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  address,
  createKeyPairSignerFromBytes,
  createNoopSigner,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase58Encoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  verifySignature,
} from "@solana/kit";
import { getDepositInstructionAsync, getDepositInstructionDataDecoder, getOpenPositionInstructionAsync, getOpenPositionInstructionDataDecoder } from "@tradrbot/solana-client";
import { buildTransaction, createSessionKey, positionAddress, secretKeyOf, sessionSigner, TRUSTED } from "../src/lib/tradrbotClient.js";
import { connectWallet, WALLET_CHAIN } from "../src/lib/wallets.js";

const RELAYER = address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
const SOME = address("So11111111111111111111111111111111111111112");
const lifetime = { blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n };

const decode = (wire) => {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  return { tx, message: getCompiledTransactionMessageDecoder().decode(tx.messageBytes) };
};
const signedBy = async (tx, signer) => verifySignature(await getPublicKeyFromAddress(signer), tx.signatures[signer], tx.messageBytes);

/** A Wallet Standard wallet that signs with a local key, like Phantom would. */
async function fakeWallet() {
  const keys = await generateKeyPair();
  const account = { address: await getAddressFromPublicKey(keys.publicKey), publicKey: new Uint8Array(32), chains: [WALLET_CHAIN], features: [] };
  const seen = [];
  return {
    account,
    seen,
    wallet: {
      name: "Test Wallet",
      chains: [WALLET_CHAIN],
      accounts: [account],
      features: {
        "standard:connect": { connect: async () => ({ accounts: [account] }) },
        "solana:signMessage": { signMessage: async ({ message }) => [{ signedMessage: message, signature: await signBytes(keys.privateKey, message) }] },
        "solana:signTransaction": {
          signTransaction: (...inputs) => Promise.all(inputs.map(async ({ transaction, chain }) => {
            seen.push(chain);
            const tx = getTransactionDecoder().decode(transaction);
            const signature = await signBytes(keys.privateKey, tx.messageBytes);
            return { signedTransaction: getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [account.address]: signature } }) };
          })),
        },
      },
    },
  };
}

describe("transactions for the relayer", () => {
  it("a trade: the relayer pays the fee and signs later, the session key signs now", async () => {
    const relayer = createNoopSigner(RELAYER);
    const session = await createSessionKey();
    const authority = await sessionSigner(session);
    const open = await getOpenPositionInstructionAsync({
      executor: relayer, authority, market: SOME, userAccount: SOME, session: SOME, position: await positionAddress(SOME, 7n), priceUpdate: SOME,
      user: SOME, isLong: true, margin: 10_000_000n, leverage: 100, priceLimit: 1n, signedAt: 1_000n,
    });
    const { tx, message } = decode(await buildTransaction(relayer, lifetime, [open]));

    assert.equal(message.staticAccounts[0], RELAYER); // fee payer
    assert.equal(message.header.numSignerAccounts, 2);
    assert.equal(tx.signatures[RELAYER], null);
    assert.ok(await signedBy(tx, authority.address));
    assert.equal(message.lifetimeToken, lifetime.blockhash);

    const data = getOpenPositionInstructionDataDecoder().decode(message.instructions[0].data);
    assert.equal(data.user, SOME);
    assert.equal(data.margin, 10_000_000n);
    assert.equal(data.leverage, 100);
    assert.equal(data.signedAt, 1_000n);
    assert.equal(message.staticAccounts[message.instructions[0].programAddressIndex], TRUSTED.programId);
  });

  it("a deposit: the wallet signs through the Wallet Standard, on this build's cluster", async () => {
    const { wallet, account, seen } = await fakeWallet();
    const connected = await connectWallet(wallet);
    assert.equal(connected.user, account.address);

    const relayer = createNoopSigner(RELAYER);
    const deposit = await getDepositInstructionAsync({
      payer: relayer, user: connected.signer, userToken: SOME, vault: SOME, collateralMint: TRUSTED.collateralMint, amount: 11_000_000n,
    });
    const { tx, message } = decode(await buildTransaction(relayer, lifetime, [deposit]));

    assert.deepEqual(seen, [WALLET_CHAIN]);
    assert.equal(message.staticAccounts[0], RELAYER);
    assert.equal(tx.signatures[RELAYER], null);
    assert.ok(await signedBy(tx, account.address));
    assert.equal(getDepositInstructionDataDecoder().decode(message.instructions[0].data).amount, 11_000_000n);
  });

  it("wallet messages come back as base58 signatures over the exact text", async () => {
    const { wallet, account } = await fakeWallet();
    const connected = await connectWallet(wallet);
    const text = "TradrBot admin\nWallet: x";
    const signature = getBase58Encoder().encode(await connected.signMessage(text));
    assert.ok(await verifySignature(await getPublicKeyFromAddress(account.address), signature, new TextEncoder().encode(text)));
  });
});

describe("session keys", () => {
  it("a stored seed rebuilds the same signer, and agents get the standard 64-byte secret key", async () => {
    const key = await createSessionKey();
    const restored = await sessionSigner({ seed: key.seed });
    assert.equal(restored.address, key.address);

    const secret = getBase58Encoder().encode(secretKeyOf(key));
    assert.equal(secret.length, 64);
    assert.equal((await createKeyPairSignerFromBytes(secret)).address, key.address);
  });
});
