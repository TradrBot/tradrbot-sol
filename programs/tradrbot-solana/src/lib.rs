//! TradrBot on Solana: synthetic perps against a protocol-owned LP that bootstraps from zero. A port of the EVM
//! `Exchange` + `SessionKeyManager` (Robinhood Chain), same accounting and the same payout queue.
//!
//! Differences that come from Solana itself:
//! - No EIP-712 intents or nonces: the trader (or their session key) signs the transaction; the relayer is the fee
//!   payer and must also sign (only the executor submits trades, like `onlyExecutor`). The blockhash expires the
//!   transaction, and `signed_at` + `intent_ttl` bounds it like before.
//! - Session keys live in this program: a `Session` PDA per (user, key), killed all at once by bumping the user's
//!   `session_epoch`. A session key can open and close only; withdrawals need the wallet.
//! - Prices: Pyth `PriceUpdateV2` accounts (push feeds or relayer-posted updates) or `SignedPrice` accounts from
//!   the fair oracle (`post_price`, ed25519), checked for feed id, age, confidence and `publish_time >= signed_at`.
//! - No TRADR mint on losses (token-side, out of scope). The points-rewards rounds live in this program.
pub mod accounting;
pub mod constants;
pub mod error;
pub mod events;
pub mod math;
pub mod oracle;
pub mod state;

use accounting::*;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};
use constants::*;
use error::ErrorCode;
use events::*;
use state::*;

