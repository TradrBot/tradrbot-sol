use anchor_lang::prelude::*;

pub const BPS: u128 = 10_000;
pub const WAD: u128 = 1_000_000_000_000_000_000;
pub const MIN_LEVERAGE: u64 = 2;
pub const MAX_LEVERAGE_CAP: u16 = 2_000;
pub const MAX_FEE_BPS: u16 = 1_000; // 10%
pub const MAX_HOLD_FEE_BPS_PER_DAY: u16 = 500; // 5% of the margin per day
pub const MAX_ACTIVATION_FEE: u64 = 10_000_000; // 10 units of a 6-decimal collateral
pub const COLLATERAL_DECIMALS: u8 = 6; // accounting assumes 1 unit = $0.000001 (USDG / USDC)
pub const SESSION_MAX_DURATION: i64 = 7 * 24 * 60 * 60;
pub const SECONDS_PER_DAY: u128 = 86_400;

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_MARKET: &[u8] = b"market";
pub const SEED_USER: &[u8] = b"user";
pub const SEED_POSITION: &[u8] = b"position";
pub const SEED_QUEUE: &[u8] = b"queue";
pub const SEED_SESSION: &[u8] = b"session";
pub const SEED_PRICE: &[u8] = b"price";

/// Pyth Solana Receiver program: owner of every `PriceUpdateV2` account (pushed feeds and posted updates alike).
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// Domain tag of the fair oracle's signed message (see `oracle::signed_price_message`).
pub const PRICE_MESSAGE_TAG: &[u8] = b"TRADRBOT_PRICE_V1";
/// A signed price may be dated at most this far past the cluster clock (clock drift between oracle and validators).
pub const MAX_PRICE_FUTURE_SKEW: i64 = 10;
