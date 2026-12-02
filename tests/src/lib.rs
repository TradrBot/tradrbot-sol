//! End-to-end tests of the program on LiteSVM (in-process Solana VM): the real .so from `anchor build`.
#![cfg(test)]

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use litesvm::LiteSVM;
use litesvm_token::{CreateAssociatedTokenAccount, CreateMint, MintTo};
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;
use tradrbot_solana::constants::*;
use tradrbot_solana::oracle::PRICE_UPDATE_V2_DISCRIMINATOR;
use tradrbot_solana::state::*;
use tradrbot_solana::{accounts as acc, instruction as ix, CloseParams, InitParams, OpenParams};

const WAD: u128 = 1_000_000_000_000_000_000;
const USD: u64 = 1_000_000;
const T0: i64 = 1_800_000_000;
const BTC_FEED: [u8; 32] = [7u8; 32];
const LOADER: Pubkey = Pubkey::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
const TOKEN_PROGRAM: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SYSTEM_PROGRAM: Pubkey = Pubkey::from_str_const("11111111111111111111111111111111");

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &tradrbot_solana::ID).0
}
fn event_authority() -> Pubkey {
    pda(&[b"__event_authority"])
}
fn config_pda() -> Pubkey {
    pda(&[SEED_CONFIG])
}
const ATA_PROGRAM: Pubkey = Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
fn vault_pda() -> Pubkey {
    Pubkey::find_program_address(&[config_pda().as_ref(), TOKEN_PROGRAM.as_ref(), MINT.with(|m| *m.borrow()).as_ref()], &ATA_PROGRAM).0
}
thread_local! { static MINT: std::cell::RefCell<Pubkey> = std::cell::RefCell::new(Pubkey::default()); }
fn market_pda(id: u32) -> Pubkey {
    pda(&[SEED_MARKET, &id.to_le_bytes()])
}
fn user_pda(owner: &Pubkey) -> Pubkey {
    pda(&[SEED_USER, owner.as_ref()])
}
fn position_pda(owner: &Pubkey, nonce: u64) -> Pubkey {
    pda(&[SEED_POSITION, owner.as_ref(), &nonce.to_le_bytes()])
}
fn queue_pda(position_id: u64, slot: u8) -> Pubkey {
    pda(&[SEED_QUEUE, &position_id.to_le_bytes(), &[slot]])
}
fn session_pda(user: &Pubkey, key: &Pubkey) -> Pubkey {
    pda(&[SEED_SESSION, user.as_ref(), key.as_ref()])
}
fn meta(pubkey: Pubkey) -> anchor_lang::prelude::AccountMeta {
    anchor_lang::prelude::AccountMeta::new(pubkey, false)
}

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    relayer: Keypair,
    dev: Keypair,
    mint: Pubkey,
    price: Pubkey, // the BTC PriceUpdateV2 account
    atas: std::collections::HashMap<Pubkey, Pubkey>,
    positions: std::collections::HashMap<u64, Pubkey>, // position id -> its PDA
}

