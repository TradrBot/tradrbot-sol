//! Two sources, read the same way (feed id, age, confidence, forward-only per market):
//! - Pyth `PriceUpdateV2` accounts (owned by the Pyth Solana Receiver), parsed without the receiver SDK so the
//!   program stays on one Anchor version. Works with sponsored push feeds and with updates the relayer posts itself.
//! - `SignedPrice` PDAs written by `post_price` with the fair oracle's ed25519 signature (median of public venues,
//!   `backend/fair-oracle` in the EVM repo). Accepted only while their signer is still `config.oracle_signer`.
//!
//! Pyth
//! Layout (Borsh): 8 discriminator | 32 write_authority | verification_level (0 = Partial{u8}, 1 = Full)
//!   | price_message { feed_id [32], price i64, conf u64, exponent i32, publish_time i64, prev_publish_time i64,
//!     ema_price i64, ema_conf u64 } | posted_slot u64
use crate::constants::{BPS, PRICE_MESSAGE_TAG, PYTH_RECEIVER_ID};
use crate::error::ErrorCode;
use crate::state::{Market, SignedPrice};
use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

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

/// Parses a fully verified `PriceUpdateV2`, or a `SignedPrice` from the current fair-oracle signer.
pub fn parse_price(account: &AccountInfo, oracle_signer: &Pubkey) -> Result<PythPrice> {
    if *account.owner == crate::ID {
        require_keys_neq!(*oracle_signer, Pubkey::default(), ErrorCode::OracleSignerNotSet);
        let data = account.try_borrow_data()?;
        let sp = SignedPrice::try_deserialize(&mut &data[..]).map_err(|_| error!(ErrorCode::InvalidPriceAccount))?;
        require_keys_eq!(sp.signer, *oracle_signer, ErrorCode::InvalidPriceAccount);
        require!(sp.price > 0, ErrorCode::InvalidPriceAccount);
        return Ok(PythPrice { feed_id: sp.feed_id, price: to_wad(sp.price as u128, sp.expo)?, conf: to_wad(sp.conf as u128, sp.expo)?, publish_time: sp.publish_time });
    }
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
pub fn market_price(market: &Market, account: &AccountInfo, oracle_signer: &Pubkey, now: i64) -> Result<PythPrice> {
    let p = parse_price(account, oracle_signer)?;
    require!(p.feed_id == market.feed_id, ErrorCode::WrongPriceFeed);
    require!(now <= p.publish_time.saturating_add(market.max_age as i64), ErrorCode::StalePrice);
    Ok(p)
}

pub fn is_confident(p: &PythPrice, max_conf_bps: u16) -> bool {
    p.conf.saturating_mul(BPS) <= p.price.saturating_mul(max_conf_bps as u128)
}

/// Settlement price: the frozen price for retired markets (publish time = max, so signed-at checks pass), else Pyth.
pub fn settlement_price(market: &mut Market, account: &AccountInfo, oracle_signer: &Pubkey, now: i64) -> Result<(u128, i64, bool)> {
    if market.retired {
        return Ok((market.frozen_price, i64::MAX, true));
    }
    let p = fresh_price(market, account, oracle_signer, now)?;
    Ok((p.price, p.publish_time, is_confident(&p, market.config.max_conf_bps)))
}

/// `market_price`, and never older than the newest print this market already used; advances that mark.
pub fn fresh_price(market: &mut Market, account: &AccountInfo, oracle_signer: &Pubkey, now: i64) -> Result<PythPrice> {
    let p = market_price(market, account, oracle_signer, now)?;
    require!(p.publish_time >= market.last_publish_time, ErrorCode::PriceTooOld);
    market.last_publish_time = p.publish_time;
    Ok(p)
}

// ---------------------------------------------------------------- fair oracle (signed prices)

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PriceMessage {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub expo: i32,
    pub publish_time: i64,
}

/// What the fair oracle signs (109 bytes): tag | program id | feed id | price | conf | expo | publish_time, all
/// little-endian. The program id stops a signature from being replayed on another deployment; devnet and mainnet
/// share the program id, so each cluster gets its own signing key.
pub fn signed_price_message(m: &PriceMessage) -> Vec<u8> {
    let mut out = Vec::with_capacity(PRICE_MESSAGE_TAG.len() + 32 + 32 + 8 + 8 + 4 + 8);
    out.extend_from_slice(PRICE_MESSAGE_TAG);
    out.extend_from_slice(crate::ID.as_ref());
    out.extend_from_slice(&m.feed_id);
    out.extend_from_slice(&m.price.to_le_bytes());
    out.extend_from_slice(&m.conf.to_le_bytes());
    out.extend_from_slice(&m.expo.to_le_bytes());
    out.extend_from_slice(&m.publish_time.to_le_bytes());
    out
}

/// The instruction right before this one must be the Ed25519 precompile verifying exactly one signature by
/// `signer` over `message`, with the key, signature and message all inside that instruction's own data (so the
/// offsets can't point at bytes somewhere else in the transaction).
pub fn verify_ed25519(instructions: &AccountInfo, signer: &Pubkey, message: &[u8]) -> Result<()> {
    let current = load_current_index_checked(instructions).map_err(|_| error!(ErrorCode::BadPriceSignature))?;
    require!(current > 0, ErrorCode::BadPriceSignature);
    let ix = load_instruction_at_checked(current as usize - 1, instructions).map_err(|_| error!(ErrorCode::BadPriceSignature))?;
    require!(ix.program_id == solana_sdk_ids::ed25519_program::ID && ix.accounts.is_empty(), ErrorCode::BadPriceSignature);
    let d = &ix.data;
    // u8 count | u8 padding | 7 x u16: sig offset, sig ix, key offset, key ix, msg offset, msg size, msg ix
    require!(d.len() >= 16 && d[0] == 1, ErrorCode::BadPriceSignature);
    let u16_at = |i: usize| u16::from_le_bytes([d[2 + 2 * i], d[3 + 2 * i]]);
    let (sig_off, sig_ix, key_off, key_ix, msg_off, msg_len, msg_ix) = (u16_at(0), u16_at(1), u16_at(2), u16_at(3), u16_at(4), u16_at(5), u16_at(6));
    require!(sig_ix == u16::MAX && key_ix == u16::MAX && msg_ix == u16::MAX, ErrorCode::BadPriceSignature);
    let slice = |off: u16, len: usize| d.get(off as usize..off as usize + len).ok_or(error!(ErrorCode::BadPriceSignature));
    let _ = slice(sig_off, 64)?;
    require!(slice(key_off, 32)? == signer.as_ref(), ErrorCode::BadPriceSignature);
    require!(msg_len as usize == message.len() && slice(msg_off, message.len())? == message, ErrorCode::BadPriceSignature);
    Ok(())
}