declare_id!("GjUSGTPd7JG7pQ7iDWZuzkXNWTsSoLQ8NUpLeoB5iNGh");

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct InitParams {
    pub executor: Pubkey,
    pub guardian: Pubkey,
    pub market_keeper: Pubkey,
    pub agent_registrar: Pubkey,
    pub dev_fee_recipient: Pubkey,
    pub distributor: Pubkey,
    pub fees: Fees,
    pub limits: Limits,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Executor,
    Guardian,
    MarketKeeper,
    AgentRegistrar,
    DevFeeRecipient,
    Distributor,
    OracleSigner, // the fair oracle's ed25519 key; Pubkey::default() turns signed prices off
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct OpenParams {
    pub user: Pubkey,
    pub is_long: bool,
    pub margin: u64,
    pub leverage: u16,
    pub price_limit: u128, // WAD; long: max entry, short: min entry, 0 = none
    pub signed_at: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct CloseParams {
    pub price_limit: u128, // WAD; long: min exit, short: max exit, 0 = none
    pub signed_at: i64,
}

#[program]
pub mod tradrbot_solana {
    use super::*;

    // ============================================================ admin

    pub fn initialize(ctx: Context<Initialize>, p: InitParams) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        require!(ctx.accounts.collateral_mint.decimals == COLLATERAL_DECIMALS, ErrorCode::InvalidConfig);
        validate_fees(&p.fees)?;
        validate_limits(&p.limits)?;
        let cfg = &mut ctx.accounts.config;
        cfg.admin = ctx.accounts.admin.key();
        cfg.pending_admin = Pubkey::default();
        cfg.executor = p.executor;
        cfg.guardian = p.guardian;
        cfg.market_keeper = p.market_keeper;
        cfg.agent_registrar = p.agent_registrar;
        cfg.dev_fee_recipient = p.dev_fee_recipient;
        cfg.distributor = p.distributor;
        cfg.round = 1;
        cfg.round_start = Clock::get()?.unix_timestamp;
        cfg.round_length = 7 * 86_400;
        cfg.collateral_mint = ctx.accounts.collateral_mint.key();
        cfg.vault = ctx.accounts.vault.key();
        cfg.fees = p.fees;
        cfg.limits = p.limits;
        cfg.last_executor_activity = Clock::get()?.unix_timestamp;
        cfg.bump = ctx.bumps.config;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    /// Two-step admin handover (to a Squads multisig).
    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        ctx.accounts.config.pending_admin = new_admin;
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        cfg.admin = cfg.pending_admin;
        cfg.pending_admin = Pubkey::default();
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    pub fn set_role(ctx: Context<AdminOnly>, role: Role, account: Pubkey) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        // Only the oracle signer can be cleared (back to Pyth only); every other role must always be someone.
        require!(role == Role::OracleSigner || account != Pubkey::default(), ErrorCode::InvalidConfig);
        let cfg = &mut ctx.accounts.config;
        match role {
            Role::OracleSigner => cfg.oracle_signer = account,
            Role::Executor => cfg.executor = account,
            Role::Guardian => cfg.guardian = account,
            Role::MarketKeeper => cfg.market_keeper = account,
            Role::AgentRegistrar => cfg.agent_registrar = account,
            Role::DevFeeRecipient => cfg.dev_fee_recipient = account,
            Role::Distributor => cfg.distributor = account,
        }
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    pub fn set_fees(ctx: Context<AdminOnly>, fees: Fees) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        validate_fees(&fees)?;
        ctx.accounts.config.fees = fees;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    pub fn set_limits(ctx: Context<AdminOnly>, limits: Limits) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        validate_limits(&limits)?;
        ctx.accounts.config.limits = limits;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    /// Fee for positions opened by agent keys (wins, losses and liquidations alike). 0 = regular fees.
    pub fn set_agent_fee(ctx: Context<AdminOnly>, bps: u16) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        require!(bps <= MAX_FEE_BPS, ErrorCode::InvalidConfig);
        ctx.accounts.config.agent_fee_bps = bps;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    /// A share of the margin per day a position stays open, charged on close.
    pub fn set_hold_fee(ctx: Context<AdminOnly>, bps_per_day: u16) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        require!(bps_per_day <= MAX_HOLD_FEE_BPS_PER_DAY, ErrorCode::InvalidConfig);
        ctx.accounts.config.hold_fee_bps_per_day = bps_per_day;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    /// Guardian or admin pauses opens; only the admin unpauses.
    pub fn set_trading_paused(ctx: Context<GuardianOrAdmin>, paused: bool) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        if paused {
            require!(who == cfg.guardian || who == cfg.admin, ErrorCode::NotGuardian);
        } else {
            require_keys_eq!(who, cfg.admin, ErrorCode::NotAdmin);
        }
        cfg.trading_paused = paused;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    pub fn list_market(ctx: Context<ListMarket>, id: u32, feed_id: [u8; 32], max_age: u32, config: MarketConfig, risk: MarketRisk) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        require!(feed_id != [0u8; 32] && max_age > 0 && max_age <= 3600, ErrorCode::InvalidConfig);
        validate_market_config(&config)?;
        let m = &mut ctx.accounts.market;
        m.id = id;
        m.feed_id = feed_id;
        m.max_age = max_age;
        m.config = config;
        m.risk = risk;
        m.bump = ctx.bumps.market;
        ev.emit(MarketListed { market: id })?;
        Ok(())
    }

    pub fn set_market_config(ctx: Context<AdminMarket>, config: MarketConfig, max_age: u32) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        validate_market_config(&config)?;
        require!(max_age > 0 && max_age <= 3600, ErrorCode::InvalidConfig);
        let m = &mut ctx.accounts.market;
        m.config = config;
        m.max_age = max_age;
        ev.emit(MarketUpdated { market: m.id })?;
        Ok(())
    }

    /// Market keeper (or admin) scales OI caps and sizes with the pool.
    pub fn set_market_risk(ctx: Context<KeeperMarket>, risk: MarketRisk) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        require!(who == cfg.market_keeper || who == cfg.admin, ErrorCode::NotMarketKeeper);
        ctx.accounts.market.risk = risk;
        ev.emit(MarketUpdated { market: ctx.accounts.market.id })?;
        Ok(())
    }

    /// Posts a price signed by the fair oracle. Anyone can send it (the relayer does, right before a trade or a
    /// liquidation): the previous instruction must be the Ed25519 precompile checking `config.oracle_signer`'s
    /// signature over `oracle::signed_price_message`. Never moves a feed backwards; an older print is a no-op so two
    /// posters racing don't fail each other's transactions.
    pub fn post_price(ctx: Context<PostPrice>, p: oracle::PriceMessage) -> Result<()> {
        let signer = ctx.accounts.config.oracle_signer;
        require_keys_neq!(signer, Pubkey::default(), ErrorCode::OracleSignerNotSet);
        oracle::verify_ed25519(&ctx.accounts.instructions, &signer, &oracle::signed_price_message(&p))?;
        require!(p.price > 0 && (-18..=0).contains(&p.expo), ErrorCode::InvalidPriceAccount);
        let now = Clock::get()?.unix_timestamp;
        require!(p.publish_time <= now.saturating_add(MAX_PRICE_FUTURE_SKEW), ErrorCode::PriceFromFuture);
        let a = &mut ctx.accounts.signed_price;
        if a.signer == signer && a.publish_time >= p.publish_time {
            return Ok(());
        }
        a.feed_id = p.feed_id;
        a.signer = signer;
        a.price = p.price;
        a.conf = p.conf;
        a.expo = p.expo;
        a.publish_time = p.publish_time;
        a.bump = ctx.bumps.signed_price;
        Ok(())
    }

    /// Permanently retires a market: no new opens; closes and liquidations use the frozen price.
    pub fn retire_market(ctx: Context<RetireMarket>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        require!(who == cfg.guardian || who == cfg.admin, ErrorCode::NotGuardian);
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(!m.retired, ErrorCode::MarketIsRetired);
        let oracle_signer = ctx.accounts.config.oracle_signer;
        let p = oracle::fresh_price(m, &ctx.accounts.price_update, &oracle_signer, now)?;
        require!(oracle::is_confident(&p, m.config.max_conf_bps), ErrorCode::PriceUncertain);
        m.retired = true;
        m.frozen_price = p.price;
        ev.emit(MarketRetired { market: m.id, frozen_price: p.price })?;
        Ok(())
    }

    /// Marks (or unmarks) a session key as an AI agent's key. Registrar or admin.
    pub fn set_agent_key(ctx: Context<SetAgentKey>, is_agent: bool) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        require!(who == cfg.agent_registrar || who == cfg.admin, ErrorCode::NotAgentRegistrar);
        let s = &mut ctx.accounts.session;
        s.is_agent = is_agent;
        ev.emit(AgentKeySet { user: s.user, key: s.key, is_agent })?;
        Ok(())
    }

    // ============================================================ users

    /// Creates an empty trading account (e.g. for the fee recipient, so queued fees can be paid to it).
    pub fn create_user_account(ctx: Context<CreateUserAccount>, owner: Pubkey) -> Result<()> {
        let u = &mut ctx.accounts.user_account;
        u.owner = owner;
        u.bump = ctx.bumps.user_account;
        Ok(())
    }

    /// Deposit from the user's token account. The first deposit pays the one-time activation fee.
    /// The relayer can be the fee payer (`payer`), so the user needs no SOL.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let received = pull_into_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.user_token,
            &mut ctx.accounts.vault,
            &ctx.accounts.collateral_mint,
            &ctx.accounts.user,
            amount,
        )?;
        let cfg = &mut ctx.accounts.config;
        let u = &mut ctx.accounts.user_account;
        if u.owner == Pubkey::default() {
            u.owner = ctx.accounts.user.key();
            u.bump = ctx.bumps.user_account;
        }
        let mut fee = 0;
        if !u.activated {
            u.activated = true;
            fee = cfg.limits.activation_fee;
            cfg.dev_fee_accrued = add(cfg.dev_fee_accrued, fee)?;
        }
        require!(received >= add(fee, cfg.limits.min_deposit)?, ErrorCode::BelowMinimum);
        credit(cfg, u, received - fee)?;
        ev.emit(Deposited { user: u.owner, amount: received, activation_fee: fee })?;
        Ok(())
    }

    /// Withdraw to any token account of the collateral. Needs the wallet's signature (never a session key).
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        let u = &mut ctx.accounts.user_account;
        require!(amount > 0 && amount <= u.balance, ErrorCode::InsufficientBalance);
        require!(amount >= cfg.limits.min_withdraw || amount == u.balance, ErrorCode::BelowMinimum);
        u.balance -= amount;
        cfg.total_balances = sub(cfg.total_balances, amount)?;
        let bump = cfg.bump;
        vault_transfer(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.collateral_mint,
            &ctx.accounts.to.to_account_info(),
            &ctx.accounts.config.to_account_info(),
            bump,
            amount,
        )?;
        ev.emit(Withdrawn { user: ctx.accounts.user.key(), to: ctx.accounts.to.key(), amount })?;
        Ok(())
    }

    /// Registers (or renews) a session key that can open and close for the wallet until `expiry`.
    pub fn register_session(ctx: Context<RegisterSession>, key: Pubkey, expiry: i64) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let now = Clock::get()?.unix_timestamp;
        require!(expiry > now && expiry <= now + SESSION_MAX_DURATION, ErrorCode::InvalidExpiry);
        require_keys_neq!(key, Pubkey::default(), ErrorCode::InvalidSigner);
        let u = &ctx.accounts.user_account;
        let s = &mut ctx.accounts.session;
        if s.user == Pubkey::default() {
            // First registration. A renewal only moves expiry and epoch: it must not hand the rent to a new payer
            // nor clear the registrar's agent flag (that would dodge the agent fee).
            s.user = ctx.accounts.user.key();
            s.key = key;
            s.rent_payer = ctx.accounts.payer.key();
            s.bump = ctx.bumps.session;
        }
        s.expiry = expiry;
        s.epoch = u.session_epoch;
        ev.emit(SessionRegistered { user: s.user, key, expiry })?;
        Ok(())
    }

    pub fn revoke_session(ctx: Context<RevokeSession>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        ev.emit(SessionRevoked { user: ctx.accounts.session.user, key: ctx.accounts.session.key })?;
        Ok(())
    }

    /// Anyone can close a session that no longer works (expired, or killed by `revoke_all_sessions`): the rent goes
    /// back to whoever paid it, so dead sessions never strand the relayer's SOL.
    pub fn close_stale_session(ctx: Context<CloseStaleSession>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let s = &ctx.accounts.session;
        let live = s.expiry > Clock::get()?.unix_timestamp && s.epoch == ctx.accounts.user_account.session_epoch;
        require!(!live, ErrorCode::SessionLive);
        ev.emit(SessionRevoked { user: s.user, key: s.key })?;
        Ok(())
    }

    /// Kills every session key of the wallet at once.
    pub fn revoke_all_sessions(ctx: Context<RevokeAllSessions>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let u = &mut ctx.accounts.user_account;
        u.session_epoch = u.session_epoch.checked_add(1).ok_or(error!(ErrorCode::MathOverflow))?;
        ev.emit(AllSessionsRevoked { user: u.owner, epoch: u.session_epoch })?;
        Ok(())
    }

    // ============================================================ trading (relayer)

    pub fn open_position(ctx: Context<OpenPosition>, p: OpenParams) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let now = Clock::get()?.unix_timestamp;
        let cfg = &mut ctx.accounts.config;
        let m = &mut ctx.accounts.market;
        let u = &mut ctx.accounts.user_account;
        check_intent_time(cfg, p.signed_at, now)?;
        let agent = authorize(&ctx.accounts.authority, u, ctx.accounts.session.as_deref(), now)?;
        cfg.last_executor_activity = now;

        require!(!cfg.trading_paused, ErrorCode::TradingIsPaused);
        require!(!m.retired, ErrorCode::MarketIsRetired);
        require!((p.leverage as u64) >= MIN_LEVERAGE && p.leverage <= m.config.max_leverage, ErrorCode::InvalidLeverage);
        let notional = (p.margin as u128).checked_mul(p.leverage as u128).ok_or(error!(ErrorCode::MathOverflow))?;
        let notional = u64::try_from(notional).map_err(|_| error!(ErrorCode::InvalidSize))?;
        require!(
            p.margin >= m.risk.min_margin
                && notional >= m.risk.min_notional
                && notional <= m.config.max_notional
                && (m.risk.max_notional == 0 || notional <= m.risk.max_notional),
            ErrorCode::InvalidSize
        );
        require!(u.balance >= p.margin, ErrorCode::InsufficientBalance);

        let oracle_signer = cfg.oracle_signer;
        let px = oracle::fresh_price(m, &ctx.accounts.price_update, &oracle_signer, now)?;
        // The fill must use a price published at or after the user signed (no stale-price options).
        require!(px.publish_time >= p.signed_at, ErrorCode::PriceTooOld);
        require!(oracle::is_confident(&px, m.config.max_conf_bps), ErrorCode::PriceUncertain);
        check_price_jump(m, cfg.limits.price_jump_window, px.price, now)?;
        if p.price_limit != 0 {
            require!(if p.is_long { px.price <= p.price_limit } else { px.price >= p.price_limit }, ErrorCode::PriceLimitExceeded);
        }
        if p.is_long {
            let oi = add(m.long_oi, notional)?;
            require!(oi <= m.risk.long_oi_cap, ErrorCode::OiCapExceeded);
            m.long_oi = oi;
        } else {
            let oi = add(m.short_oi, notional)?;
            require!(oi <= m.risk.short_oi_cap, ErrorCode::OiCapExceeded);
            m.short_oi = oi;
        }

        u.balance -= p.margin;
        cfg.total_balances = sub(cfg.total_balances, p.margin)?;
        cfg.total_margin = add(cfg.total_margin, p.margin)?;
        let id = cfg.next_position_id;
        cfg.next_position_id = add(id, 1)?;
        let nonce = u.position_nonce;
        u.position_nonce = add(nonce, 1)?;

        let pos = &mut ctx.accounts.position;
        pos.id = id;
        pos.owner = u.owner;
        pos.nonce = nonce;
        pos.market = m.id;
        pos.is_long = p.is_long;
        pos.leverage = p.leverage;
        pos.opened_at = now;
        pos.margin = p.margin;
        pos.entry_price = px.price;
        pos.liq_buffer_bps = m.config.liq_buffer_bps;
        pos.agent = agent;
        pos.rent_payer = ctx.accounts.executor.key();
        pos.bump = ctx.bumps.position;
        // Only opens move the price-jump reference.
        m.last_price = px.price;
        m.last_price_time = now;

        ev.emit(PositionOpened { position_id: id, position: pos.key(), user: u.owner, market: m.id, is_long: p.is_long, margin: p.margin, leverage: p.leverage, entry_price: px.price, liq_buffer_bps: pos.liq_buffer_bps, agent })?;
        Ok(())
    }

    pub fn close_position<'info>(ctx: Context<'info, ClosePosition<'info>>, p: CloseParams) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        check_intent_time(&ctx.accounts.config, p.signed_at, now)?;
        authorize(&ctx.accounts.authority, &ctx.accounts.user_account, ctx.accounts.session.as_deref(), now)?;
        ctx.accounts.config.last_executor_activity = now;

        let oracle_signer = ctx.accounts.config.oracle_signer;
        let (price, publish_time, confident) = oracle::settlement_price(&mut ctx.accounts.market, &ctx.accounts.price_update, &oracle_signer, now)?;
        require!(confident, ErrorCode::PriceUncertain);
        require!(publish_time >= p.signed_at, ErrorCode::PriceTooOld);
        if p.price_limit != 0 {
            let is_long = ctx.accounts.position.is_long;
            require!(if is_long { price >= p.price_limit } else { price <= p.price_limit }, ErrorCode::PriceLimitExceeded);
        }
        let payer = ctx.accounts.executor.to_account_info();
        let sys = ctx.accounts.system_program.to_account_info();
        let mut slots = QueueSlots { events: Events(ctx.accounts.event_authority.to_account_info()), position_id: ctx.accounts.position.id, slots: ctx.remaining_accounts.iter().collect(), payer: &payer, system_program: &sys, program_id: ctx.program_id, used: 0 };
        let a = &mut *ctx.accounts;
        close_at(&mut a.config, &mut a.market, &mut a.user_account, &a.position, price, now, &mut slots)
    }

    /// Liveness signal from the relayer; keeps the escape hatch closed while it is healthy.
    pub fn heartbeat(ctx: Context<ExecutorOnly>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let now = Clock::get()?.unix_timestamp;
        ctx.accounts.config.last_executor_activity = now;
        ev.emit(Heartbeat { timestamp: now })?;
        Ok(())
    }

    /// Direct close by the owner's wallet, only if the relayer has been inactive for `escape_delay`.
    pub fn escape_close<'info>(ctx: Context<'info, EscapeClose<'info>>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let cfg = &ctx.accounts.config;
        require!(now > cfg.last_executor_activity + cfg.limits.escape_delay as i64, ErrorCode::EscapeNotActive);
        let oracle_signer = ctx.accounts.config.oracle_signer;
        let (price, publish_time, confident) = oracle::settlement_price(&mut ctx.accounts.market, &ctx.accounts.price_update, &oracle_signer, now)?;
        require!(confident, ErrorCode::PriceUncertain);
        require!(publish_time >= ctx.accounts.position.opened_at, ErrorCode::PriceTooOld);
        let payer = ctx.accounts.owner.to_account_info();
        let sys = ctx.accounts.system_program.to_account_info();
        let mut slots = QueueSlots { events: Events(ctx.accounts.event_authority.to_account_info()), position_id: ctx.accounts.position.id, slots: ctx.remaining_accounts.iter().collect(), payer: &payer, system_program: &sys, program_id: ctx.program_id, used: 0 };
        let a = &mut *ctx.accounts;
        close_at(&mut a.config, &mut a.market, &mut a.user_account, &a.position, price, now, &mut slots)
    }

    // ============================================================ maintenance (anyone)

    /// Liquidates one position past its trigger (several fit in one transaction).
    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let pos = &ctx.accounts.position;
        let oracle_signer = ctx.accounts.config.oracle_signer;
        let (price, publish_time, confident) = oracle::settlement_price(m, &ctx.accounts.price_update, &oracle_signer, now)?;
        require!(confident, ErrorCode::PriceUncertain);
        // Any genuine Pyth print within max_age is accepted, so it must not predate the position.
        require!(publish_time >= pos.opened_at, ErrorCode::PriceTooOld);
        let buffer = math::liq_buffer(pos.liq_buffer_bps, m.config.liq_buffer_bps, pos.leverage);
        require!(math::is_liquidatable(pos.entry_price, pos.leverage as u128, buffer, pos.is_long, price)?, ErrorCode::NotLiquidatable);

        let cfg = &mut ctx.accounts.config;
        release_oi(m, pos)?;
        cfg.total_margin = sub(cfg.total_margin, pos.margin)?;
        let fee_bps = fee_bps_for(cfg, pos.agent, cfg.fees.liq_fee_bps);
        let fee = settle_loss(cfg, &mut ctx.accounts.user_account, pos.margin, pos.margin, fee_bps)?;
        ev.emit(PositionLiquidated { position_id: pos.id, user: pos.owner, price, margin: pos.margin, fee })?;
        Ok(())
    }

    /// Pays queued winners FIFO from the side bucket first, then LP cash. Remaining accounts, per entry from the
    /// head: [queue entry, the entry's user account, the entry's rent payer]. Anyone can call.
    pub fn harvest<'info>(ctx: Context<'info, Harvest<'info>>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        let mut side = cfg.side_bucket;
        let mut cash = cfg.lp_cash;
        let mut head = cfg.queue_head;
        for triple in ctx.remaining_accounts.chunks(3) {
            if head == cfg.queue_tail || side + cash == 0 {
                break;
            }
            require!(triple.len() == 3, ErrorCode::BadQueueAccounts);
            let (entry_ai, user_ai, rent_ai) = (&triple[0], &triple[1], &triple[2]);
            let mut entry: Account<QueueEntry> = Account::try_from(entry_ai)?;
            require!(entry.index == head, ErrorCode::BadQueueAccounts);
            let mut user: Account<UserAccount> = Account::try_from(user_ai)?;
            require_keys_eq!(user.owner, entry.user, ErrorCode::BadQueueAccounts);
            require_keys_eq!(rent_ai.key(), entry.rent_payer, ErrorCode::BadQueueAccounts);

            let owed = entry.amount;
            let pay = owed.min(side + cash);
            let from_side = pay.min(side);
            side -= from_side;
            cash -= pay - from_side;
            user.balance = add(user.balance, pay)?;
            user.queued = user.queued.saturating_sub(pay); // the fee recipient's entries are not tracked per user
            cfg.total_balances = add(cfg.total_balances, pay)?;
            cfg.total_queued = sub(cfg.total_queued, pay)?;
            ev.emit(QueuePaid { index: head, user: entry.user, amount: pay })?;
            user.exit(ctx.program_id)?;
            if pay == owed {
                entry.close(rent_ai.clone())?;
                head += 1;
            } else {
                entry.amount = owed - pay;
                entry.exit(ctx.program_id)?;
                break;
            }
        }
        // Queue cleared: whatever is still earmarked goes back to free LP cash.
        if head == cfg.queue_tail && side > 0 {
            cash = add(cash, side)?;
            side = 0;
        }
        cfg.queue_head = head;
        cfg.side_bucket = side;
        cfg.lp_cash = cash;
        Ok(())
    }

    /// Adds collateral to the pool (recapitalising it). Routed to queued winners first.
    pub fn fund_pool(ctx: Context<FundPool>, amount: u64) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        require!(amount > 0, ErrorCode::BelowMinimum);
        let amount = pull_into_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.funder_token,
            &mut ctx.accounts.vault,
            &ctx.accounts.collateral_mint,
            &ctx.accounts.funder,
            amount,
        )?;
        let cfg = &mut ctx.accounts.config;
        if cfg.queue_empty() {
            cfg.lp_cash = add(cfg.lp_cash, amount)?;
        } else {
            cfg.side_bucket = add(cfg.side_bucket, amount)?;
        }
        cfg.tracked_lp = cfg.tracked_lp.checked_add(i64::try_from(amount).map_err(|_| error!(ErrorCode::MathOverflow))?).ok_or(error!(ErrorCode::MathOverflow))?;
        ev.emit(PoolFunded { from: ctx.accounts.funder.key(), amount })?;
        Ok(())
    }

    /// The team's half of the fees (and activation fees) to the dev fee recipient.
    pub fn claim_dev_fees(ctx: Context<ClaimFees>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        require_keys_eq!(ctx.accounts.recipient.key(), cfg.dev_fee_recipient, ErrorCode::NotFeeRecipient);
        let amount = cfg.dev_fee_accrued;
        cfg.dev_fee_accrued = 0;
        let bump = cfg.bump;
        vault_transfer(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.collateral_mint, &ctx.accounts.to.to_account_info(), &ctx.accounts.config.to_account_info(), bump, amount)?;
        ev.emit(FeesClaimed { to: ctx.accounts.to.key(), amount, dev: true, lp_excess: 0 })?;
        Ok(())
    }

    pub fn set_rewards_params(ctx: Context<AdminOnly>, share_bps: u16, round_length: u32) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        require!(share_bps as u128 <= BPS && round_length >= 3_600, ErrorCode::InvalidConfig);
        let cfg = &mut ctx.accounts.config;
        cfg.rewards_share_bps = share_bps;
        cfg.round_length = round_length;
        ev.emit(ConfigUpdated {})?;
        Ok(())
    }

    /// Moves the stakers' half of the fees, plus tracked LP above `staker_reward_cap` while nobody waits in line,
    /// into the points pool (`rewards_share_bps`) and the team's bucket (the rest). Executor or distributor.
    pub fn push_rewards(ctx: Context<RewardsOp>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        require!(who == cfg.executor || who == cfg.distributor, ErrorCode::NotFeeRecipient);
        let cap = cfg.limits.staker_reward_cap as i64;
        let mut excess = 0u64;
        if cfg.queue_empty() && cfg.tracked_lp > cap {
            excess = ((cfg.tracked_lp - cap) as u64).min(cfg.lp_cash);
            cfg.lp_cash -= excess;
            cfg.tracked_lp -= excess as i64;
        }
        let total = add(std::mem::take(&mut cfg.staker_fee_accrued), excess)?;
        let to_points = fee_of(total, cfg.rewards_share_bps);
        cfg.rewards_pool = add(cfg.rewards_pool, to_points)?;
        cfg.dev_fee_accrued = add(cfg.dev_fee_accrued, total - to_points)?;
        ev.emit(RewardsPushed { total, to_points, lp_excess: excess })?;
        Ok(())
    }

    /// Freezes the pool as this round's budget once its window [round_start, round_start + round_length) is over.
    pub fn open_round(ctx: Context<RewardsOp>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        require_keys_eq!(ctx.accounts.signer.key(), cfg.distributor, ErrorCode::NotFeeRecipient);
        require!(!cfg.round_open, ErrorCode::RoundState);
        require!(Clock::get()?.unix_timestamp >= cfg.round_start + cfg.round_length as i64, ErrorCode::RoundState);
        cfg.round_budget = std::mem::take(&mut cfg.rewards_pool);
        cfg.round_paid = 0;
        cfg.round_open = true;
        ev.emit(RoundOpened { round: cfg.round, window_start: cfg.round_start, window_end: cfg.round_start + cfg.round_length as i64, budget: cfg.round_budget })?;
        Ok(())
    }

    /// Credits each wallet its share, at most once per round. Remaining accounts: the user accounts, in the order
    /// of `amounts`.
    pub fn pay_rewards<'info>(ctx: Context<'info, RewardsOp<'info>>, amounts: Vec<u64>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        require_keys_eq!(ctx.accounts.signer.key(), cfg.distributor, ErrorCode::NotFeeRecipient);
        require!(cfg.round_open, ErrorCode::RoundState);
        require!(amounts.len() == ctx.remaining_accounts.len(), ErrorCode::BadQueueAccounts);
        for (ai, &amount) in ctx.remaining_accounts.iter().zip(&amounts) {
            let mut user: Account<UserAccount> = Account::try_from(ai)?;
            require!(user.rewarded_round < cfg.round, ErrorCode::AlreadyPaid);
            user.rewarded_round = cfg.round;
            cfg.round_paid = add(cfg.round_paid, amount)?;
            require!(cfg.round_paid <= cfg.round_budget, ErrorCode::OverBudget);
            credit(cfg, &mut user, amount)?;
            ev.emit(RewardPaid { round: cfg.round, user: user.owner, amount })?;
            user.exit(ctx.program_id)?;
        }
        Ok(())
    }

    /// Returns what wasn't paid to the pool and starts the next window.
    pub fn close_round(ctx: Context<RewardsOp>) -> Result<()> {
        let ev = Events(ctx.accounts.event_authority.to_account_info());
        let cfg = &mut ctx.accounts.config;
        require_keys_eq!(ctx.accounts.signer.key(), cfg.distributor, ErrorCode::NotFeeRecipient);
        require!(cfg.round_open, ErrorCode::RoundState);
        let left = cfg.round_budget - cfg.round_paid;
        cfg.rewards_pool = add(cfg.rewards_pool, left)?;
        ev.emit(RoundClosed { round: cfg.round, paid: cfg.round_paid, returned: left })?;
        cfg.round_budget = 0;
        cfg.round_paid = 0;
        cfg.round_open = false;
        cfg.round = add(cfg.round, 1)?;
        let now = Clock::get()?.unix_timestamp;
        cfg.round_start += cfg.round_length as i64;
        if now >= cfg.round_start + cfg.round_length as i64 {
            cfg.round_start = now; // fell behind: the next window starts now
        }
        Ok(())
    }
}

