//! Reads Pyth `PriceUpdateV2` accounts (owned by the Pyth Solana Receiver), without the receiver SDK so the program
//! stays on one Anchor version. Works with sponsored push feeds and with updates the relayer posts itself.
//!
//! Layout (Borsh): 8 discriminator | 32 write_authority | verification_level (0 = Partial{u8}, 1 = Full)
//!   | price_message { feed_id [32], price i64, conf u64, exponent i32, publish_time i64, prev_publish_time i64,
//!     ema_price i64, ema_conf u64 } | posted_slot u64
use crate::constants::{BPS, PYTH_RECEIVER_ID};
use crate::error::ErrorCode;
use crate::state::Market;
use anchor_lang::prelude::*;

/// sha256("account:PriceUpdateV2")[..8]
pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PythPrice {
    pub feed_id: [u8; 32],
    pub price: u128, // WAD
    pub conf: u128,  // WAD
    pub publish_time: i64,
}

fn read<const N: usize>(data: &[u8], at: &mut usize) -> Result<[u8; N]> {
    let out: [u8; N] = data.get(*at..*at + N).ok_or(error!(ErrorCode::InvalidPriceAccount))?.try_into().unwrap();
    *at += N;
    Ok(out)
}

fn to_wad(value: u128, expo: i32) -> Result<u128> {
    // value * 10^(18 + expo)
    let shift = 18i32 + expo;
    require!((0..=36).contains(&shift), ErrorCode::InvalidPriceAccount);
    value.checked_mul(10u128.pow(shift as u32)).ok_or(error!(ErrorCode::MathOverflow))
}

/// Parses a fully verified `PriceUpdateV2`.
pub fn parse_price(account: &AccountInfo) -> Result<PythPrice> {
    require_keys_eq!(*account.owner, PYTH_RECEIVER_ID, ErrorCode::InvalidPriceAccount);
    let data = account.try_borrow_data()?;
    let mut at = 0usize;
    require!(read::<8>(&data, &mut at)? == PRICE_UPDATE_V2_DISCRIMINATOR, ErrorCode::InvalidPriceAccount);
    at += 32; // write authority
    let level = read::<1>(&data, &mut at)?[0];
    // Only Wormhole-verified with the full guardian quorum.
    require!(level == 1, ErrorCode::InvalidPriceAccount);
    let feed_id = read::<32>(&data, &mut at)?;
    let price = i64::from_le_bytes(read::<8>(&data, &mut at)?);
    let conf = u64::from_le_bytes(read::<8>(&data, &mut at)?);
    let expo = i32::from_le_bytes(read::<4>(&data, &mut at)?);
    let publish_time = i64::from_le_bytes(read::<8>(&data, &mut at)?);
    require!(price > 0, ErrorCode::InvalidPriceAccount);
    Ok(PythPrice { feed_id, price: to_wad(price as u128, expo)?, conf: to_wad(conf as u128, expo)?, publish_time })
}

/// The market's price, checked against its feed id and max age. Returns (price, conf, publish_time).
pub fn market_price(market: &Market, account: &AccountInfo, now: i64) -> Result<PythPrice> {
    let p = parse_price(account)?;
    require!(p.feed_id == market.feed_id, ErrorCode::WrongPriceFeed);
    require!(now <= p.publish_time.saturating_add(market.max_age as i64), ErrorCode::StalePrice);
    Ok(p)
}

pub fn is_confident(p: &PythPrice, max_conf_bps: u16) -> bool {
    p.conf.saturating_mul(BPS) <= p.price.saturating_mul(max_conf_bps as u128)
}

/// Settlement price: the frozen price for retired markets (publish time = max, so signed-at checks pass), else Pyth.
pub fn settlement_price(market: &mut Market, account: &AccountInfo, now: i64) -> Result<(u128, i64, bool)> {
    if market.retired {
        return Ok((market.frozen_price, i64::MAX, true));
    }
    let p = fresh_price(market, account, now)?;
    Ok((p.price, p.publish_time, is_confident(&p, market.config.max_conf_bps)))
}

/// `market_price`, and never older than the newest print this market already used; advances that mark.
pub fn fresh_price(market: &mut Market, account: &AccountInfo, now: i64) -> Result<PythPrice> {
    let p = market_price(market, account, now)?;
    require!(p.publish_time >= market.last_publish_time, ErrorCode::PriceTooOld);
    market.last_publish_time = p.publish_time;
    Ok(p)
}