impl Env {
    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }
    fn warp(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += secs;
        c.slot += 1;
        self.svm.set_sysvar(&c);
        self.svm.expire_blockhash();
    }
    fn send(&mut self, ixs: &[Instruction], payer: &Keypair, signers: &[&Keypair]) -> Result<(), String> {
        let mut all: Vec<&Keypair> = vec![payer];
        for s in signers {
            if s.pubkey() != payer.pubkey() {
                all.push(s);
            }
        }
        let msg = Message::new(ixs, Some(&payer.pubkey()));
        let tx = Transaction::new(&all, msg, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?}\n{}", e.err, e.meta.logs.join("\n")));
        self.svm.expire_blockhash(); // identical later transactions must not be deduplicated
        r
    }
    fn set_price(&mut self, usd: f64, publish_time: i64) {
        // Pyth-style: price * 10^-8, conf 0.01%
        let price = (usd * 1e8) as i64;
        let conf = (price / 10_000) as u64;
        let mut d = Vec::new();
        d.extend_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
        d.extend_from_slice(&[0u8; 32]); // write authority
        d.push(1); // VerificationLevel::Full
        d.extend_from_slice(&BTC_FEED);
        d.extend_from_slice(&price.to_le_bytes());
        d.extend_from_slice(&conf.to_le_bytes());
        d.extend_from_slice(&(-8i32).to_le_bytes());
        d.extend_from_slice(&publish_time.to_le_bytes());
        d.extend_from_slice(&publish_time.to_le_bytes());
        d.extend_from_slice(&price.to_le_bytes());
        d.extend_from_slice(&conf.to_le_bytes());
        d.extend_from_slice(&0u64.to_le_bytes());
        self.svm
            .set_account(self.price, Account { lamports: 10_000_000, data: d, owner: PYTH_RECEIVER_ID, executable: false, rent_epoch: 0 })
            .unwrap();
    }
    fn config(&self) -> Config {
        let a = self.svm.get_account(&config_pda()).unwrap();
        Config::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    fn user(&self, owner: &Pubkey) -> UserAccount {
        let a = self.svm.get_account(&user_pda(owner)).unwrap();
        UserAccount::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    fn market(&self) -> Market {
        let a = self.svm.get_account(&market_pda(0)).unwrap();
        Market::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    fn token_balance(&self, account: &Pubkey) -> u64 {
        let a = self.svm.get_account(account).unwrap();
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }
    fn ata(&mut self, owner: &Pubkey) -> Pubkey {
        if let Some(a) = self.atas.get(owner) {
            return *a;
        }
        let payer = self.admin.insecure_clone();
        let mint = self.mint;
        let a = CreateAssociatedTokenAccount::new(&mut self.svm, &payer, &mint).owner(owner).send().unwrap();
        self.atas.insert(*owner, a);
        a
    }
    fn mint_to(&mut self, to: &Pubkey, amount: u64) {
        let admin = self.admin.insecure_clone();
        let mint = self.mint;
        MintTo::new(&mut self.svm, &admin, &mint, to, amount).send().unwrap();
    }
    /// vault >= every bucket the program owes (queued winners are an unbacked liability, by design).
    fn assert_solvent_books(&self) {
        let c = self.config();
        let owed = c.total_balances + c.total_margin + c.lp_cash + c.side_bucket + c.staker_fee_accrued + c.dev_fee_accrued + c.rewards_pool + c.round_budget - c.round_paid;
        assert!(self.token_balance(&vault_pda()) >= owed, "vault {} < books {}", self.token_balance(&vault_pda()), owed);
    }

    // ---------------------------------------------------------------- instructions

    fn deposit(&mut self, user: &Keypair, amount: u64) -> Result<(), String> {
        let user_token = self.ata(&user.pubkey());
        self.mint_to(&user_token, amount);
        let i = Instruction {
            program_id: tradrbot_solana::ID,
            accounts: acc::Deposit { event_authority: event_authority(), program: tradrbot_solana::ID, 
                payer: self.relayer.pubkey(),
                user: user.pubkey(),
                config: config_pda(),
                user_account: user_pda(&user.pubkey()),
                user_token,
                vault: vault_pda(),
                collateral_mint: self.mint,
                token_program: TOKEN_PROGRAM,
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: ix::Deposit { amount }.data(),
        };
        let relayer = self.relayer.insecure_clone();
        self.send(&[i], &relayer, &[user])
    }

    fn register_session(&mut self, user: &Keypair, key: &Pubkey, expiry: i64) -> Result<(), String> {
        let i = Instruction {
            program_id: tradrbot_solana::ID,
            accounts: acc::RegisterSession { event_authority: event_authority(), program: tradrbot_solana::ID, 
                payer: self.relayer.pubkey(),
                user: user.pubkey(),
                user_account: user_pda(&user.pubkey()),
                session: session_pda(&user.pubkey(), key),
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: ix::RegisterSession { key: *key, expiry }.data(),
        };
        let relayer = self.relayer.insecure_clone();
        self.send(&[i], &relayer, &[user])
    }

    fn open(&mut self, user: &Pubkey, authority: &Keypair, is_long: bool, margin: u64, leverage: u16) -> Result<u64, String> {
        let id = self.config().next_position_id;
        let position = position_pda(user, self.user(user).position_nonce);
        let session = if authority.pubkey() != *user { Some(session_pda(user, &authority.pubkey())) } else { None };
        let metas = acc::OpenPosition { event_authority: event_authority(), program: tradrbot_solana::ID, 
            executor: self.relayer.pubkey(),
            authority: authority.pubkey(),
            config: config_pda(),
            market: market_pda(0),
            user_account: user_pda(user),
            session,
            position,
            price_update: self.price,
            system_program: SYSTEM_PROGRAM,
        }
        .to_account_metas(None);
        self.positions.insert(id, position);
        let p = OpenParams { user: *user, is_long, margin, leverage, price_limit: 0, signed_at: self.now() - 1 };
        let i = Instruction { program_id: tradrbot_solana::ID, accounts: metas, data: ix::OpenPosition { p }.data() };
        let relayer = self.relayer.insecure_clone();
        self.send(&[i], &relayer, &[authority]).map(|_| id)
    }

    fn close(&mut self, id: u64, owner: &Pubkey, authority: &Keypair) -> Result<(), String> {
        let session = if authority.pubkey() != *owner { Some(session_pda(owner, &authority.pubkey())) } else { None };
        let mut metas = acc::ClosePosition { event_authority: event_authority(), program: tradrbot_solana::ID, 
            executor: self.relayer.pubkey(),
            authority: authority.pubkey(),
            config: config_pda(),
            market: market_pda(0),
            user_account: user_pda(owner),
            session,
            position: self.positions[&id],
            rent_payer: self.relayer.pubkey(),
            price_update: self.price,
            system_program: SYSTEM_PROGRAM,
        }
        .to_account_metas(None);
        // Free queue slots, in case the pool can't pay the win in full.
        metas.push(meta(queue_pda(id, 0)));
        metas.push(meta(queue_pda(id, 1)));
        let p = CloseParams { price_limit: 0, signed_at: self.now() - 1 };
        let i = Instruction { program_id: tradrbot_solana::ID, accounts: metas, data: ix::ClosePosition { p }.data() };
        let relayer = self.relayer.insecure_clone();
        self.send(&[i], &relayer, &[authority])
    }

    fn liquidate(&mut self, id: u64, owner: &Pubkey, keeper: &Keypair) -> Result<(), String> {
        let i = Instruction {
            program_id: tradrbot_solana::ID,
            accounts: acc::Liquidate { event_authority: event_authority(), program: tradrbot_solana::ID, 
                keeper: keeper.pubkey(),
                config: config_pda(),
                market: market_pda(0),
                user_account: user_pda(owner),
                position: self.positions[&id],
                rent_payer: self.relayer.pubkey(),
                price_update: self.price,
            }
            .to_account_metas(None),
            data: ix::Liquidate {}.data(),
        };
        self.send(&[i], keeper, &[])
    }

    fn withdraw(&mut self, signer: &Keypair, owner: &Pubkey, amount: u64) -> Result<(), String> {
        let to = self.ata(&Keypair::new().pubkey());
        let i = Instruction {
            program_id: tradrbot_solana::ID,
            accounts: acc::Withdraw { event_authority: event_authority(), program: tradrbot_solana::ID, 
                user: signer.pubkey(),
                config: config_pda(),
                user_account: user_pda(owner),
                to,
                vault: vault_pda(),
                collateral_mint: self.mint,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
            data: ix::Withdraw { amount }.data(),
        };
        let relayer = self.relayer.insecure_clone();
        self.send(&[i], &relayer, &[signer])
    }

    fn fund_pool(&mut self, amount: u64) {
        let admin = self.admin.insecure_clone();
        let funder_token = self.ata(&admin.pubkey());
        self.mint_to(&funder_token, amount);
        let i = Instruction {
            program_id: tradrbot_solana::ID,
            accounts: acc::FundPool { event_authority: event_authority(), program: tradrbot_solana::ID, 
                funder: admin.pubkey(),
                config: config_pda(),
                funder_token,
                vault: vault_pda(),
                collateral_mint: self.mint,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
            data: ix::FundPool { amount }.data(),
        };
        self.send(&[i], &admin, &[]).unwrap();
    }

    fn harvest(&mut self, entries: &[(u64, u8, Pubkey)]) {
        let mut metas = acc::Harvest { event_authority: event_authority(), program: tradrbot_solana::ID,  config: config_pda() }.to_account_metas(None);
        for (position_id, slot, user) in entries {
            metas.push(meta(queue_pda(*position_id, *slot)));
            metas.push(meta(user_pda(user)));
            metas.push(meta(self.relayer.pubkey()));
        }
        let i = Instruction { program_id: tradrbot_solana::ID, accounts: metas, data: ix::Harvest {}.data() };
        let relayer = self.relayer.insecure_clone();
        self.send(&[i], &relayer, &[]).unwrap();
    }
}

fn setup() -> Env {
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(tradrbot_solana::ID, "../target/deploy/tradrbot_solana.so").unwrap();
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = T0;
    svm.set_sysvar(&clock);
    let admin = Keypair::new();
    let relayer = Keypair::new();
    let dev = Keypair::new();
    for k in [&admin, &relayer, &dev] {
        svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
    }
    let mint = CreateMint::new(&mut svm, &admin).decimals(6).send().unwrap();
    MINT.with(|m| *m.borrow_mut() = mint);
    // LiteSVM deploys with no upgrade authority: make the admin the program's upgrade authority.
    let program_data = Pubkey::find_program_address(&[tradrbot_solana::ID.as_ref()], &LOADER).0;
    let mut pd = svm.get_account(&program_data).unwrap();
    pd.data[12] = 1;
    pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
    svm.set_account(program_data, pd).unwrap();
    let mut env = Env { svm, admin, relayer, dev, mint, price: Pubkey::new_unique(), atas: Default::default(), positions: Default::default() };
    env.set_price(60_000.0, T0);

    let p = InitParams {
        executor: env.relayer.pubkey(),
        guardian: env.admin.pubkey(),
        market_keeper: env.admin.pubkey(),
        agent_registrar: env.admin.pubkey(),
        dev_fee_recipient: env.dev.pubkey(),
        distributor: env.dev.pubkey(),
        fees: Fees { win_fee_bps: 200, loss_fee_bps: 200, liq_fee_bps: 200 },
        limits: Limits {
            deadband_divisor: 50_000,
            intent_ttl: 3_600,
            escape_delay: 86_400,
            price_jump_window: 60,
            min_deposit: 10 * USD,
            min_withdraw: 10 * USD,
            activation_fee: USD,
            staker_reward_cap: 5_000_000 * USD,
        },
    };
    let admin = env.admin.insecure_clone();
    let init = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::Initialize { event_authority: event_authority(), program: tradrbot_solana::ID, 
            admin: admin.pubkey(),
            self_program: tradrbot_solana::ID,
            program_data: Pubkey::find_program_address(&[tradrbot_solana::ID.as_ref()], &LOADER).0,
            config: config_pda(),
            collateral_mint: mint,
            vault: vault_pda(),
            token_program: TOKEN_PROGRAM,
            associated_token_program: ATA_PROGRAM,
            system_program: SYSTEM_PROGRAM,
        }
        .to_account_metas(None),
        data: ix::Initialize { p }.data(),
    };
    env.send(&[init], &admin, &[]).unwrap();

    let impact = ImpactParams { base_rate: WAD / 10, rate_multiplier: 15_000 * WAD, position_multiplier: 814_598 * WAD / 1000, reference_notional: 100_000 * WAD };
    let config = MarketConfig { max_leverage: 1000, liq_buffer_bps: 5, max_conf_bps: 50, max_price_jump_bps: 0, max_notional: 100_000 * USD, impact };
    let risk = MarketRisk { min_margin: USD, min_notional: 100 * USD, long_oi_cap: 1_000_000 * USD, short_oi_cap: 1_000_000 * USD, max_notional: 0 };
    let list = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::ListMarket { event_authority: event_authority(), program: tradrbot_solana::ID,  admin: admin.pubkey(), config: config_pda(), market: market_pda(0), system_program: SYSTEM_PROGRAM }.to_account_metas(None),
        data: ix::ListMarket { id: 0, feed_id: BTC_FEED, max_age: 60, config, risk }.data(),
    };
    env.send(&[list], &admin, &[]).unwrap();
    env
}

fn trader(env: &mut Env, deposit: u64) -> Keypair {
    let k = Keypair::new();
    env.deposit(&k, deposit).unwrap();
    k
}

// ==================================================================== tests

#[test]
fn discriminator_matches_pyth() {
    let h = Sha256::digest(b"account:PriceUpdateV2");
    assert_eq!(&h[..8], &PRICE_UPDATE_V2_DISCRIMINATOR);
}

#[test]
fn deposit_charges_activation_once() {
    let mut env = setup();
    let alice = trader(&mut env, 20 * USD);
    assert_eq!(env.user(&alice.pubkey()).balance, 19 * USD);
    env.deposit(&alice, 10 * USD).unwrap();
    assert_eq!(env.user(&alice.pubkey()).balance, 29 * USD);
    assert_eq!(env.config().dev_fee_accrued, USD);
    // Under the minimum (fee + 10) on a first deposit
    let bob = Keypair::new();
    assert!(env.deposit(&bob, 10 * USD).unwrap_err().contains("BelowMinimum"));
    env.assert_solvent_books();
}

#[test]
fn session_key_trades_and_cannot_withdraw() {
    let mut env = setup();
    env.fund_pool(10_000 * USD);
    let alice = trader(&mut env, 101 * USD);
    let key = Keypair::new(); // lives in the browser; never holds SOL (the relayer pays)
    env.register_session(&alice, &key.pubkey(), T0 + 3_600).unwrap();

    let id = env.open(&alice.pubkey(), &key, true, 10 * USD, 100).unwrap();
    assert_eq!(env.user(&alice.pubkey()).balance, 90 * USD);
    assert_eq!(env.market().long_oi, 1_000 * USD);

    env.warp(5);
    env.set_price(60_600.0, env.now()); // +1%
    env.close(id, &alice.pubkey(), &key).unwrap();
    let after = env.user(&alice.pubkey()).balance;
    assert!(after > 100 * USD && after < 100 * USD + 10 * USD, "balance {after}");
    assert!(env.svm.get_account(&env.positions[&id]).map(|a| a.lamports == 0).unwrap_or(true), "position closed");
    assert_eq!(env.market().long_oi, 0);

    // The session key can't withdraw: withdrawals use the wallet's own account.
    assert!(env.withdraw(&key, &alice.pubkey(), 10 * USD).is_err());
    env.withdraw(&alice, &alice.pubkey(), 10 * USD).unwrap();
    env.assert_solvent_books();
}

#[test]
fn strangers_expired_and_revoked_keys_are_rejected() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    let alice = trader(&mut env, 50 * USD);
    let stranger = Keypair::new();
    assert!(env.open(&alice.pubkey(), &stranger, true, 10 * USD, 10).is_err());

    let key = Keypair::new();
    env.register_session(&alice, &key.pubkey(), T0 + 100).unwrap();
    env.warp(200);
    env.set_price(60_000.0, env.now());
    assert!(env.open(&alice.pubkey(), &key, true, 10 * USD, 10).unwrap_err().contains("InvalidSigner"));

    let key2 = Keypair::new();
    let exp = env.now() + 3_600;
    env.register_session(&alice, &key2.pubkey(), exp).unwrap();
    env.open(&alice.pubkey(), &key2, true, 10 * USD, 10).unwrap();
    // Revoke everything (the wallet signs, the relayer pays): the next trade from that key fails.
    let relayer = env.relayer.insecure_clone();
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::RevokeAllSessions { event_authority: event_authority(), program: tradrbot_solana::ID,  user: alice.pubkey(), user_account: user_pda(&alice.pubkey()) }.to_account_metas(None),
        data: ix::RevokeAllSessions {}.data(),
    };
    env.send(&[i], &relayer, &[&alice]).unwrap();
    env.warp(1);
    env.set_price(60_000.0, env.now());
    assert!(env.open(&alice.pubkey(), &key2, true, 10 * USD, 10).unwrap_err().contains("InvalidSigner"));
    // The wallet itself still can.
    env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap();
}

#[test]
fn only_the_relayer_submits_trades() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    let alice = trader(&mut env, 50 * USD);
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::OpenPosition { event_authority: event_authority(), program: tradrbot_solana::ID, 
            executor: alice.pubkey(),
            authority: alice.pubkey(),
            config: config_pda(),
            market: market_pda(0),
            user_account: user_pda(&alice.pubkey()),
            session: None,
            position: position_pda(&alice.pubkey(), 0),
            price_update: env.price,
            system_program: SYSTEM_PROGRAM,
        }
        .to_account_metas(None),
        data: ix::OpenPosition { p: OpenParams { user: alice.pubkey(), is_long: true, margin: 10 * USD, leverage: 10, price_limit: 0, signed_at: env.now() } }.data(),
    };
    env.svm.airdrop(&alice.pubkey(), 1_000_000_000).unwrap();
    assert!(env.send(&[i], &alice, &[]).unwrap_err().contains("NotExecutor"));
}