// ================================================================ helpers

fn validate_fees(f: &Fees) -> Result<()> {
    require!(f.win_fee_bps <= MAX_FEE_BPS && f.loss_fee_bps <= MAX_FEE_BPS && f.liq_fee_bps <= MAX_FEE_BPS, ErrorCode::InvalidConfig);
    Ok(())
}

fn validate_limits(l: &Limits) -> Result<()> {
    require!(
        l.deadband_divisor >= 1_000
            && l.intent_ttl >= 60
            && l.intent_ttl <= 86_400
            && l.escape_delay >= 3_600
            && l.min_deposit > 0
            && l.min_withdraw > 0
            && l.activation_fee <= MAX_ACTIVATION_FEE
            && l.staker_reward_cap > 0
            && l.staker_reward_cap <= i64::MAX as u64,
        ErrorCode::InvalidConfig
    );
    Ok(())
}

fn validate_market_config(c: &MarketConfig) -> Result<()> {
    require!(
        c.max_leverage > 0
            && c.max_leverage <= MAX_LEVERAGE_CAP
            && c.liq_buffer_bps > 0
            && (c.max_leverage as u128) * (c.liq_buffer_bps as u128) < BPS
            && c.max_conf_bps > 0
            && c.max_conf_bps <= 1_000
            && c.max_notional > 0
            && c.impact.base_rate < WAD
            && c.impact.rate_multiplier > 0
            && c.impact.position_multiplier > 0,
        ErrorCode::InvalidConfig
    );
    Ok(())
}

