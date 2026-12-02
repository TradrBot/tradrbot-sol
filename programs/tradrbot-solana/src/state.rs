use anchor_lang::prelude::*;

/// Fees in bps. Same meaning as the EVM Exchange.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, PartialEq, Eq, Debug)]
pub struct Fees {
    pub win_fee_bps: u16,
    pub loss_fee_bps: u16,
    pub liq_fee_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, PartialEq, Eq, Debug)]
pub struct Limits {
    pub deadband_divisor: u32, // launch: 50_000 (0.2 bps)
    pub intent_ttl: u32,       // seconds a signed trade stays valid
    pub escape_delay: u32,     // relayer inactivity before owners can close directly
    pub price_jump_window: u32,
    pub min_deposit: u64,
    pub min_withdraw: u64,
    pub activation_fee: u64,
    pub staker_reward_cap: u64, // tracked LP above this is swept to the rewards bucket
}

/// Papertrade / Rollbit asymmetric impact, all WAD.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, PartialEq, Eq, Debug)]
pub struct ImpactParams {
    pub base_rate: u128,
    pub rate_multiplier: u128,
    pub position_multiplier: u128,
    pub reference_notional: u128,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, PartialEq, Eq, Debug)]
pub struct MarketConfig {
    pub max_leverage: u16,
    pub liq_buffer_bps: u16,
    pub max_conf_bps: u16,
    pub max_price_jump_bps: u16,
    pub max_notional: u64,
    pub impact: ImpactParams,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, PartialEq, Eq, Debug)]
pub struct MarketRisk {
    pub min_margin: u64,
    pub min_notional: u64,
    pub long_oi_cap: u64,
    pub short_oi_cap: u64,
    pub max_notional: u64, // 0 = only the config's max_notional
}

/// Global state and the accounting buckets. Invariant (collateral units):
///   vault balance >= total_balances + total_margin + lp_cash + side_bucket + staker_fee_accrued + dev_fee_accrued
/// `total_queued` is an unbacked liability (temporary insolvency by design); net LP = lp_cash + side_bucket - total_queued.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub executor: Pubkey,
    pub guardian: Pubkey,
    pub market_keeper: Pubkey,
    pub agent_registrar: Pubkey,
    pub dev_fee_recipient: Pubkey,
    pub distributor: Pubkey, // runs the weekly points-rewards rounds
    pub collateral_mint: Pubkey,
    pub vault: Pubkey,
    pub fees: Fees,
    pub limits: Limits,
    pub trading_paused: bool,
    pub agent_fee_bps: u16,
    pub hold_fee_bps_per_day: u16,

    pub total_balances: u64,
    pub total_margin: u64,
    pub lp_cash: u64,
    pub side_bucket: u64,
    pub staker_fee_accrued: u64,
    pub dev_fee_accrued: u64,
    pub tracked_lp: i64,

    pub queue_head: u64,
    pub queue_tail: u64,
    pub total_queued: u64,

    pub next_position_id: u64,
    pub last_executor_activity: i64,

    // Points rewards (port of TradrBotPointsRewards): the stakers' half of the fees, split `rewards_share_bps` to
    // the points pool and the rest to the team. Each round freezes the pool as its budget; the distributor credits
    // each wallet its share (computed off-chain from public closes), once per round.
    pub rewards_share_bps: u16,
    pub rewards_pool: u64,
    pub round: u64,
    pub round_start: i64,
    pub round_length: u32,
    pub round_open: bool,
    pub round_budget: u64,
    pub round_paid: u64,
    // Fair oracle (median of public venues, signed off-chain): its ed25519 key. Default = off (Pyth only).
    pub oracle_signer: Pubkey,
    pub bump: u8,
}

impl Config {
    pub fn queue_empty(&self) -> bool {
        self.queue_head == self.queue_tail
    }
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub id: u32,
    pub feed_id: [u8; 32], // Pyth price feed id
    pub max_age: u32,      // seconds
    pub config: MarketConfig,
    pub risk: MarketRisk,
    pub retired: bool,
    pub frozen_price: u128, // WAD
    pub long_oi: u64,
    pub short_oi: u64,
    pub last_price: u128,
    pub last_price_time: i64,
    // Newest Pyth publish time this market has settled at. Prices only move forward (like the EVM oracle): a
    // caller can't pick an older, more favourable genuine print from within max_age.
    pub last_publish_time: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct UserAccount {
    pub owner: Pubkey,
    pub balance: u64,
    pub queued: u64,
    pub activated: bool,
    pub session_epoch: u64, // bumping it kills every session key at once
    pub rewarded_round: u64, // last points-rewards round that paid this wallet
    pub position_nonce: u64, // seeds this wallet's next position: no global counter for concurrent opens to race on
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Session {
    pub user: Pubkey,
    pub key: Pubkey,
    pub expiry: i64,
    pub epoch: u64,
    pub is_agent: bool, // an AI agent's key: its positions pay `agent_fee_bps`
    pub rent_payer: Pubkey, // gets the rent back on revoke (the relayer usually pays it)
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub id: u64, // global, for display and events
    pub owner: Pubkey,
    pub nonce: u64, // PDA seed: ["position", owner, nonce]
    pub market: u32,
    pub is_long: bool,
    pub leverage: u16,
    pub opened_at: i64,
    pub margin: u64,
    pub entry_price: u128, // WAD
    pub liq_buffer_bps: u16,
    pub agent: bool,
    pub rent_payer: Pubkey, // gets the rent back when the position closes
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct QueueEntry {
    pub index: u64, // FIFO order; the PDA is ["queue", position id, slot] so concurrent closes never collide
    pub user: Pubkey,
    pub amount: u64,
    pub rent_payer: Pubkey,
    pub bump: u8,
}

/// A price signed by the fair oracle (`config.oracle_signer`), posted by anyone with the signature through
/// `post_price`. PDA ["price", feed_id]; the program reads it like a Pyth `PriceUpdateV2` (same feed ids).
#[account]
#[derive(InitSpace)]
pub struct SignedPrice {
    pub feed_id: [u8; 32],
    pub signer: Pubkey, // must still be `config.oracle_signer` when read: rotating the key retires old prints
    pub price: i64,
    pub conf: u64,
    pub expo: i32,
    pub publish_time: i64,
    pub bump: u8,
}