#[test]
fn price_checks() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    let alice = trader(&mut env, 50 * USD);
    // Stale: published 2 minutes ago, max age 60 s
    let t = env.now();
    env.set_price(60_000.0, t - 120);
    assert!(env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap_err().contains("StalePrice"));
    // Published before the intent was signed
    env.set_price(60_000.0, t - 10);
    assert!(env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap_err().contains("PriceTooOld"));
    // A copy that isn't owned by the Pyth receiver
    env.set_price(60_000.0, t);
    let mut a = env.svm.get_account(&env.price).unwrap();
    a.owner = Pubkey::new_unique();
    let fake = Pubkey::new_unique();
    env.svm.set_account(fake, a).unwrap();
    let real = env.price;
    env.price = fake;
    assert!(env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap_err().contains("InvalidPriceAccount"));
    env.price = real;
    env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap();
}

#[test]
fn liquidation_at_100x() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    let alice = trader(&mut env, 21 * USD);
    let id = env.open(&alice.pubkey(), &alice, true, 20 * USD, 100).unwrap();
    let keeper = Keypair::new();
    env.svm.airdrop(&keeper.pubkey(), 1_000_000_000).unwrap();

    env.warp(1);
    env.set_price(59_700.0, env.now()); // -0.5%: not yet
    assert!(env.liquidate(id, &alice.pubkey(), &keeper).unwrap_err().contains("NotLiquidatable"));
    env.warp(1);
    env.set_price(59_400.0, env.now()); // -1%: past the trigger
    // A voluntary close past the trigger is refused: it goes to liquidation.
    assert!(env.close(id, &alice.pubkey(), &alice).unwrap_err().contains("PositionLiquidatable"));
    let relayer_before = env.svm.get_balance(&env.relayer.pubkey()).unwrap();
    env.liquidate(id, &alice.pubkey(), &keeper).unwrap();
    assert!(env.svm.get_balance(&env.relayer.pubkey()).unwrap() > relayer_before, "rent back to the relayer");
    let c = env.config();
    assert_eq!(env.user(&alice.pubkey()).balance, 0);
    assert_eq!(c.total_margin, 0);
    // 2% fee on 20: 0.4 split in half; the LP gets 19.6
    assert_eq!(c.lp_cash, 1_000 * USD + 19_600_000);
    assert_eq!(c.staker_fee_accrued, 200_000);
    env.assert_solvent_books();
}