fn check_intent_time(cfg: &Config, signed_at: i64, now: i64) -> Result<()> {
    require!(signed_at <= now && now <= signed_at + cfg.limits.intent_ttl as i64, ErrorCode::IntentExpired);
    Ok(())
}

/// The trade is signed by the wallet itself or by one of its live session keys. Returns whether it is an agent key.
fn authorize(authority: &Signer, user: &UserAccount, session: Option<&Session>, now: i64) -> Result<bool> {
    if authority.key() == user.owner {
        return Ok(false);
    }
    let s = session.ok_or(error!(ErrorCode::InvalidSigner))?;
    require!(
        s.user == user.owner && s.key == authority.key() && s.expiry > now && s.epoch == user.session_epoch,
        ErrorCode::InvalidSigner
    );
    Ok(s.is_agent)
}

fn fee_bps_for(cfg: &Config, agent: bool, regular: u16) -> u16 {
    if agent && cfg.agent_fee_bps != 0 { cfg.agent_fee_bps } else { regular }
}

fn release_oi(m: &mut Market, pos: &Position) -> Result<()> {
    let notional = pos.margin.checked_mul(pos.leverage as u64).ok_or(error!(ErrorCode::MathOverflow))?;
    if pos.is_long {
        m.long_oi = sub(m.long_oi, notional)?;
    } else {
        m.short_oi = sub(m.short_oi, notional)?;
    }
    Ok(())
}

