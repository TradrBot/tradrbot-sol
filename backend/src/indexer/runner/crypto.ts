/**
 * Hosted agents' session keys at rest: AES-256-GCM with AGENT_SECRET (32 bytes, hex). The key can only open and close
 * trades for its wallet (never withdraw), and is decrypted only in memory to sign a trade.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function secret() {
  const hex = process.env.AGENT_SECRET ?? "";
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("AGENT_SECRET must be 32 bytes of hex");
  return Buffer.from(hex, "hex");
}

export const hasSecret = () => /^[0-9a-f]{64}$/i.test(process.env.AGENT_SECRET ?? "");

/** The session key's 32-byte private key (seed) → "v1.iv.tag.body". */
export function encryptKey(seed: Uint8Array) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", secret(), iv);
  const body = Buffer.concat([c.update(seed), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), body.toString("base64")].join(".");
}

export function decryptKey(blob: string): Uint8Array {
  const [v, iv, tag, body] = blob.split(".");
  if (v !== "v1" || !iv || !tag || !body) throw new Error("bad key blob");
  const d = createDecipheriv("aes-256-gcm", secret(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return new Uint8Array(Buffer.concat([d.update(Buffer.from(body, "base64")), d.final()]));
}