#[test]
fn unpaid_win_waits_in_line_and_gets_paid() {
    let mut env = setup(); // empty pool
    let winner = trader(&mut env, 101 * USD);
    let loser = trader(&mut env, 101 * USD);
    let w = env.open(&winner.pubkey(), &winner, true, 100 * USD, 10).unwrap();
    let l = env.open(&loser.pubkey(), &loser, false, 100 * USD, 10).unwrap();

    env.warp(5);
    env.set_price(60_600.0, env.now()); // +1%
    env.close(w, &winner.pubkey(), &winner).unwrap();
    let c = env.config();
    assert_eq!(c.queue_tail, 2, "winner + the team's half of the fee");
    let queued = env.user(&winner.pubkey()).queued;
    assert!(queued > 0);
    assert_eq!(env.user(&winner.pubkey()).balance, 100 * USD, "margin back right away, win queued");

    // The loser's loss goes to the side bucket for the line.
    env.close(l, &loser.pubkey(), &loser).unwrap();
    assert!(env.config().side_bucket > 0);

    // The fee recipient needs a trading account to be paid its queued half.
    let dev = env.dev.pubkey();
    let relayer = env.relayer.insecure_clone();
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::CreateUserAccount { payer: relayer.pubkey(), user_account: user_pda(&dev), system_program: SYSTEM_PROGRAM }.to_account_metas(None),
        data: ix::CreateUserAccount { owner: dev }.data(),
    };
    env.send(&[i], &relayer, &[]).unwrap();

    env.harvest(&[(w, 0, winner.pubkey()), (w, 1, dev)]);
    let c = env.config();
    assert_eq!(c.queue_head, 2);
    assert_eq!(c.total_queued, 0);
    assert_eq!(env.user(&winner.pubkey()).queued, 0);
    assert_eq!(env.user(&winner.pubkey()).balance, 100 * USD + queued);
    env.assert_solvent_books();
}