fn check_price_jump(m: &Market, window: u32, price: u128, now: i64) -> Result<()> {
    let max = m.config.max_price_jump_bps as u128;
    if max == 0 || m.last_price == 0 || now > m.last_price_time + window as i64 {
        return Ok(());
    }
    let diff = price.abs_diff(m.last_price);
    require!(diff.saturating_mul(BPS) <= m.last_price.saturating_mul(max), ErrorCode::PriceJump);
    Ok(())
}

/// Voluntary close at `price` (relayer or escape hatch). Same order as the EVM `_close`.
fn close_at(cfg: &mut Config, m: &mut Market, u: &mut UserAccount, pos: &Position, price: u128, now: i64, slots: &mut QueueSlots) -> Result<()> {
    let buffer = math::liq_buffer(pos.liq_buffer_bps, m.config.liq_buffer_bps, pos.leverage);
    // Past the trigger, a voluntary close would escape the hard-bust rule: leave it to liquidation.
    require!(!math::is_liquidatable(pos.entry_price, pos.leverage as u128, buffer, pos.is_long, price)?, ErrorCode::PositionLiquidatable);
    release_oi(m, pos)?;
    let mut margin = pos.margin;
    cfg.total_margin = sub(cfg.total_margin, margin)?;
    let (gain, mut loss) = math::settle(margin, pos.leverage, pos.entry_price, price, pos.is_long, cfg.limits.deadband_divisor, &m.config.impact)?;

    // Hold fee: out of the trader's own margin (never more than what is left after the loss).
    let held = (now - pos.opened_at).max(0) as u128;
    let hold = (margin as u128 * cfg.hold_fee_bps_per_day as u128 * held / (BPS * SECONDS_PER_DAY)).min((margin - loss) as u128) as u64;
    if hold > 0 {
        margin -= hold;
        loss = loss.min(margin);
        accrue_fee(cfg, hold)?;
        slots.events.emit(HoldFeeCharged { position_id: pos.id, amount: hold })?;
    }

    let mut payout = 0;
    let fee;
    if loss == 0 {
        credit(cfg, u, margin)?; // margin is never queued
        let mut f = 0;
        if gain > 0 {
            let bps = fee_bps_for(cfg, pos.agent, cfg.fees.win_fee_bps);
            (payout, f) = pay_win(cfg, u, slots, pos.id, gain, bps)?;
        }
        fee = f;
    } else {
        let bps = fee_bps_for(cfg, pos.agent, cfg.fees.loss_fee_bps);
        fee = settle_loss(cfg, u, margin, loss, bps)?;
    }
    slots.events.emit(PositionClosed { position_id: pos.id, user: pos.owner, exit_price: price, payout, loss, fee })?;
    Ok(())
}

