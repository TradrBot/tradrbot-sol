// Solana wallets through the Wallet Standard (Phantom, Solflare, Backpack and any wallet that registers itself). The
// app only needs connect, transaction signing (the relayer pays the fee and co-signs) and message signing.
import { getWallets } from "@wallet-standard/app";
import { address, getBase58Decoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { CLUSTER } from "./backend.js";

export const WALLET_CHAIN = `solana:${CLUSTER === "mainnet-beta" ? "mainnet" : CLUSTER}`;
// The same cluster as a CAIP-2 id (genesis hash): MetaMask names Solana chains this way and does not know
// "solana:devnet", so asked with that name it signs and simulates on Mainnet.
const CAIP_CHAIN = {
  "mainnet-beta": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  testnet: "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z",
}[CLUSTER];

/** The id this wallet uses for our cluster: the one it lists (on the account, else the wallet), else the standard name. */
function chainFor(wallet, account) {
  const listed = [...(account.chains ?? []), ...(wallet.chains ?? [])];
  return [WALLET_CHAIN, CAIP_CHAIN].find((c) => c && listed.includes(c)) ?? WALLET_CHAIN;
}

/** MetaMask without our cluster turned on would sign on Mainnet: say how to turn it on instead. */
function checkCluster(wallet, account) {
  if (CLUSTER === "mainnet-beta" || !/metamask/i.test(wallet.name)) return;
  const listed = [...(account.chains ?? []), ...(wallet.chains ?? [])];
  if (listed.length && ![WALLET_CHAIN, CAIP_CHAIN].some((c) => listed.includes(c))) {
    throw new Error("MetaMask is on Solana Mainnet. Turn on Settings → Advanced → Show test networks, pick Solana Devnet, then try again.");
  }
}
const CONNECT = "standard:connect";
const SIGN_TRANSACTION = "solana:signTransaction";
const SIGN_MESSAGE = "solana:signMessage";

const isSolanaWallet = (wallet) =>
  [CONNECT, SIGN_TRANSACTION, SIGN_MESSAGE].every((feature) => feature in wallet.features) && wallet.chains.some((chain) => chain.startsWith("solana:"));

// Privy's email wallet signs in through "Email or Google", not from this list.
export const listWallets = () => getWallets().get().filter((wallet) => isSolanaWallet(wallet) && !wallet.isPrivyWallet);

/** Calls `onChange` with the Solana wallets now and whenever one registers or goes away. Returns a stop function. */
export function watchWallets(onChange) {
  const api = getWallets();
  const update = () => onChange(listWallets());
  const stops = [api.on("register", update), api.on("unregister", update)];
  update();
  return () => stops.forEach((off) => off());
}

/**
 * A kit TransactionModifyingSigner backed by the wallet: wallets may return the transaction re-encoded, so the signed
 * transaction they send back is the one that goes to the relayer.
 */
function walletSigner(wallet, account) {
  const encoder = getTransactionEncoder();
  const decoder = getTransactionDecoder();
  return Object.freeze({
    address: address(account.address),
    async modifyAndSignTransactions(transactions) {
      checkCluster(wallet, account);
      const chain = chainFor(wallet, account);
      const signed = await wallet.features[SIGN_TRANSACTION].signTransaction(
        ...transactions.map((transaction) => ({ account, chain, transaction: encoder.encode(transaction) })),
      );
      return signed.map(({ signedTransaction }, i) => Object.freeze({ ...decoder.decode(signedTransaction), lifetimeConstraint: transactions[i].lifetimeConstraint }));
    },
  });
}

export function session(wallet, account) {
  return {
    name: wallet.name,
    user: account.address,
    signer: walletSigner(wallet, account),
    /** Signs `text` (UTF-8) with the wallet; the base58 signature. */
    async signMessage(text) {
      const [{ signature }] = await wallet.features[SIGN_MESSAGE].signMessage({ account, message: new TextEncoder().encode(text) });
      return getBase58Decoder().decode(signature);
    },
    /** Calls `fn` with the wallet's accounts whenever they change (another account picked, disconnected in the wallet). */
    onAccountsChanged(fn) {
      return wallet.features["standard:events"]?.on("change", ({ accounts }) => { if (accounts) fn(accounts.map((a) => a.address)); }) ?? (() => {});
    },
  };
}

const REMEMBER_KEY = "tb.wallet.solana";
const remember = (name) => { try { if (name) localStorage.setItem(REMEMBER_KEY, name); else localStorage.removeItem(REMEMBER_KEY); } catch { /* optional */ } };
const remembered = () => { try { return localStorage.getItem(REMEMBER_KEY); } catch { return null; } };

async function connectWith(wallet, silent) {
  const { accounts } = await wallet.features[CONNECT].connect(silent ? { silent: true } : undefined);
  const account = accounts.find((a) => a.chains.some((chain) => chain.startsWith("solana:"))) ?? accounts[0];
  if (!account) {
    if (silent) return null;
    throw new Error("The wallet did not share an account.");
  }
  remember(wallet.name);
  return session(wallet, account);
}

/** Asks the wallet to connect and returns the app's handle to it ({ name, user, signer, signMessage, onAccountsChanged }). */
export const connectWallet = (wallet) => connectWith(wallet, false);

/** On page load: the wallet connected last, without any prompt; null if it is gone, locked or no longer authorized. */
export function restoreWallet() {
  const name = remembered();
  if (!name) return Promise.resolve(null);
  // Extensions register a moment after the page loads: wait for the remembered one, up to a second.
  return new Promise((resolve) => {
    let found = false;
    const stop = watchWallets((wallets) => {
      const wallet = !found && wallets.find((w) => w.name === name);
      if (!wallet) return;
      found = true;
      resolve(connectWith(wallet, true).catch(() => null));
    });
    setTimeout(() => { stop(); if (!found) resolve(null); }, 1000);
  });
}

/** "Disconnect": forgets the wallet here and in the wallet itself, so the next "Connect" asks again. */
export async function forgetWallet() {
  const name = remembered();
  remember(null);
  const wallet = listWallets().find((w) => w.name === name);
  await wallet?.features["standard:disconnect"]?.disconnect().catch(() => {});
}