// ---------------------------------------------------------------- more coverage

fn admin_ix(env: &mut Env, data: Vec<u8>) {
    let admin = env.admin.insecure_clone();
    let i = Instruction { program_id: tradrbot_solana::ID, accounts: acc::AdminOnly { event_authority: event_authority(), program: tradrbot_solana::ID,  admin: admin.pubkey(), config: config_pda() }.to_account_metas(None), data };
    env.send(&[i], &admin, &[]).unwrap();
}

fn rewards_ix(env: &mut Env, signer: &Keypair, data: Vec<u8>, users: &[Pubkey]) -> Result<(), String> {
    let mut metas = acc::RewardsOp { event_authority: event_authority(), program: tradrbot_solana::ID,  signer: signer.pubkey(), config: config_pda() }.to_account_metas(None);
    for u in users {
        metas.push(meta(user_pda(u)));
    }
    let i = Instruction { program_id: tradrbot_solana::ID, accounts: metas, data };
    let relayer = env.relayer.insecure_clone();
    env.send(&[i], &relayer, &[signer])
}

#[test]
fn agent_keys_pay_the_agent_fee_and_hold_fee_accrues() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    admin_ix(&mut env, ix::SetAgentFee { bps: 500 }.data());
    admin_ix(&mut env, ix::SetHoldFee { bps_per_day: 100 }.data()); // 1% of margin per day
    let alice = trader(&mut env, 101 * USD);
    let agent = Keypair::new();
    env.register_session(&alice, &agent.pubkey(), T0 + 6 * 86_400).unwrap();
    // Only the registrar (admin here) marks it as an agent key.
    let admin = env.admin.insecure_clone();
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::SetAgentKey { event_authority: event_authority(), program: tradrbot_solana::ID,  signer: admin.pubkey(), config: config_pda(), session: session_pda(&alice.pubkey(), &agent.pubkey()) }.to_account_metas(None),
        data: ix::SetAgentKey { is_agent: true }.data(),
    };
    env.send(&[i], &admin, &[]).unwrap();

    let id = env.open(&alice.pubkey(), &agent, false, 100 * USD, 10).unwrap();
    env.warp(86_400); // one day
    env.set_price(60_600.0, env.now()); // +1% against the short: loss 10
    let before = env.config();
    env.close(id, &alice.pubkey(), &agent).unwrap();
    let after = env.config();
    // hold fee 1 (1% of 100) + 5% agent fee on the 10 loss = 0.5
    assert_eq!(env.user(&alice.pubkey()).balance, 100 * USD - 1 * USD - 10 * USD);
    let fees = (after.staker_fee_accrued + after.dev_fee_accrued) - (before.staker_fee_accrued + before.dev_fee_accrued);
    assert_eq!(fees, USD + 500_000);
    env.assert_solvent_books();
}

#[test]
fn escape_hatch_opens_only_when_the_relayer_is_silent() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    let alice = trader(&mut env, 21 * USD);
    env.svm.airdrop(&alice.pubkey(), 1_000_000_000).unwrap();
    let id = env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap();
    let escape = |env: &mut Env| {
        let mut metas = acc::EscapeClose { event_authority: event_authority(), program: tradrbot_solana::ID, 
            owner: alice.pubkey(),
            config: config_pda(),
            market: market_pda(0),
            user_account: user_pda(&alice.pubkey()),
            position: env.positions[&id],
            rent_payer: env.relayer.pubkey(),
            price_update: env.price,
            system_program: SYSTEM_PROGRAM,
        }
        .to_account_metas(None);
        metas.push(meta(queue_pda(id, 0)));
        metas.push(meta(queue_pda(id, 1)));
        let i = Instruction { program_id: tradrbot_solana::ID, accounts: metas, data: ix::EscapeClose {}.data() };
        env.send(&[i], &alice, &[])
    };
    assert!(escape(&mut env).unwrap_err().contains("EscapeNotActive"));
    env.warp(86_401);
    env.set_price(60_000.0, env.now());
    escape(&mut env).unwrap();
    assert_eq!(env.user(&alice.pubkey()).balance, 20 * USD);
    env.assert_solvent_books();
}