/// Moves `amount` from the signer's token account into the vault and returns what actually arrived: the
/// collateral (USDG) is Token-2022 with a transfer-fee extension its issuer can turn on, so the books only ever
/// credit the vault's real increase.
fn pull_into_vault<'info>(
    token_program: &Interface<'info, TokenInterface>,
    from: &InterfaceAccount<'info, TokenAccount>,
    vault: &mut InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    authority: &Signer<'info>,
    amount: u64,
) -> Result<u64> {
    let before = vault.amount;
    token_interface::transfer_checked(
        CpiContext::new(
            token_program.key(),
            TransferChecked { from: from.to_account_info(), mint: mint.to_account_info(), to: vault.to_account_info(), authority: authority.to_account_info() },
        ),
        amount,
        COLLATERAL_DECIMALS,
    )?;
    vault.reload()?;
    sub(vault.amount, before)
}

fn vault_transfer<'info>(
    token_program: &Interface<'info, TokenInterface>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    to: &AccountInfo<'info>,
    config: &AccountInfo<'info>,
    config_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[SEED_CONFIG, &[config_bump]];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked { from: vault.to_account_info(), mint: mint.to_account_info(), to: to.clone(), authority: config.clone() },
            &[seeds],
        ),
        amount,
        COLLATERAL_DECIMALS,
    )
}

