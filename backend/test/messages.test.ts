import { generateKeyPairSigner, getBase58Decoder, getUtf8Encoder, signBytes, type KeyPairSigner } from "@solana/kit";
import { beforeAll, describe, expect, it } from "vitest";

import { adminMessage, agentMessage, callMessage, controlMessage, freshIssuedAt, profileMessage, referralMessage, verifyMessage } from "../src/indexer/messages.js";
import { checkUsername } from "../src/indexer/api/profiles.js";

let wallet: KeyPairSigner;
let other: KeyPairSigner;
const sign = async (s: KeyPairSigner, text: string) => getBase58Decoder().decode(await signBytes(s.keyPair.privateKey, getUtf8Encoder().encode(text)));

beforeAll(async () => {
  [wallet, other] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
});

describe("signed messages", () => {
  it("match the app's text byte for byte", () => {
    // frontend/src/lib/{referrals,agents,admin}.js and tradrbotApi.js (profileMessage)
    expect(callMessage("W", "alpha", 0, "devnet")).toBe("TradrBot call\nI came from: alpha\nWallet: W\nIssued: 1970-01-01T00:00:00.000Z\nCluster: devnet"); // frontend/src/lib/calls.js
    expect(referralMessage("W", "R", 0, "devnet")).toBe("TradrBot referral\nI was invited by R\nWallet: W\nIssued: 1970-01-01T00:00:00.000Z\nCluster: devnet");
    expect(agentMessage("W", "K", "claude", "Bob", 0, "devnet")).toBe("TradrBot agent\nWallet: W\nAgent key: K\nModel: claude\nName: Bob\nIssued: 1970-01-01T00:00:00.000Z\nCluster: devnet");
    expect(controlMessage("W", "K", "pause", 0, "devnet")).toBe("TradrBot agent control\nWallet: W\nAgent key: K\nAction: pause\nIssued: 1970-01-01T00:00:00.000Z\nCluster: devnet");
    expect(adminMessage("W", 0, "devnet")).toBe("TradrBot admin\nWallet: W\nIssued: 1970-01-01T00:00:00.000Z\nCluster: devnet");
    expect(profileMessage("W", "bob", "0xab", 0, "devnet")).toBe("TRADR profile\nWallet: W\nUsername: bob\nNonce: 0xab\nExpires: 1970-01-01T00:00:00.000Z\nCluster: devnet");
  });

  it("verifies the wallet's ed25519 signature", async () => {
    const text = adminMessage(wallet.address, 1_800_000_000, "devnet");
    expect(await verifyMessage(wallet.address, text, await sign(wallet, text))).toBe(true);
  });

  it("refuses another signer, another text, another cluster", async () => {
    const text = adminMessage(wallet.address, 1_800_000_000, "devnet");
    expect(await verifyMessage(wallet.address, text, await sign(other, text))).toBe(false);
    expect(await verifyMessage(wallet.address, `${text} `, await sign(wallet, text))).toBe(false);
    expect(await verifyMessage(wallet.address, adminMessage(wallet.address, 1_800_000_000, "mainnet"), await sign(wallet, text))).toBe(false);
  });

  it("refuses malformed input without throwing", async () => {
    const text = "x";
    expect(await verifyMessage(wallet.address, text, undefined)).toBe(false);
    expect(await verifyMessage(wallet.address, text, "0xdeadbeef")).toBe(false);
    expect(await verifyMessage(wallet.address, text, "1".repeat(200))).toBe(false);
    expect(await verifyMessage("not-an-address", text, await sign(wallet, text))).toBe(false);
  });

  it("signatures expire", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(freshIssuedAt(now - 60)).toBe(true);
    expect(freshIssuedAt(now - 16 * 60)).toBe(false);
    expect(freshIssuedAt(now + 16 * 60)).toBe(false);
    expect(freshIssuedAt("123")).toBe(false);
  });

  it("usernames: lowercase, 3-24 safe characters, nothing reserved", () => {
    expect(checkUsername(" Alice.B ")).toEqual({ ok: true, username: "alice.b" });
    for (const bad of ["ab", "-abc", "a".repeat(25), "admin", "tradrbot-team", "solana", "al ice"]) expect(checkUsername(bad).ok).toBe(false);
  });
});