#[test]
fn points_rewards_round() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    admin_ix(&mut env, ix::SetRewardsParams { share_bps: 5_000, round_length: 7 * 86_400 }.data());
    let alice = trader(&mut env, 101 * USD);
    let bob = trader(&mut env, 101 * USD);
    // A 100x liquidation creates fees: 2% of 100 = 2, stakers' half = 1.
    let id = env.open(&alice.pubkey(), &alice, true, 100 * USD, 100).unwrap();
    env.warp(1);
    env.set_price(59_400.0, env.now());
    let keeper = env.relayer.insecure_clone();
    env.liquidate(id, &alice.pubkey(), &keeper).unwrap();

    let dev = env.dev.insecure_clone();
    rewards_ix(&mut env, &dev, ix::PushRewards {}.data(), &[]).unwrap();
    let c = env.config();
    assert_eq!(c.rewards_pool, 500_000); // half of the stakers' 1 to points
    assert!(rewards_ix(&mut env, &dev, ix::OpenRound {}.data(), &[]).unwrap_err().contains("RoundState"), "window not over");
    env.warp(7 * 86_400);
    rewards_ix(&mut env, &dev, ix::OpenRound {}.data(), &[]).unwrap();
    // A stranger can't pay; the distributor pays each wallet once, within budget.
    let stranger = Keypair::new();
    assert!(rewards_ix(&mut env, &stranger, ix::PayRewards { amounts: vec![1] }.data(), &[bob.pubkey()]).is_err());
    assert!(rewards_ix(&mut env, &dev, ix::PayRewards { amounts: vec![600_000] }.data(), &[bob.pubkey()]).unwrap_err().contains("OverBudget"));
    rewards_ix(&mut env, &dev, ix::PayRewards { amounts: vec![300_000] }.data(), &[bob.pubkey()]).unwrap();
    assert!(rewards_ix(&mut env, &dev, ix::PayRewards { amounts: vec![1] }.data(), &[bob.pubkey()]).unwrap_err().contains("AlreadyPaid"));
    assert_eq!(env.user(&bob.pubkey()).balance, 100 * USD + 300_000);
    rewards_ix(&mut env, &dev, ix::CloseRound {}.data(), &[]).unwrap();
    let c = env.config();
    assert_eq!((c.round, c.rewards_pool, c.round_open), (2, 200_000, false));
    env.assert_solvent_books();
}

// ---------------------------------------------------------------- attacks found in review

#[test]
fn liquidation_cannot_use_a_print_from_before_the_open() {
    let mut env = setup();
    env.fund_pool(1_000 * USD);
    let alice = trader(&mut env, 21 * USD);
    let t = env.now();
    // A genuine but older print (still within max_age) far below the entry.
    env.set_price(59_000.0, t - 5);
    let old = env.svm.get_account(&env.price).unwrap();
    env.set_price(60_000.0, t);
    let id = env.open(&alice.pubkey(), &alice, true, 20 * USD, 100).unwrap();
    env.svm.set_account(env.price, old).unwrap();
    let keeper = env.relayer.insecure_clone();
    assert!(env.liquidate(id, &alice.pubkey(), &keeper).unwrap_err().contains("PriceTooOld"));
}

#[test]
fn lamports_sent_to_the_next_queue_slot_do_not_block_closes() {
    let mut env = setup(); // empty pool: the win must be queued
    let winner = trader(&mut env, 101 * USD);
    let w = env.open(&winner.pubkey(), &winner, true, 100 * USD, 10).unwrap();
    env.svm.airdrop(&queue_pda(w, 0), 1_000_000).unwrap(); // griefer pre-funds slot 0 (rent-exempt minimum for an empty account)
    env.warp(5);
    env.set_price(60_600.0, env.now());
    env.close(w, &winner.pubkey(), &winner).unwrap();
    assert_eq!(env.config().queue_tail, 2);
    assert!(env.user(&winner.pubkey()).queued > 0);
}

#[test]
fn sessions_need_a_deposit_first() {
    let mut env = setup();
    let fresh = Keypair::new();
    let key = Keypair::new();
    assert!(env.register_session(&fresh, &key.pubkey(), T0 + 3_600).is_err());
    env.deposit(&fresh, 11 * USD).unwrap();
    env.register_session(&fresh, &key.pubkey(), T0 + 3_600).unwrap();
}

// ---------------------------------------------------------------- audit fixes

#[test]
fn prices_only_move_forward() {
    let mut env = setup();
    env.fund_pool(10_000 * USD);
    let alice = trader(&mut env, 101 * USD);
    let t = env.now();
    // A favourable genuine print from a few seconds ago, kept aside by the trader.
    env.set_price(60_300.0, t - 3);
    let wick = env.svm.get_account(&env.price).unwrap();
    env.set_price(60_000.0, t);
    let id = env.open(&alice.pubkey(), &alice, true, 100 * USD, 100).unwrap();
    env.warp(10);
    env.set_price(60_000.0, env.now());
    // The market already settled at a newer print: the older wick is refused even with an early signed_at.
    env.svm.set_account(env.price, wick).unwrap();
    assert!(env.close(id, &alice.pubkey(), &alice).unwrap_err().contains("PriceTooOld"));
}

#[test]
fn renewing_a_session_keeps_its_payer_and_agent_flag() {
    let mut env = setup();
    let alice = trader(&mut env, 50 * USD);
    let key = Keypair::new();
    env.register_session(&alice, &key.pubkey(), T0 + 3_600).unwrap();
    let admin = env.admin.insecure_clone();
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::SetAgentKey { event_authority: event_authority(), program: tradrbot_solana::ID,  signer: admin.pubkey(), config: config_pda(), session: session_pda(&alice.pubkey(), &key.pubkey()) }.to_account_metas(None),
        data: ix::SetAgentKey { is_agent: true }.data(),
    };
    env.send(&[i], &admin, &[]).unwrap();
    // Renew with the user as payer.
    env.svm.airdrop(&alice.pubkey(), 1_000_000_000).unwrap();
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::RegisterSession { event_authority: event_authority(), program: tradrbot_solana::ID,  payer: alice.pubkey(), user: alice.pubkey(), user_account: user_pda(&alice.pubkey()), session: session_pda(&alice.pubkey(), &key.pubkey()), system_program: SYSTEM_PROGRAM }.to_account_metas(None),
        data: ix::RegisterSession { key: key.pubkey(), expiry: T0 + 7_200 }.data(),
    };
    env.send(&[i], &alice, &[]).unwrap();
    let a = env.svm.get_account(&session_pda(&alice.pubkey(), &key.pubkey())).unwrap();
    let s = Session::try_deserialize(&mut a.data.as_slice()).unwrap();
    assert_eq!((s.rent_payer, s.is_agent, s.expiry), (env.relayer.pubkey(), true, T0 + 7_200));
}