// ================================================================ accounts

#[event_cpi]
#[derive(Accounts)]
pub struct Initialize<'info> {
    /// Must be the program's upgrade authority, so nobody can front-run the first initialize.
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(constraint = self_program.programdata_address()? == Some(program_data.key()) @ ErrorCode::NotAdmin)]
    pub self_program: Program<'info, crate::program::TradrbotSolana>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ ErrorCode::NotAdmin)]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [SEED_CONFIG], bump)]
    pub config: Box<Account<'info, Config>>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    // The config's associated token account: the ATA program sizes it for the mint's Token-2022 extensions
    // (USDG has transfer-fee and confidential-transfer extensions).
    #[account(
        init, payer = admin,
        associated_token::mint = collateral_mint, associated_token::authority = config, associated_token::token_program = token_program,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ ErrorCode::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub new_admin: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, constraint = config.pending_admin == new_admin.key() @ ErrorCode::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct GuardianOrAdmin<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(id: u32)]
pub struct ListMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ ErrorCode::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    // Ids are never reused, retired ones included: `init` fails if the market exists.
    #[account(init, payer = admin, space = 8 + Market::INIT_SPACE, seeds = [SEED_MARKET, &id.to_le_bytes()], bump)]
    pub market: Box<Account<'info, Market>>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct AdminMarket<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = admin @ ErrorCode::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct KeeperMarket<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
}

