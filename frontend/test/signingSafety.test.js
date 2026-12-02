import { test } from "vitest";
import assert from "node:assert/strict";
import { TOKEN_2022, TRUSTED, assertTrustedConfig } from "../src/lib/tradrbotClient.js";
import { profileMessage } from "../src/lib/tradrbotApi.js";

// The fields of the relayer's /config that the guard reads.
const live = {
  cluster: TRUSTED.cluster,
  programId: TRUSTED.programId,
  collateralMint: TRUSTED.collateralMint,
  tokenProgram: TOKEN_2022,
  relayer: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
  markets: [],
};

test("a relayer config that matches the program passes", () => {
  assert.equal(assertTrustedConfig(live), live);
});

test("a config pointing at another program, mint, token program or cluster is refused", () => {
  const other = "So11111111111111111111111111111111111111112";
  assert.throws(() => assertTrustedConfig({ ...live, programId: other }), /program/);
  assert.throws(() => assertTrustedConfig({ ...live, collateralMint: other }), /collateral/);
  assert.throws(() => assertTrustedConfig({ ...live, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }), /token program/);
  assert.throws(() => assertTrustedConfig({ ...live, cluster: "testnet" }), /cluster/);
  assert.throws(() => assertTrustedConfig({ ...live, relayer: "0xdead" }), /relayer/);
});

test("the username message is built locally; only a valid nonce and expiry come from the server", () => {
  const wallet = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const nonce = `0x${"ab".repeat(32)}`;
  const expires = String(Math.floor(Date.now() / 1000) + 600);
  const message = profileMessage(wallet, "house.trader", { nonce, expires, message: "Approve a transfer" });
  assert.match(message, /^TRADR profile\nWallet: 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin\nUsername: house.trader\n/);
  assert.match(message, new RegExp(`Cluster: ${TRUSTED.cluster}$`));
  assert.throws(() => profileMessage(wallet, "x", { nonce: "0x12", expires }), /invalid challenge/);
  assert.throws(() => profileMessage(wallet, "x", { nonce, expires: String(Math.floor(Date.now() / 1000) + 86400) }), /invalid challenge/);
});