#[test]
fn only_the_upgrade_authority_initializes() {
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(tradrbot_solana::ID, "../target/deploy/tradrbot_solana.so").unwrap();
    let attacker = Keypair::new();
    svm.airdrop(&attacker.pubkey(), 10_000_000_000).unwrap();
    let mint = CreateMint::new(&mut svm, &attacker).decimals(6).send().unwrap();
    let vault = Pubkey::find_program_address(&[config_pda().as_ref(), TOKEN_PROGRAM.as_ref(), mint.as_ref()], &ATA_PROGRAM).0;
    let p = InitParams {
        executor: attacker.pubkey(), guardian: attacker.pubkey(), market_keeper: attacker.pubkey(), agent_registrar: attacker.pubkey(),
        dev_fee_recipient: attacker.pubkey(), distributor: attacker.pubkey(), fees: Fees::default(),
        limits: Limits { deadband_divisor: 50_000, intent_ttl: 3_600, escape_delay: 86_400, price_jump_window: 60, min_deposit: 1, min_withdraw: 1, activation_fee: 0, staker_reward_cap: 1 },
    };
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::Initialize { event_authority: event_authority(), program: tradrbot_solana::ID, 
            admin: attacker.pubkey(), self_program: tradrbot_solana::ID,
            program_data: Pubkey::find_program_address(&[tradrbot_solana::ID.as_ref()], &LOADER).0,
            config: config_pda(), collateral_mint: mint, vault, token_program: TOKEN_PROGRAM, associated_token_program: ATA_PROGRAM, system_program: SYSTEM_PROGRAM,
        }
        .to_account_metas(None),
        data: ix::Initialize { p }.data(),
    };
    let tx = Transaction::new(&[&attacker], Message::new(&[i], Some(&attacker.pubkey())), svm.latest_blockhash());
    assert!(format!("{:?}", svm.send_transaction(tx).unwrap_err().meta.logs).contains("NotAdmin"));
}

#[test]
fn concurrent_opens_by_different_traders_do_not_collide() {
    let mut env = setup();
    env.fund_pool(10_000 * USD);
    let alice = trader(&mut env, 50 * USD);
    let bob = trader(&mut env, 50 * USD);
    // Both built against the same global counter; with per-user seeds both land.
    let a = env.open(&alice.pubkey(), &alice, true, 10 * USD, 10).unwrap();
    let b = env.open(&bob.pubkey(), &bob, false, 10 * USD, 10).unwrap();
    assert_ne!(env.positions[&a], env.positions[&b]);
    assert_eq!(env.config().next_position_id, 2);
}

#[test]
fn anyone_closes_dead_sessions_and_the_rent_goes_back_to_its_payer() {
    let mut env = setup();
    let alice = trader(&mut env, 50 * USD);
    let key = Keypair::new();
    env.register_session(&alice, &key.pubkey(), T0 + 100).unwrap();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let close = |env: &mut Env| {
        let i = Instruction {
            program_id: tradrbot_solana::ID,
            accounts: acc::CloseStaleSession { event_authority: event_authority(), program: tradrbot_solana::ID, session: session_pda(&alice.pubkey(), &key.pubkey()), user_account: user_pda(&alice.pubkey()), rent_payer: env.relayer.pubkey() }.to_account_metas(None),
            data: ix::CloseStaleSession {}.data(),
        };
        env.send(&[i], &stranger, &[])
    };
    assert!(close(&mut env).unwrap_err().contains("SessionLive"));
    env.warp(200);
    let before = env.svm.get_balance(&env.relayer.pubkey()).unwrap();
    close(&mut env).unwrap();
    assert!(env.svm.get_balance(&env.relayer.pubkey()).unwrap() > before);
}

#[test]
fn events_are_inner_instructions_to_the_program() {
    let mut env = setup();
    let alice = Keypair::new();
    let user_token = env.ata(&alice.pubkey());
    env.mint_to(&user_token, 20 * USD);
    let i = Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::Deposit { event_authority: event_authority(), program: tradrbot_solana::ID, payer: env.relayer.pubkey(), user: alice.pubkey(), config: config_pda(), user_account: user_pda(&alice.pubkey()), user_token, vault: vault_pda(), collateral_mint: env.mint, token_program: TOKEN_PROGRAM, system_program: SYSTEM_PROGRAM }.to_account_metas(None),
        data: ix::Deposit { amount: 20 * USD }.data(),
    };
    let relayer = env.relayer.insecure_clone();
    let tx = Transaction::new(&[&relayer, &alice], Message::new(&[i], Some(&relayer.pubkey())), env.svm.latest_blockhash());
    let meta = env.svm.send_transaction(tx).unwrap();
    let tag = anchor_lang::event::EVENT_IX_TAG_LE;
    let found = meta.inner_instructions.iter().flatten().any(|inner| inner.instruction.data.starts_with(tag));
    assert!(found, "Deposited must be emitted as a self-CPI");
}

// ==================================================================== fair oracle (signed prices)

use tradrbot_solana::oracle::{signed_price_message, PriceMessage};
use tradrbot_solana::Role;

const ED25519_PROGRAM: Pubkey = Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");
const INSTRUCTIONS_SYSVAR: Pubkey = Pubkey::from_str_const("Sysvar1nstructions1111111111111111111111111");

fn signed_price_pda() -> Pubkey {
    pda(&[SEED_PRICE, &BTC_FEED])
}

fn price_msg(usd: f64, publish_time: i64) -> PriceMessage {
    let price = (usd * 1e8) as i64;
    PriceMessage { feed_id: BTC_FEED, price, conf: (price / 10_000) as u64, expo: -8, publish_time }
}

/// The Ed25519 precompile instruction, key + signature + message all in its own data.
fn ed25519_ix(signer: &Keypair, message: &[u8]) -> Instruction {
    let sig = signer.sign_message(message);
    let (key_off, sig_off, msg_off) = (16u16, 48u16, 112u16);
    let mut d = vec![1u8, 0];
    for v in [sig_off, u16::MAX, key_off, u16::MAX, msg_off, message.len() as u16, u16::MAX] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(signer.pubkey().as_ref());
    d.extend_from_slice(sig.as_ref());
    d.extend_from_slice(message);
    Instruction { program_id: ED25519_PROGRAM, accounts: vec![], data: d }
}