#[derive(Accounts)]
#[instruction(p: oracle::PriceMessage)]
pub struct PostPrice<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = payer, space = 8 + SignedPrice::INIT_SPACE, seeds = [SEED_PRICE, &p.feed_id], bump)]
    pub signed_price: Box<Account<'info, SignedPrice>>,
    /// CHECK: the instructions sysvar, checked by address; read by `oracle::verify_ed25519`.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RetireMarket<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    /// CHECK: parsed and validated by `oracle::market_price` (owner, discriminator, feed id, age).
    pub price_update: UncheckedAccount<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetAgentKey<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_SESSION, session.user.as_ref(), session.key.as_ref()], bump = session.bump)]
    pub session: Account<'info, Session>,
}

#[derive(Accounts)]
#[instruction(owner: Pubkey)]
pub struct CreateUserAccount<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + UserAccount::INIT_SPACE, seeds = [SEED_USER, owner.as_ref()], bump)]
    pub user_account: Account<'info, UserAccount>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub user: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = vault, has_one = collateral_mint)]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = payer, space = 8 + UserAccount::INIT_SPACE, seeds = [SEED_USER, user.key().as_ref()], bump)]
    pub user_account: Account<'info, UserAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = user, token::token_program = token_program)]
    pub user_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub user: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = vault, has_one = collateral_mint)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_USER, user.key().as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
    #[account(mut, token::mint = collateral_mint, token::token_program = token_program)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(key: Pubkey)]
pub struct RegisterSession<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub user: Signer<'info>,
    // Only activated wallets (a first deposit paid the fee) can make the fee payer fund a session's rent.
    #[account(seeds = [SEED_USER, user.key().as_ref()], bump = user_account.bump, constraint = user_account.activated @ ErrorCode::NotActivated)]
    pub user_account: Account<'info, UserAccount>,
    #[account(init_if_needed, payer = payer, space = 8 + Session::INIT_SPACE, seeds = [SEED_SESSION, user.key().as_ref(), key.as_ref()], bump)]
    pub session: Account<'info, Session>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RevokeSession<'info> {
    pub user: Signer<'info>,
    #[account(
        mut, close = rent_payer,
        seeds = [SEED_SESSION, user.key().as_ref(), session.key.as_ref()], bump = session.bump,
        constraint = session.user == user.key() @ ErrorCode::InvalidSigner,
    )]
    pub session: Account<'info, Session>,
    /// CHECK: receives the rent; must be who paid it.
    #[account(mut, address = session.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct CloseStaleSession<'info> {
    #[account(
        mut, close = rent_payer,
        seeds = [SEED_SESSION, session.user.as_ref(), session.key.as_ref()], bump = session.bump,
    )]
    pub session: Account<'info, Session>,
    #[account(seeds = [SEED_USER, session.user.as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
    /// CHECK: receives the rent; must be who paid it.
    #[account(mut, address = session.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RevokeAllSessions<'info> {
    pub user: Signer<'info>,
    #[account(mut, seeds = [SEED_USER, user.key().as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(p: OpenParams)]
pub struct OpenPosition<'info> {
    #[account(mut, address = config.executor @ ErrorCode::NotExecutor)]
    pub executor: Signer<'info>,
    /// The wallet itself or one of its session keys.
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_USER, p.user.as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
    #[account(seeds = [SEED_SESSION, p.user.as_ref(), authority.key().as_ref()], bump = session.bump)]
    pub session: Option<Account<'info, Session>>,
    #[account(
        init, payer = executor, space = 8 + Position::INIT_SPACE,
        seeds = [SEED_POSITION, p.user.as_ref(), &user_account.position_nonce.to_le_bytes()], bump,
    )]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: parsed and validated by `oracle::market_price`.
    pub price_update: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(mut, address = config.executor @ ErrorCode::NotExecutor)]
    pub executor: Signer<'info>,
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump, constraint = market.id == position.market)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_USER, position.owner.as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
    #[account(seeds = [SEED_SESSION, position.owner.as_ref(), authority.key().as_ref()], bump = session.bump)]
    pub session: Option<Account<'info, Session>>,
    #[account(mut, close = rent_payer, seeds = [SEED_POSITION, position.owner.as_ref(), &position.nonce.to_le_bytes()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: receives the position's rent back; must be who paid it.
    #[account(mut, address = position.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    /// CHECK: parsed and validated by `oracle::settlement_price`.
    pub price_update: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    // remaining accounts: the position's two queue slots ["queue", position id, 0] and [.., 1], used only if the
    // pool can't pay the win in full.
}

#[event_cpi]
#[derive(Accounts)]
pub struct EscapeClose<'info> {
    #[account(mut, address = position.owner @ ErrorCode::NotPositionOwner)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump, constraint = market.id == position.market)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_USER, position.owner.as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
    #[account(mut, close = rent_payer, seeds = [SEED_POSITION, position.owner.as_ref(), &position.nonce.to_le_bytes()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: receives the position's rent back.
    #[account(mut, address = position.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    /// CHECK: parsed and validated by `oracle::settlement_price`.
    pub price_update: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ExecutorOnly<'info> {
    #[account(address = config.executor @ ErrorCode::NotExecutor)]
    pub executor: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Liquidate<'info> {
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump, constraint = market.id == position.market)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_USER, position.owner.as_ref()], bump = user_account.bump)]
    pub user_account: Account<'info, UserAccount>,
    #[account(mut, close = rent_payer, seeds = [SEED_POSITION, position.owner.as_ref(), &position.nonce.to_le_bytes()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: receives the position's rent back.
    #[account(mut, address = position.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    /// CHECK: parsed and validated by `oracle::settlement_price`.
    pub price_update: UncheckedAccount<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RewardsOp<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Harvest<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct FundPool<'info> {
    pub funder: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = vault, has_one = collateral_mint)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, token::mint = collateral_mint, token::authority = funder, token::token_program = token_program)]
    pub funder_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ClaimFees<'info> {
    pub recipient: Signer<'info>,
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = vault, has_one = collateral_mint)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, token::mint = collateral_mint, token::token_program = token_program)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
}