fn post_price_ix(env: &Env, m: PriceMessage) -> Instruction {
    Instruction {
        program_id: tradrbot_solana::ID,
        accounts: acc::PostPrice { payer: env.relayer.pubkey(), config: config_pda(), signed_price: signed_price_pda(), instructions: INSTRUCTIONS_SYSVAR, system_program: SYSTEM_PROGRAM }
            .to_account_metas(None),
        data: ix::PostPrice { p: m }.data(),
    }
}

fn post(env: &mut Env, signer: &Keypair, m: PriceMessage) -> Result<(), String> {
    let ixs = [ed25519_ix(signer, &signed_price_message(&m)), post_price_ix(env, m)];
    let relayer = env.relayer.insecure_clone();
    env.send(&ixs, &relayer, &[])
}

fn set_oracle_signer(env: &mut Env, key: Pubkey) {
    admin_ix(env, ix::SetRole { role: Role::OracleSigner, account: key }.data());
}

fn signed_price(env: &Env) -> SignedPrice {
    SignedPrice::try_deserialize(&mut env.svm.get_account(&signed_price_pda()).unwrap().data.as_slice()).unwrap()
}

#[test]
fn signed_prices_trade_and_liquidate() {
    let mut env = setup();
    let oracle = Keypair::new();
    set_oracle_signer(&mut env, oracle.pubkey());
    env.fund_pool(10_000 * USD);
    let alice = trader(&mut env, 101 * USD);
    let pm = price_msg(60_000.0, env.now());
    post(&mut env, &oracle, pm).unwrap();
    env.price = signed_price_pda(); // trades now read the fair oracle's account
    let id = env.open(&alice.pubkey(), &alice, true, 100 * USD, 100).unwrap();
    assert_eq!(env.market().last_price, 60_000 * WAD);
    env.warp(5);
    let pm = price_msg(59_400.0, env.now());
    post(&mut env, &oracle, pm).unwrap(); // -1% at 100x: past the trigger
    let keeper = Keypair::new();
    env.svm.airdrop(&keeper.pubkey(), 1_000_000_000).unwrap();
    env.liquidate(id, &alice.pubkey(), &keeper).unwrap();
    env.assert_solvent_books();
}

#[test]
fn post_price_needs_the_signers_exact_signature() {
    let mut env = setup();
    let oracle = Keypair::new();
    let m = price_msg(60_000.0, env.now());
    // No signer set yet.
    assert!(post(&mut env, &oracle, m).unwrap_err().contains("OracleSignerNotSet"));
    set_oracle_signer(&mut env, oracle.pubkey());
    // Someone else's key.
    assert!(post(&mut env, &Keypair::new(), m).unwrap_err().contains("BadPriceSignature"));
    // A genuine signature over a different price.
    let tampered = PriceMessage { price: m.price * 2, ..m };
    let ixs = [ed25519_ix(&oracle, &signed_price_message(&m)), post_price_ix(&env, tampered)];
    let relayer = env.relayer.insecure_clone();
    assert!(env.send(&ixs, &relayer, &[]).unwrap_err().contains("BadPriceSignature"));
    // No precompile instruction at all.
    let bare = post_price_ix(&env, m);
    assert!(env.send(&[bare], &relayer, &[]).unwrap_err().contains("BadPriceSignature"));
    // Dated in the future.
    let future = price_msg(60_000.0, env.now() + 60);
    assert!(post(&mut env, &oracle, future).unwrap_err().contains("PriceFromFuture"));
    post(&mut env, &oracle, m).unwrap();
    assert_eq!(signed_price(&env).price, m.price);
}

#[test]
fn signed_prices_only_move_forward() {
    let mut env = setup();
    let oracle = Keypair::new();
    set_oracle_signer(&mut env, oracle.pubkey());
    let t = env.now();
    post(&mut env, &oracle, price_msg(60_000.0, t)).unwrap();
    // An older genuine print is a no-op, not an error (racing posters don't fail each other).
    post(&mut env, &oracle, price_msg(61_000.0, t - 2)).unwrap();
    assert_eq!((signed_price(&env).price, signed_price(&env).publish_time), (6_000_000_000_000, t));
}

#[test]
fn rotating_the_signer_retires_its_prints() {
    let mut env = setup();
    let old = Keypair::new();
    set_oracle_signer(&mut env, old.pubkey());
    env.fund_pool(10_000 * USD);
    let alice = trader(&mut env, 201 * USD);
    let pm = price_msg(60_000.0, env.now());
    post(&mut env, &old, pm).unwrap();
    env.price = signed_price_pda();
    let new = Keypair::new();
    set_oracle_signer(&mut env, new.pubkey());
    assert!(env.open(&alice.pubkey(), &alice, true, 100 * USD, 100).unwrap_err().contains("InvalidPriceAccount"));
    // The old key can't post any more; the new one can, even at the same time.
    let pm = price_msg(60_000.0, env.now());
    assert!(post(&mut env, &old, pm).unwrap_err().contains("BadPriceSignature"));
    let pm = price_msg(60_000.0, env.now());    post(&mut env, &new, pm).unwrap();
    env.open(&alice.pubkey(), &alice, true, 100 * USD, 100).unwrap();
    // Cleared: signed prices are off, Pyth still works.
    set_oracle_signer(&mut env, Pubkey::default());
    assert!(env.open(&alice.pubkey(), &alice, true, 100 * USD, 100).unwrap_err().contains("OracleSignerNotSet"));
}

#[test]
fn message_matches_the_backend() {
    // Same vector as backend/test/fair-oracle.test.ts: the bytes the fair oracle signs are the bytes the program checks.
    let mut feed = [0u8; 32];
    let hex = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
    for i in 0..32 {
        feed[i] = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    let m = PriceMessage { feed_id: feed, price: 6_000_000_000_000, conf: 600_000_000, expo: -8, publish_time: 1_800_000_000 };
    let got: String = signed_price_message(&m).iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(got, "5452414452424f545f50524943455f5631e9c0b82d447114cf56281e75ae8f59ce3d06c08af0e3740c06b9ac1c4393f56ae62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b430060defb740500000046c32300000000f8ffffff00d2496b00000000");
}
